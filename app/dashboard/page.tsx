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
  buildInsightReadUrl,
  getInsightContextKey,
  insightContextLabel,
  insightResponseMatchesContext,
  resolveDashboardInsightContext,
} from "@/lib/dashboard-insight-context.mjs";
import { Activity, Loader2 } from "lucide-react";

type ProductInsightContext = {
  frequency?: "D" | "W" | null;
  freq?: "D" | "W" | null;
  generationId?: string | null;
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

type ForecastValidation = {
  mae: number | null;
  rmse: number | null;
  wape: number | null;
  n_predictions: number;
};

type ForecastConfidence = {
  score: number | null;
  label: string;
  message: string;
  color: "green" | "yellow" | "red" | "gray";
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


type SavedDashboardSelection = {
  productId: string;
  frequency: "D" | "W";
  scope: "SALES_ONLY" | "MAPPED_COMBINED";
  productMappingId: string | null;
};

function contextSelection(
  productId: string,
  context: ProductInsightContext,
): SavedDashboardSelection | null {
  const frequency = context.frequency ?? context.freq;
  if (!productId || (frequency !== "D" && frequency !== "W")) return null;
  if (context.scope !== "SALES_ONLY" && context.scope !== "MAPPED_COMBINED") return null;
  const productMappingId = context.productMappingId ?? null;
  if (context.scope === "MAPPED_COMBINED" && !productMappingId) return null;
  return { productId, frequency, scope: context.scope, productMappingId };
}

function savedSelectionMatches(
  productId: string,
  context: ProductInsightContext,
  saved: SavedDashboardSelection | null,
): boolean {
  const candidate = contextSelection(productId, context);
  return Boolean(candidate && saved &&
    candidate.productId === saved.productId &&
    candidate.frequency === saved.frequency &&
    candidate.scope === saved.scope &&
    candidate.productMappingId === saved.productMappingId);
}

function readDashboardSelection(userId: string): SavedDashboardSelection | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const productId = params.get("productId");
  const frequency = params.get("frequency");
  const scope = params.get("scope");
  const productMappingId = params.get("productMappingId");
  if (productId && (frequency === "D" || frequency === "W") &&
      (scope === "SALES_ONLY" || scope === "MAPPED_COMBINED") &&
      (scope === "SALES_ONLY" ? !productMappingId : Boolean(productMappingId))) {
    return { productId, frequency, scope, productMappingId };
  }
  try {
    const raw = window.sessionStorage.getItem(`nusantara-insight:dashboard-context:${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedDashboardSelection;
    if (typeof parsed.productId === "string" &&
        (parsed.frequency === "D" || parsed.frequency === "W") &&
        (parsed.scope === "SALES_ONLY" || parsed.scope === "MAPPED_COMBINED") &&
        (parsed.scope === "SALES_ONLY" ? parsed.productMappingId === null : typeof parsed.productMappingId === "string")) {
      return parsed;
    }
  } catch { /* Storage may be unavailable or malformed. */ }
  return null;
}

function defaultContext(contexts: ProductInsightContext[]): ProductInsightContext | null {
  const preference = [
    (item: ProductInsightContext) => (item.frequency ?? item.freq) === "D" && item.scope === "MAPPED_COMBINED",
    (item: ProductInsightContext) => (item.frequency ?? item.freq) === "D" && item.scope === "SALES_ONLY",
    (item: ProductInsightContext) => (item.frequency ?? item.freq) === "W" && item.scope === "MAPPED_COMBINED",
    (item: ProductInsightContext) => (item.frequency ?? item.freq) === "W" && item.scope === "SALES_ONLY",
  ];
  for (const matches of preference) {
    const found = contexts.find(matches);
    if (found) return found;
  }
  return null;
}

export default function DashboardPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [isRedirecting, setIsRedirecting] = useState(false);

  const [, setChartData] = useState<SentimentTimelinePoint[]>([]);
  const [forecastData, setForecastData] = useState<ForecastPoint[]>([]);
  const [forecastDataThroughDate, setForecastDataThroughDate] = useState<string | null>(null);
  const [growth, setGrowth] = useState<number>(0);
  const [, setTopKeywords] = useState<[string, number][]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [productsLoaded, setProductsLoaded] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<string>("");
  const [insight, setInsight] = useState<InsightResponse | null>(null);
  const [selectedContextKey, setSelectedContextKey] = useState("");
  const [insightError, setInsightError] = useState("");
  const [forecastRefreshKey, setForecastRefreshKey] = useState(0);
  const [loadedInsightContextKey, setLoadedInsightContextKey] = useState("");
  const [loadedForecastContextKey, setLoadedForecastContextKey] = useState("");

  const [, setAnalyticsLoading] = useState(true);
  const [forecastLoading, setForecastLoading] = useState(true);
  const [insightLoading, setInsightLoading] = useState(true);
  const [complaintsLoading, setComplaintsLoading] = useState(true);

  const [confidence, setConfidence] = useState<number | null>(null);
  const [validation, setValidation] = useState<ForecastValidation | null>(null);
  const [fallbackUsed, setFallbackUsed] = useState(false);
  const [forecastSummary, setForecastSummary] =
    useState<ForecastSummary | null>(null);
  const [stats, setStats] = useState({
    totalReviews: 0,
    avgRating: 0,
    totalProducts: 0,
  });
  const [complaints, setComplaints] = useState<[string, number][]>([]);
  const [loadedComplaintsProductId, setLoadedComplaintsProductId] =
    useState("");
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
  const insightIsCurrent = Boolean(
    effectiveContextKey && loadedInsightContextKey === effectiveContextKey,
  );
  const visibleInsight = insightIsCurrent ? insight : null;
  const insightDisplayLoading = Boolean(
    selectedProduct && selectedContext && (insightLoading || !insightIsCurrent),
  );
  const forecastFrequency = selectedContext?.frequency ?? "D";
  const forecastContextKey = JSON.stringify([
    selectedProduct,
    forecastFrequency,
    forecastRefreshKey,
  ]);
  const forecastIsCurrent = Boolean(
    selectedProduct && loadedForecastContextKey === forecastContextKey,
  );
  const visibleForecastData = forecastIsCurrent ? forecastData : [];
  const forecastDisplayLoading = Boolean(
    selectedProduct && (forecastLoading || !forecastIsCurrent),
  );
  const visibleForecastSummary = insightIsCurrent ? forecastSummary : null;
  const visibleGrowth = insightIsCurrent ? growth : 0;
  const visibleConfidence = forecastIsCurrent ? confidence : null;
  const visibleConfidenceContext = forecastIsCurrent ? confidenceContext : null;
  const visibleValidation = forecastIsCurrent ? validation : null;
  const visibleFallbackUsed = forecastIsCurrent && fallbackUsed;
  const visibleModelUsed = forecastIsCurrent ? modelUsed : "";
  const complaintsIsCurrent = Boolean(
    reviewProductId && loadedComplaintsProductId === reviewProductId,
  );
  const visibleComplaints = complaintsIsCurrent ? complaints : [];
  const complaintsDisplayLoading = Boolean(
    reviewProductId && (complaintsLoading || !complaintsIsCurrent),
  );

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
          const saved = readDashboardSelection(session?.user?.id ?? "");
          const initialProduct =
            salesData.find((item) => item.id === saved?.productId) ??
            salesData[0];
          setSelectedProduct(initialProduct.id);
          const matchingContext = saved?.productId === initialProduct.id
            ? initialProduct.contexts?.find((item) => savedSelectionMatches(initialProduct.id, item, saved))
            : null;
          const initialContext = matchingContext ?? defaultContext(initialProduct.contexts ?? []);
          setSelectedContextKey(
            initialContext ? getInsightContextKey(initialProduct.id, initialContext) ?? "" : "",
          );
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
    if (!selectedProduct || !session?.user?.id || !selectedContext) return;
    const selection = contextSelection(selectedProduct, selectedContext);
    if (!selection) return;
    const storageKey = `nusantara-insight:dashboard-context:${session.user.id}`;
    try { window.sessionStorage.setItem(storageKey, JSON.stringify(selection)); } catch { /* Storage is optional. */ }
    const params = new URLSearchParams(window.location.search);
    params.set("productId", selection.productId);
    params.set("frequency", selection.frequency);
    params.set("scope", selection.scope);
    if (selection.productMappingId) params.set("productMappingId", selection.productMappingId);
    else params.delete("productMappingId");
    const nextUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  }, [selectedProduct, selectedContext, session?.user?.id]);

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
        setLoadedInsightContextKey("");

        // Synthetic generation options are created lazily for the explicitly
        // selected frequency/scope. Refresh products afterward so the option
        // becomes a persisted context, not a placeholder.
        if (!selectedContext.generationId) {
          const generationResponse = await fetch(
            `/api/insights/${encodeURIComponent(selectedProduct)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                frequency: selectedContext.frequency,
                scope: selectedContext.scope,
                ...(selectedContext.productMappingId
                  ? { productMappingId: selectedContext.productMappingId }
                  : {}),
              }),
              signal: controller.signal,
            },
          );
          const generationPayload = await generationResponse.json().catch(() => null);
          if (!generationResponse.ok) {
            setInsightError(
              generationPayload?.error ||
                `Insight ${selectedContext.frequency === "D" ? "harian" : "mingguan"} tidak dapat dibuat.`,
            );
            return;
          }
          const refreshedProducts = await safeFetch<Product[]>("/api/products", []);
          if (controller.signal.aborted) return;
          setProducts(refreshedProducts);
          setForecastRefreshKey((current) => current + 1);
          return;
        }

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
          executive_summary: insightData.executive_summary ?? "",
          summary: insightData.summary ?? "",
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

  // ── SALES + FORECAST DATA ─────────────────────────────────────────────────
  // Data SALES harus tetap ditampilkan meskipun produk belum memiliki konteks
  // REVIEW/Insight. Endpoint predictions juga mengembalikan histori penjualan,
  // sehingga dashboard dapat menampilkan Ringkasan Permintaan dari data aktual.
  useEffect(() => {
    if (!session) return;

    if (!selectedProduct) {
      setLoadedForecastContextKey(forecastContextKey);
      setForecastData([]);
      setForecastDataThroughDate(null);
      setConfidence(null);
      setConfidenceContext(null);
      setValidation(null);
      setFallbackUsed(false);
      setModelUsed("");
      setForecastLoading(false);
      return;
    }

    const controller = new AbortController();
    const loadForecast = async () => {
      try {
        setForecastLoading(true);
        setForecastData([]);

        // Jika belum ada konteks Insight, gunakan frekuensi harian untuk
        // membaca histori SALES. Prediksi tersimpan tetap opsional.
        const frequency = selectedContext ? selectedContext.frequency : "D";
        const response = await fetch(
          `/api/predictions/${encodeURIComponent(selectedProduct)}?freq=${frequency}`,
          { cache: "no-store", signal: controller.signal },
        );

        if (!response.ok) {
          throw new Error("Data penjualan produk tidak dapat dimuat.");
        }

        const forecast = await response.json() as {
          sales?: unknown[];
          predictions?: unknown[];
          dataThroughDate?: string | null;
          confidence?: ForecastConfidence | null;
          validation?: ForecastValidation | null;
          model_used?: string | null;
          fallback_used?: boolean;
        };
        if (controller.signal.aborted) return;

        setForecastData(
          mergeForecastData(
            Array.isArray(forecast.sales) ? forecast.sales : [],
            Array.isArray(forecast.predictions) ? forecast.predictions : [],
          ) as ForecastPoint[],
        );
        setForecastDataThroughDate(forecast.dataThroughDate ?? null);

        const forecastConfidence = forecast.confidence;
        setConfidence(
          typeof forecastConfidence?.score === "number" &&
            Number.isFinite(forecastConfidence.score)
            ? forecastConfidence.score
            : null,
        );
        setConfidenceContext(
          forecastConfidence?.label && forecastConfidence?.message
            ? {
                label: forecastConfidence.label,
                message: forecastConfidence.message,
                color: forecastConfidence.color ?? "gray",
              }
            : null,
        );
        const rawValidation = forecast.validation;
        setValidation(
          rawValidation
            ? {
                mae: typeof rawValidation.mae === "number" ? rawValidation.mae : null,
                rmse: typeof rawValidation.rmse === "number" ? rawValidation.rmse : null,
                wape:
                  typeof rawValidation.wape === "number" &&
                  Number.isFinite(rawValidation.wape)
                    ? rawValidation.wape
                    : null,
                n_predictions:
                  typeof rawValidation.n_predictions === "number" &&
                  Number.isFinite(rawValidation.n_predictions)
                    ? rawValidation.n_predictions
                    : 0,
              }
            : null,
        );
        setFallbackUsed(Boolean(forecast.fallback_used));
        setModelUsed(typeof forecast.model_used === "string" ? forecast.model_used : "");
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(
            "Error fetching dashboard sales and forecast data:",
            error,
          );
          setForecastData([]);
          setForecastDataThroughDate(null);
          setConfidence(null);
          setConfidenceContext(null);
          setValidation(null);
          setFallbackUsed(false);
          setModelUsed("");
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoadedForecastContextKey(forecastContextKey);
          setForecastLoading(false);
        }
      }
    };

    loadForecast();
    return () => controller.abort();
  }, [
    selectedProduct,
    session,
    selectedContext?.frequency,
    forecastRefreshKey,
    forecastContextKey,
  ]);

  // ── COMPLAINTS ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!session) return;

    if (!reviewProductId) {
      setLoadedComplaintsProductId("");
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
        if (!cancelled) {
          setLoadedComplaintsProductId(reviewProductId);
          setComplaintsLoading(false);
        }
      }
    };

    loadComplaints();

    return () => {
      cancelled = true;
    };
  }, [reviewProductId, session]);

  // ── FORECAST DATA FRESHNESS ──────────────────────────────────────────────
  const actualDates = visibleForecastData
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
        insight={visibleInsight}
        products={salesProducts}
        selectedProduct={selectedProduct}
        onProductChange={(productId) => {
          setSelectedProduct(productId);
          const product = products.find((item) => item.id === productId);
          const preferred = defaultContext(product?.contexts ?? []);
          setSelectedContextKey(preferred ? getInsightContextKey(productId, preferred) ?? "" : "");
          setInsightError("");
        }}
        loading={!productsLoaded || insightDisplayLoading}
        reviewAvailable={selectableContexts.some(
          (context) => context.scope === "MAPPED_COMBINED",
        )}
      />

      <section className="space-y-3 rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-tertiary/10 text-tertiary">
            <Activity size={15} />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              Konteks analisis
            </h2>
            <p className="text-xs text-muted">
              Sumber data yang digunakan untuk Insight dan Forecast.
            </p>
          </div>
        </div>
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
        insight={visibleInsight}
        totalReviews={stats.totalReviews}
        avgRating={stats.avgRating}
        totalProducts={stats.totalProducts}
        loading={insightDisplayLoading}
        showInsightCta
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
              positive={Math.round(
                visibleInsight?.metrics?.positive_percentage ?? 0,
              )}
              neutral={Math.round(
                visibleInsight?.metrics?.neutral_percentage ?? 0,
              )}
              negative={Math.round(
                visibleInsight?.metrics?.negative_percentage ?? 0,
              )}
              loading={insightDisplayLoading}
              available={visibleInsight?.sentiment_available}
            />
            <SentimentTrendCard
              data={visibleInsight?.sentiment_trend}
              loading={insightDisplayLoading}
            />
          </div>
        </div>

        {selectedProduct && !forecastDisplayLoading && (
          <p className="text-xs text-muted">
            Transaksi terakhir: {lastActualDate ?? "Belum tersedia"} · Data tersedia sampai: {forecastDataThroughDate ?? "Belum ditentukan"}
          </p>
        )}
        <ForecastChart
          data={visibleForecastData}
          growth={visibleGrowth}
          confidence={visibleConfidence}
          confidenceContext={visibleConfidenceContext}
          validation={visibleValidation}
          fallbackUsed={visibleFallbackUsed}
          modelUsed={visibleModelUsed}
          forecastSummary={visibleForecastSummary}
          freq={freq}
          loading={forecastDisplayLoading}
          salesDatasetConnected={selectedProductData?.datasetType === "SALES"}
        />
      </div>

      {/* ROW B: Sales + Forecast Chart */}
      <SalesChart
        data={visibleForecastData}
        modelUsed={visibleModelUsed}
        loading={forecastDisplayLoading}
      />

      {/* ROW C: Complaints + Risk Overview */}
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        <ComplaintsCard
          data={visibleComplaints}
          loading={complaintsDisplayLoading}
        />
        <RiskOverview insight={visibleInsight} loading={insightDisplayLoading} />
      </div>
    </div>
  );
}
