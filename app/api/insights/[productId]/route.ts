import { NextResponse, NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { getServerSession } from "next-auth";
import { authOptions } from "../../auth/[...nextauth]/route";
import { resolveInsightReviewProduct } from "@/lib/insight-mapping-provenance.mjs";
import { requestInternalService } from "@/lib/internal-api-client.mjs";
import { resolveSentimentServiceUrl } from "@/lib/internal-sentiment-client.mjs";
import { isCanonicalSentiment, summarizeSentiments } from "@/lib/sentiment-aggregation.mjs";
import { buildInsightSentimentView } from "@/lib/insight-sentiment-view.mjs";
import { deriveInsightGrowthMetrics } from "@/lib/forecast-chart-metrics.mjs";
import {
  InsightGenerationRequestError,
  normalizeInsightGenerationRequest,
} from "@/lib/insight-generation-request.mjs";
import {
  InsightReaderContextError,
  buildInsightReaderWhere,
  getInsightContextDescriptor,
  parseInsightReaderContext,
  selectAvailableInsightContext,
} from "@/lib/insight-reader-context.mjs";

type InsightUpstreamDiagnostic = {
  code: "INSIGHT_INTERNAL_ERROR";
  errorId: string;
};

function getInsightUpstreamDiagnostic(detail: unknown): InsightUpstreamDiagnostic | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const upstreamDetail = detail as Record<string, unknown>;
  const errorId = upstreamDetail.error_id;
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (
    upstreamDetail.code !== "INSIGHT_INTERNAL_ERROR" ||
    typeof errorId !== "string" ||
    !uuidPattern.test(errorId)
  ) {
    return null;
  }
  return { code: "INSIGHT_INTERNAL_ERROR", errorId };
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ productId: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let readerContext: ReturnType<typeof parseInsightReaderContext>;
  try {
    readerContext = parseInsightReaderContext(request.nextUrl.searchParams);
  } catch (error) {
    if (error instanceof InsightReaderContextError) {
      return NextResponse.json({ error: error.message, code: error.code }, {
        status: 400,
      });
    }
    return NextResponse.json({ error: "Konteks Insight tidak valid.", code: "INVALID_CONTEXT" }, { status: 400 });
  }

  try {
    const { productId } = await context.params;
    return await prisma.$transaction(async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: productId, userId: session.user.id, dataset: { type: "SALES", ownerUserId: session.user.id } },
        select: { id: true },
      });
      if (!product) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

      if (readerContext.kind === "explicit" && readerContext.scope === "MAPPED_COMBINED") {
        const mapping = await tx.productMapping.findFirst({
          where: {
            id: readerContext.productMappingId!,
            ownerUserId: session.user.id,
            salesProductId: productId,
            status: "VALIDATED",
            lastValidatedByUserId: { not: null },
            lastValidatedAt: { not: null },
            reviewDataset: { ownerUserId: session.user.id, type: "REVIEW", OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] },
            salesDataset: { ownerUserId: session.user.id, type: "SALES", OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] },
            reviewProduct: { userId: session.user.id, dataset: { ownerUserId: session.user.id, type: "REVIEW", OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] } },
            salesProduct: { id: productId, userId: session.user.id, dataset: { ownerUserId: session.user.id, type: "SALES", OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] } },
          },
          select: { id: true },
        });
        if (!mapping) {
          return NextResponse.json({ error: "ProductMapping tidak valid untuk konteks ini.", code: "INVALID_CONTEXT" }, { status: 409 });
        }
      }

      const insightInclude = {
        product: { select: { userId: true } },
        productMapping: {
          include: {
            reviewDataset: true,
            salesDataset: true,
            reviewProduct: { include: { dataset: true } },
            salesProduct: { include: { dataset: true } },
          },
        },
      } as const;
      const insightBaseWhere = {
        productId,
        product: { userId: session.user.id, dataset: { type: "SALES", ownerUserId: session.user.id } },
        isActive: true,
        isStale: false,
      } as const;

      let insight;
      if (readerContext.kind === "explicit") {
        insight = await tx.insight.findFirst({
          where: { ...insightBaseWhere, ...buildInsightReaderWhere(readerContext) },
          include: insightInclude,
        });
      } else {
        const activeInsights = await tx.insight.findMany({
          where: insightBaseWhere,
          include: insightInclude,
        });
        const resolution = selectAvailableInsightContext(activeInsights, session.user.id);
        if (resolution.kind === "none") return NextResponse.json(null, { status: 200 });
        if (resolution.kind === "invalid") {
          return NextResponse.json({ error: "Konteks Insight aktif tidak valid.", code: "INVALID_CONTEXT" }, { status: 409 });
        }
        if (resolution.kind === "required") {
          return NextResponse.json({
            error: "Pilih konteks Insight yang ingin ditampilkan.",
            code: "CONTEXT_REQUIRED",
            contexts: resolution.contexts,
          }, { status: 409 });
        }
        insight = resolution.insight;
      }
      if (!insight) return NextResponse.json(null, { status: 200 });

      const scopeResolution = resolveInsightReviewProduct(insight, insight.productMapping, session.user.id);
      if (!scopeResolution.allowed) {
        return NextResponse.json({ error: "Konteks Insight sudah tidak valid.", code: "INVALID_CONTEXT" }, { status: 409 });
      }
      const reviewProductId = scopeResolution.reviewProductId;

      const freq = insight.freq;
      if (freq !== "D" && freq !== "W") {
        return NextResponse.json({ error: "Frequency Insight tersimpan tidak valid.", code: "INVALID_FREQUENCY" }, { status: 409 });
      }
      const [predictions, allReviews, selection] = await Promise.all([
        tx.prediction.findMany({
          where: { productId, freq },
          orderBy: { predictionDate: "asc" },
          take: freq === "W" ? 4 : 7,
        }),
        reviewProductId
          ? tx.review.findMany({
              where: { productId: reviewProductId },
              select: { sentiment: true, reviewDate: true },
              orderBy: { reviewDate: "asc" },
            })
          : Promise.resolve([]),
        tx.forecastModelSelection.findUnique({
          where: { productId_frequency: { productId, frequency: freq } },
        }),
      ]);

    const analyzedReviews = allReviews.filter((item) => isCanonicalSentiment(item.sentiment));
    const sentimentSummary = summarizeSentiments(analyzedReviews);
    const totalReviews = sentimentSummary.analyzedTotal;
    const sentimentAvailable = insight.sentimentAvailable === true
      ? true
      : insight.sentimentAvailable === false ? false : null;
    const reviewAnalyticsAvailable =
      insight.scope === "MAPPED_COMBINED" && Boolean(reviewProductId && totalReviews > 0);
    const sentimentView = buildInsightSentimentView(insight);
    const positiveCount = sentimentSummary.counts.positive;
    const negativeCount = sentimentSummary.counts.negative;
    const neutralCount = sentimentSummary.counts.neutral;
    const percentage = (count: number) => reviewAnalyticsAvailable
      ? Math.round((count / totalReviews) * 1000) / 10
      : null;

    let sentimentTrendResponse: Record<string, unknown>;
    if (!reviewProductId) {
      sentimentTrendResponse = {
        status: "unavailable",
        first_period_positive: 0,
        second_period_positive: 0,
        delta: 0,
        trend: "unavailable",
        label: "Analisis sentiment belum tersedia",
        message: "Belum ada ProductMapping Review–Sales yang tervalidasi.",
      };
    } else if (analyzedReviews.length === 0) {
      sentimentTrendResponse = {
        status: "unavailable",
        first_period_positive: 0,
        second_period_positive: 0,
        delta: 0,
        trend: "unavailable",
        label: "Analisis sentiment belum tersedia",
        message: "Belum ada ulasan dengan label sentiment valid pada mapping ini.",
      };
    } else if (analyzedReviews.length < 10) {
      sentimentTrendResponse = {
        status: "insufficient_data",
        first_period_positive: 0,
        second_period_positive: 0,
        delta: 0,
        trend: "insufficient_data",
        label: "Data belum cukup",
        message: "Minimal 10 ulasan diperlukan untuk analisis tren",
      };
    } else {
      const midpoint = Math.floor(analyzedReviews.length / 2);
      const first = analyzedReviews.slice(0, midpoint);
      const second = analyzedReviews.slice(midpoint);
      const positiveRate = (items: typeof analyzedReviews) =>
        items.length ? Math.round((items.filter((item) => item.sentiment === "positive").length / items.length) * 1000) / 10 : 0;
      const firstPositive = positiveRate(first);
      const secondPositive = positiveRate(second);
      const delta = Math.round((secondPositive - firstPositive) * 10) / 10;
      const dateLabel = (value?: Date) => value ? new Date(value).toISOString().slice(0, 10) : "—";
      let trend = "stable", label = "Stabil", message = "Sentimen pelanggan relatif konsisten antar periode";
      if (delta > 5) {
        trend = "improving"; label = "Membaik";
        message = `Sentimen positif naik ${delta.toFixed(1)}% pada periode akhir`;
      } else if (delta < -5) {
        trend = "declining"; label = "Menurun";
        message = `Sentimen positif turun ${Math.abs(delta).toFixed(1)}% pada periode akhir`;
      }
      sentimentTrendResponse = {
        status: "ok", trend, label, message, delta,
        first_period_positive: firstPositive,
        second_period_positive: secondPositive,
        first_period_range: `${dateLabel(first[0]?.reviewDate)} — ${dateLabel(first[first.length - 1]?.reviewDate)}`,
        second_period_range: `${dateLabel(second[0]?.reviewDate)} — ${dateLabel(second[second.length - 1]?.reviewDate)}`,
        first_period_count: first.length,
        second_period_count: second.length,
      };
    }

    const forecastSummary = predictions.length ? {
      avg: Math.round(predictions.reduce((sum, item) => sum + item.predictedSales, 0) / predictions.length * 100) / 100,
      min: Math.min(...predictions.map((item) => item.predictedSales)),
      max: Math.max(...predictions.map((item) => item.predictedSales)),
    } : null;

    const { growthPercentage, forecastTrend } = deriveInsightGrowthMetrics(
      insight.demandGrowthPct,
      forecastSummary?.avg ?? 0,
    );

    // Nilai 0 adalah confidence valid; hanya null berarti belum tersedia.
    const confidence = insight.confidence == null ? null : Number(insight.confidence);
    const confidenceAvailable = confidence !== null && Number.isFinite(confidence);
    const confidenceColor = ["green", "yellow", "red", "gray"].includes(insight.confidenceColor ?? "")
      ? insight.confidenceColor!
      : confidenceAvailable ? "red" : "gray";

      return NextResponse.json({
      // Stable persisted identity is part of the reader contract.
      id: insight.id,
      executive_summary: sentimentView.executive_summary,
      summary: sentimentView.summary,
      health_score: sentimentView.health_score,
      health_label: sentimentView.health_label ?? (sentimentView.health_score_available === true ? getHealthLabel(insight.healthScore ?? 0) : "Belum tersedia"),
      insights: sentimentView.insights,
      recommendations: sentimentView.recommendations,
      dominant_issue: sentimentView.dominant_issue,
      risk_level: sentimentView.risk_level,
      llm_used: insight.llmUsed ?? false,
      freq,
      modelVersion: insight.modelVersion ?? "unavailable",
      metrics: {
        positive_percentage: percentage(positiveCount),
        negative_percentage: percentage(negativeCount),
        neutral_percentage: percentage(neutralCount),
        total_reviews: reviewProductId ? totalReviews : null,
        growth_percentage: growthPercentage,
        forecast_trend: forecastTrend,
        top_keyword: sentimentView.dominant_issue,
      },
      sentiment_trend: sentimentTrendResponse,
      sentiment_score: insight.sentimentScore,
      review_analytics: {
        status: reviewProductId ? (reviewAnalyticsAvailable ? "available" : "unavailable") : "not_applicable",
        available: reviewAnalyticsAvailable,
        analyzed_total: reviewProductId ? totalReviews : null,
        positive_percentage: percentage(positiveCount),
        negative_percentage: percentage(negativeCount),
        neutral_percentage: percentage(neutralCount),
        trend: sentimentTrendResponse,
      },
      scope: insight.scope,
      productMappingId: insight.scope === "MAPPED_COMBINED" ? insight.productMappingId : null,
      provenance: getInsightContextDescriptor(insight).provenance,
      sentiment_available: sentimentAvailable,
      sentiment_availability_status: sentimentView.sentiment_availability_status,
      health_score_available: sentimentView.health_score_available,
      health_score_basis: sentimentView.health_score_basis,
      confidence,
      confidence_context: {
        status: confidenceAvailable ? "available" : "unavailable",
        reason: confidenceAvailable ? null : "confidence_not_available",
        label: insight.confidenceLabel ?? (confidenceAvailable ? "Reliabilitas terukur" : "Belum tersedia"),
        message: insight.confidenceMessage ?? (confidenceAvailable
          ? "Skor dihitung dari Validation WAPE pada data validasi."
          : "Confidence belum tersedia karena evaluasi belum memenuhi persyaratan."),
        color: confidenceColor,
      },
      validation: selection ? {
        wape: selection.validationWape,
        mae: selection.validationMae,
        rmse: selection.validationRmse,
        n_predictions: selection.nPredictions,
        evaluation_status: selection.evaluationStatus,
      } : null,
      forecastSummary,
      });
    }, { isolationLevel: "RepeatableRead" });
  } catch (error) {
    console.error("Error inside GET insights route:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

function getHealthLabel(score: number): string {
  if (score >= 75) return "Sangat Baik";
  if (score >= 55) return "Baik";
  if (score >= 35) return "Perlu Perhatian";
  return "Kritis";
}


export async function POST(
  request: NextRequest,
  context: { params: Promise<{ productId: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { productId } = await context.params;
  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      userId: session.user.id,
      dataset: { type: "SALES", ownerUserId: session.user.id },
    },
    select: { id: true },
  });
  if (!product) {
    return NextResponse.json({ error: "Produk tidak ditemukan" }, { status: 404 });
  }

  const internalSecret = process.env.INTERNAL_API_SECRET;
  if (!internalSecret) {
    return NextResponse.json(
      { error: "INTERNAL_API_SECRET belum dikonfigurasi" },
      { status: 503 },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Body JSON tidak valid", category: "INVALID_REQUEST" }, { status: 400 });
  }
  let generationRequest: ReturnType<typeof normalizeInsightGenerationRequest>;
  try {
    generationRequest = normalizeInsightGenerationRequest(rawBody);
  } catch (error) {
    if (error instanceof InsightGenerationRequestError) {
      return NextResponse.json({ error: error.message, category: error.code }, { status: 400 });
    }
    return NextResponse.json({ error: "Request Insight tidak valid", category: "INVALID_REQUEST" }, { status: 400 });
  }

  const aiServiceUrl = resolveSentimentServiceUrl(process.env);

  try {
    // Weekly Insight must consume a saved weekly forecast snapshot. Generate
    // that snapshot first; the AI generator deliberately never falls back to D.
    if (generationRequest.frequency === "W") {
      const forecastResult = await requestInternalService({
        serviceUrl: aiServiceUrl,
        secret: internalSecret,
        path: `/forecast/v2/${encodeURIComponent(productId)}?frequency=W`,
        method: "POST",
        timeoutMs: 120000,
      });
      if (!forecastResult.ok) {
        console.error("Weekly forecast preparation failed", {
          category: forecastResult.category,
        });
        return NextResponse.json(
          { error: "Forecast mingguan tidak dapat disiapkan.", category: forecastResult.category },
          { status: forecastResult.category === "timeout" ? 504 : 503 },
        );
      }
      const forecastResponse = forecastResult.response;
      if (!forecastResponse.ok) {
        const forecastPayload = await forecastResponse.json().catch(() => null);
        console.error("Weekly forecast service rejected request", {
          status: forecastResponse.status,
        });
        return NextResponse.json(
          {
            error: typeof forecastPayload?.detail === "string"
              ? forecastPayload.detail
              : "Forecast mingguan gagal dibuat.",
            category: "WEEKLY_FORECAST_FAILED",
          },
          { status: forecastResponse.status === 422 ? 422 : 502 },
        );
      }
    }

    const requestResult = await requestInternalService({
      serviceUrl: aiServiceUrl,
      secret: internalSecret,
      path: `/generate-insight/${encodeURIComponent(productId)}`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(generationRequest),
      timeoutMs: 120000,
    });
    if (!requestResult.ok) {
      console.error("Insight service request failed", { category: requestResult.category });
      return NextResponse.json({ error: "AI service tidak tersedia", category: requestResult.category }, {
        status: requestResult.category === "timeout" ? 504 : 503,
      });
    }
    const response = requestResult.response;
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const upstreamCode =
        typeof payload?.detail === "object" && payload.detail !== null && "code" in payload.detail
          ? payload.detail.code
          : undefined;
      const diagnostic = getInsightUpstreamDiagnostic(payload?.detail);
      console.error("Insight service rejected request", {
        status: response.status,
        ...(diagnostic ? { errorId: diagnostic.errorId } : {}),
      });
      const mappingErrors: Record<string, { status: number; error: string }> = {
        AMBIGUOUS_MAPPING: { status: 409, error: "Pilih ProductMapping untuk konteks Insight ini." },
        MAPPING_NOT_FOUND: { status: 404, error: "ProductMapping tidak ditemukan untuk produk ini." },
        MAPPING_NOT_VALID: { status: 409, error: "ProductMapping sudah tidak valid. Muat ulang daftar mapping." },
        MAPPING_CONTEXT_REQUIRED: { status: 400, error: "Pilih ProductMapping untuk MAPPED_COMBINED." },
      };
      if (typeof upstreamCode === "string" && mappingErrors[upstreamCode]) {
        const mappedError = mappingErrors[upstreamCode];
        return NextResponse.json({ error: mappedError.error, category: upstreamCode }, { status: mappedError.status });
      }
      if (response.status === 404) {
        return NextResponse.json({ error: "Produk atau ProductMapping tidak ditemukan", category: "NOT_FOUND" }, { status: 404 });
      }
      return NextResponse.json({
        error: "Gagal membuat Insight",
        category: response.status === 401 || response.status === 403 ? "authentication_rejected" : "upstream_http_error",
        ...(diagnostic ? { diagnostic } : {}),
      }, {
        status: response.status === 409 ? 409 : response.status === 422 ? 422 : 502,
      });
    }
    if (payload === null) return NextResponse.json({ error: "AI service mengembalikan respons tidak valid" }, { status: 502 });
    return NextResponse.json(payload);
  } catch {
    console.error("Insight client failed", { category: "unexpected" });
    return NextResponse.json({ error: "AI service tidak dapat dijangkau" }, { status: 503 });
  }
}
