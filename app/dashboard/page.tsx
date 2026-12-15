"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { InsightResponse } from "@/types/insight";

import { safeFetch } from "@/lib/safe-fetch";
import ComplaintsCard from "@/components/dashboard/ComplaintsCard";
import SalesChart from "@/components/dashboard/SalesChart";
import ForecastChart from "@/components/dashboard/ForecastChart";
import InsightCard from "@/components/dashboard/InsightCard";
import InsightPanel from "@/components/dashboard/InsightPanel";
import SentimentDistribution from "@/components/dashboard/SentimentDistribution";
import ProductRanking from "@/components/dashboard/ProductRanking";
import RiskOverview from "@/components/dashboard/RiskOverview";
import SentimentTrendCard from "@/components/dashboard/SentimentTrendCard";
import { mergeForecastData } from "@/lib/mergeForecastData";
import {
  getSelectedProductId,
  setSelectedProductId,
} from "@/lib/product-selection";
import {
  buildInsightReadUrl,
  getInsightContextKey,
  insightContextLabel,
  insightResponseMatchesContext,
  resolveDashboardInsightContext,
} from "@/lib/dashboard-insight-context.mjs";
import { Loader2 } from "lucide-react";

type ProductInsightContext = {
  frequency?: "D" | "W" | null;
  freq?: "D" | "W" | null;
  scope: string;
  productMappingId?: string | null;
  provenance?: {
    reviewProductId?: string | null;
    reviewDatasetId?: string | null;
    salesDatasetId?: string | null;
  } | null;
};
type Product = {
  id: string;
  name: string;
  datasetType?: "REVIEW" | "SALES" | "LEGACY_UNCLASSIFIED" | null;
  contexts?: ProductInsightContext[];
};
const EMPTY_PRODUCT_CONTEXTS: ProductInsightContext[] = [];

type ForecastPoint = {
  date: string;
  actual?: number | null;
  predicted?: number | null;
  upper?: number | null;
  lower?: number | null;
};

type ForecastSummary = {
  avg: number;
  min: number;
  max: number;
  lower: number;
  upper: number;
};

type SentimentTimelinePoint = { date: string; total: number };

type DashboardAnalyticsResponse = {
  topKeywords?: [string, number][];
  chartData?: SentimentTimelinePoint[];
  totalReviews?: number;
  totalProducts?: number;
  avgRating?: number;
  sentimentStats?: { positive: number; neutral: number; negative: number };
};

export default function DashboardPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [isRedirecting, setIsRedirecting] = useState(false);

  const [, setChartData] = useState<SentimentTimelinePoint[]>([]);
  const [forecastData, setForecastData] = useState<ForecastPoint[]>([]);
  const [growth, setGrowth] = useState<number>(0);
  const [, setTopKeywords] = useState<[string, number][]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [productsLoaded, setProductsLoaded] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<string>("");
  const [insight, setInsight] = useState<InsightResponse | null>(null);
  const [selectedContextKey, setSelectedContextKey] = useState("");
  const [insightError, setInsightError] = useState("");
  const [loadedInsightContextKey, setLoadedInsightContextKey] = useState("");

  const [, setAnalyticsLoading] = useState(true);
  const [forecastLoading, setForecastLoading] = useState(true);
  const [insightLoading, setInsightLoading] = useState(true);
  const [complaintsLoading, setComplaintsLoading] = useState(true);

  const [confidence, setConfidence] = useState<number | null>(null);
  const [forecastSummary, setForecastSummary] =
    useState<ForecastSummary | null>(null);
  const [stats, setStats] = useState({
    totalReviews: 0,
    avgRating: 0,
    totalProducts: 0,
  });
  const [complaints, setComplaints] = useState<[string, number][]>([]);
  const [confidenceContext, setConfidenceContext] = useState<{
    label: string;
    message: string;
    color: "green" | "yellow" | "red" | "gray";
  } | null>(null);
  const [modelUsed, setModelUsed] = useState<string>("");
  const selectedProductData = products.find(
    (item) => item.id === selectedProduct,
  );
  const productContexts =
    selectedProductData?.contexts ?? EMPTY_PRODUCT_CONTEXTS;
  const selectableContexts = productContexts.filter((context) =>
    Boolean(getInsightContextKey(selectedProduct, context)),
  );
  const contextResolution = useMemo(
    () =>
      resolveDashboardInsightContext(
        selectedProduct,
        productContexts,
        selectedContextKey,
      ),
    [selectedProduct, productContexts, selectedContextKey],
  );
  const selectedContext =
    contextResolution.kind === "selected" ? contextResolution.context : null;
  const effectiveContextKey = selectedContext
    ? (getInsightContextKey(selectedProduct, selectedContext) ?? "")
    : "";
  const freq = selectedContext?.frequency ?? "D";
  const salesProducts = products.filter((item) => item.datasetType === "SALES");
  const reviewProductId =
    selectedContext?.scope === "MAPPED_COMBINED"
      ? (selectedContext.provenance?.reviewProductId ?? null)
      : null;

  // ── AUTH CHECK ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (status === "loading" || isRedirecting) return;
    if (!session) {
      setIsRedirecting(true);
      router.push("/login");
    }
  }, [session, status, router, isRedirecting]);

  // ── PRODUCTS ──────────────────────────────────────────────────────────────
  useEffect(() => {
    const fetchProducts = async () => {
      try {
        const data = await safeFetch<Product[]>("/api/products", []);
        setProducts(data);
        const salesData = data.filter((item) => item.datasetType === "SALES");
        if (salesData.length > 0) {
          const savedProductId = getSelectedProductId();
          const initialProduct =
            salesData.find((item) => item.id === savedProductId) ??
            salesData[0];
          setSelectedProduct(initialProduct.id);
        } else {
          setSelectedProduct("");
          setAnalyticsLoading(false);
          setForecastLoading(false);
          setInsightLoading(false);
          setComplaintsLoading(false);
        }
      } catch (err) {
        console.error("Error fetching products:", err);
        setAnalyticsLoading(false);
        setForecastLoading(false);
        setInsightLoading(false);
        setComplaintsLoading(false);
      } finally {
        setProductsLoaded(true);
      }
    };
    if (session) fetchProducts();
  }, [session]);

  useEffect(() => {
    if (selectedProduct) setSelectedProductId(selectedProduct);
  }, [selectedProduct]);

  // ── ANALYTICS ─────────────────────────────────────────────────────────────
  // ── ANALYTICS ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!session) return;

    // Tidak ada mapping REVIEW yang valid untuk konteks aktif.
    if (!reviewProductId) {
      setTopKeywords([]);
      setChartData([]);
      setStats({
        totalReviews: 0,
        avgRating: 0,
        totalProducts: products.length,
      });
      setAnalyticsLoading(false);
      return;
    }

    let cancelled = false;

    const loadAnalytics = async () => {
      try {
        setAnalyticsLoading(true);

        const analytics = await safeFetch<DashboardAnalyticsResponse>(
          `/api/dashboard-analytics?productId=${encodeURIComponent(reviewProductId)}`,
          {
            topKeywords: [],
            chartData: [],
            totalReviews: 0,
            avgRating: 0,
            sentimentStats: { positive: 0, neutral: 0, negative: 0 },
          },
        );

        if (cancelled) return;

        setTopKeywords(analytics.topKeywords || []);
        setChartData(analytics.chartData || []);
        setStats({
          totalReviews: analytics.totalReviews || 0,
          avgRating: Math.round((analytics.avgRating || 0) * 10) / 10,
          totalProducts: products.length,
        });
      } finally {
        if (!cancelled) setAnalyticsLoading(false);
      }
    };

    loadAnalytics();

    return () => {
      cancelled = true;
    };
  }, [reviewProductId, products.length, session]);

  // ── INSIGHT ───────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!selectedProduct || !session) return;

    if (contextResolution.kind !== "selected" || !selectedContext) {
      setInsight(null);
      setInsightLoading(false);
      setInsightError(
        contextResolution.kind === "required"
          ? "Pilih konteks Insight yang tersedia."
          : contextResolution.kind === "invalid"
            ? "Konteks yang dipilih tidak tersedia lagi. Pilih konteks aktif secara eksplisit."
            : "",
      );
      setForecastSummary(null);
      setGrowth(0);
      setConfidence(null);
      setConfidenceContext(null);
      setModelUsed("");
      setLoadedInsightContextKey("");
      return;
    }

    const controller = new AbortController();
    const loadInsight = async () => {
      try {
        setInsightLoading(true);
        setInsightError("");
        setInsight(null);
        setForecastSummary(null);
        setGrowth(0);
        setConfidence(null);
        setConfidenceContext(null);
        setModelUsed("");
        setLoadedInsightContextKey("");
        const response = await fetch(
          buildInsightReadUrl(selectedProduct, selectedContext),
          {
            cache: "no-store",
            signal: controller.signal,
          },
        );
        const insightData = await response.json().catch(() => null);
        if (
          response.status === 409 &&
          insightData?.code === "CONTEXT_REQUIRED"
        ) {
          setProducts((current) =>
            current.map((product) =>
              product.id === selectedProduct
                ? { ...product, contexts: insightData.contexts ?? [] }
                : product,
            ),
          );
          setSelectedContextKey("");
          setInsightError(
            "Pilih konteks Insight yang tersedia sebelum melihat hasil.",
          );
          return;
        }
        if (!response.ok) {
          setInsightError(
            insightData?.code === "INVALID_CONTEXT"
              ? "Konteks atau ProductMapping sudah tidak valid. Muat ulang daftar produk dan pilih konteks yang masih aktif."
              : insightData?.error ||
                  insightData?.message ||
                  "Insight untuk konteks ini tidak dapat dimuat.",
          );
          return;
        }
        if (!insightData) return;
        if (!insightResponseMatchesContext(insightData, selectedContext)) {
          setInsightError(
            "Respons Insight tidak cocok dengan konteks yang dipilih. Hasil tidak ditampilkan.",
          );
          return;
        }
        setInsight({
          executive_summary:
            insightData.executive_summary || "Belum ada ringkasan.",
          summary: insightData.summary || "Belum ada insight AI.",
          health_score: insightData.health_score ?? null,
          health_label: insightData.health_label || "Belum dianalisis",
          insights: insightData.insights || [],
          recommendations: insightData.recommendations || [],
          dominant_issue: insightData.dominant_issue || "—",
          risk_level: insightData.risk_level || "unavailable",
          scope: insightData.scope,
          sentiment_available: insightData.sentiment_available,
          health_score_available: insightData.health_score_available,
          health_score_basis: insightData.health_score_basis,
          llm_used: insightData.llm_used ?? false,
          metrics: insightData.metrics,
          sentiment_trend: insightData.sentiment_trend,
          confidence: insightData.confidence ?? null,
          confidence_context: insightData.confidence_context ?? null,
          modelVersion: insightData.modelVersion || "prophet",
          freq: insightData.freq,
        });
        setLoadedInsightContextKey(effectiveContextKey);
        if (insightData.forecastSummary) {
          setForecastSummary(insightData.forecastSummary);
        }
        const growthPct = insightData.metrics?.growth_percentage ?? 0;
        setGrowth(growthPct);
        setConfidence(insightData.confidence ?? null);
        setConfidenceContext(insightData.confidence_context ?? null);
        setModelUsed(insightData.modelVersion || "prophet");
      } catch (error) {
        if (!controller.signal.aborted) {
          setInsightError(
            error instanceof Error
              ? error.message
              : "Insight tidak dapat dimuat.",
          );
        }
      } finally {
        if (!controller.signal.aborted) setInsightLoading(false);
      }
    };
    loadInsight();
    return () => controller.abort();
  }, [
    selectedProduct,
    session,
    effectiveContextKey,
    contextResolution.kind,
    selectedContext,
  ]);

  // ── FORECAST ──────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!selectedProduct || !session) return;
    if (!selectedContext || loadedInsightContextKey !== effectiveContextKey) {
      setForecastData([]);
      setForecastLoading(false);
      return;
    }

    const controller = new AbortController();
    const loadForecast = async () => {
      try {
        setForecastLoading(true);
        setForecastData([]);
        const response = await fetch(
          `/api/predictions/${encodeURIComponent(selectedProduct)}?freq=${selectedContext.frequency}`,
          { cache: "no-store", signal: controller.signal },
        );
        const forecast = response.ok
          ? await response.json()
          : { sales: [], predictions: [] };
        setForecastData(
          mergeForecastData(
            forecast.sales,
            forecast.predictions,
          ) as ForecastPoint[],
        );
        setModelUsed((current) => current || "prophet");
      } catch {
        if (!controller.signal.aborted) setForecastData([]);
      } finally {
        if (!controller.signal.aborted) setForecastLoading(false);
      }
    };
    loadForecast();
    return () => controller.abort();
  }, [
    selectedProduct,
    session,
    selectedContext,
    effectiveContextKey,
    loadedInsightContextKey,
  ]);

  // ── COMPLAINTS ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!session) return;

    if (!reviewProductId) {
      setComplaints([]);
      setComplaintsLoading(false);
      return;
    }

    let cancelled = false;

    const loadComplaints = async () => {
      try {
        setComplaintsLoading(true);

        const complaintsData = await safeFetch(
          `/api/complaints/${encodeURIComponent(reviewProductId)}`,
          { topKeywords: [] },
        );

        if (cancelled) return;

        setComplaints(complaintsData.topKeywords || []);
      } finally {
        if (!cancelled) setComplaintsLoading(false);
      }
    };

    loadComplaints();

    return () => {
      cancelled = true;
    };
  }, [reviewProductId, session]);

  // ── FORECAST DATA FRESHNESS ──────────────────────────────────────────────
  const actualDates = forecastData
    .filter((point) => point.actual != null && Number.isFinite(point.actual))
    .map((point) => point.date)
    .filter((date) => !Number.isNaN(Date.parse(date)))
    .sort();

  const lastActualDate = actualDates.length
    ? actualDates[actualDates.length - 1]
    : null;

  const forecastDataAgeDays = lastActualDate
    ? Math.max(
        0,
        Math.floor(
          (Date.now() - new Date(`${lastActualDate}T00:00:00`).getTime()) /
            86400000,
        ),
      )
    : null;

  // ── LOADING UI ────────────────────────────────────────────────────────────
  if (status === "loading" || isRedirecting) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="h-10 w-10 animate-spin text-primary" />
          <p className="text-sm text-muted">Memuat dashboard...</p>
        </div>
      </div>
    );
  }

  if (!session) return null; // tidak akan pernah dirender karena redirect

  // ── RENDER ────────────────────────────────────────────────────────────────
  return (
    <div className="mx-auto max-w-300 space-y-4 pb-8 sm:space-y-5 lg:space-y-6 lg:pb-10 bg-background text-foreground">
      <InsightCard
        insight={insight}
        products={salesProducts}
        selectedProduct={selectedProduct}
        onProductChange={(productId) => {
          setSelectedProduct(productId);
          setSelectedContextKey("");
          setInsightError("");
        }}
        loading={!productsLoaded || insightLoading}
      />

      <section className="glass-card space-y-2 rounded-xl border border-border p-4">
        <h2 className="text-sm font-semibold">Konteks Insight dan Forecast</h2>
        {!selectedProduct ? (
          <p className="text-sm text-muted">
            Pilih Product SALES untuk melihat konteks analisis.
          </p>
        ) : selectableContexts.length === 0 ? (
          <p className="text-sm text-muted">
            Belum ada konteks Insight aktif untuk Product ini.
          </p>
        ) : selectableContexts.length === 1 &&
          contextResolution.kind !== "invalid" ? (
          <p className="text-sm text-muted">
            {insightContextLabel(selectableContexts[0])}
          </p>
        ) : (
          <label className="block max-w-2xl text-sm">
            Pilih konteks aktif. Forecast memakai frequency yang sama dengan
            Insight.
            <select
              aria-label="Pilih konteks Insight dan Forecast"
              value={selectedContext ? effectiveContextKey : ""}
              onChange={(event) => setSelectedContextKey(event.target.value)}
              className="mt-2 block h-11 w-full rounded-lg border border-border bg-card px-3 text-sm"
            >
              <option value="">Pilih konteks</option>
              {selectableContexts.map((context) => {
                const key = getInsightContextKey(selectedProduct, context)!;
                return (
                  <option key={key} value={key}>
                    {insightContextLabel(context)}
                  </option>
                );
              })}
            </select>
          </label>
        )}
        {contextResolution.kind === "invalid" &&
          selectableContexts.length === 0 && (
            <button
              type="button"
              onClick={async () => {
                const refreshed = await safeFetch<Product[]>(
                  "/api/products",
                  [],
                );
                setProducts(refreshed);
                setSelectedContextKey("");
              }}
              className="text-xs text-primary underline"
            >
              Cari ulang konteks aktif
            </button>
          )}
        {insightError && (
          <p role="alert" className="text-sm text-danger">
            {insightError}
          </p>
        )}
      </section>

      <ProductRanking />

      <InsightPanel
        insight={insight}
        totalReviews={stats.totalReviews}
        avgRating={stats.avgRating}
        totalProducts={stats.totalProducts}
        loading={insightLoading}
      />

      {forecastDataAgeDays !== null && forecastDataAgeDays > 30 && (
        <div
          role="status"
          className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
        >
          Data penjualan terakhir tercatat pada {lastActualDate}. Dataset
          berusia sekitar {forecastDataAgeDays.toLocaleString("id-ID")} hari;
          perbarui data sebelum menggunakan prediksi sebagai dasar keputusan
          operasional.
        </div>
      )}

      {/* ROW A: Sentiment Distribution + Forecast */}
      <div className="grid grid-cols-1 gap-4">
        <div className="grid grid-cols-1 gap-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 overflow-hidden">
            <SentimentDistribution
              positive={Math.round(insight?.metrics?.positive_percentage ?? 0)}
              neutral={Math.round(insight?.metrics?.neutral_percentage ?? 0)}
              negative={Math.round(insight?.metrics?.negative_percentage ?? 0)}
              loading={insightLoading}
              available={insight?.sentiment_available}
            />
            <SentimentTrendCard
              data={insight?.sentiment_trend}
              loading={insightLoading}
            />
          </div>
        </div>

        <ForecastChart
          data={forecastData}
          growth={growth}
          confidence={confidence}
          confidenceContext={confidenceContext}
          modelUsed={modelUsed}
          forecastSummary={forecastSummary}
          freq={freq}
          loading={forecastLoading}
        />
      </div>

      {/* ROW B: Sales + Forecast Chart */}
      <SalesChart
        data={forecastData}
        modelUsed={modelUsed}
        loading={forecastLoading}
      />

      {/* ROW C: Complaints + Risk Overview */}
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        <ComplaintsCard data={complaints} loading={complaintsLoading} />
        <RiskOverview insight={insight} loading={insightLoading} />
      </div>
    </div>
  );
}
