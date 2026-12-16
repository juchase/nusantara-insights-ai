"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import InsightCard from "@/components/dashboard/InsightCard";
import InsightPanel from "@/components/dashboard/InsightPanel";
import RiskOverview from "@/components/dashboard/RiskOverview";
import SentimentTrendCard from "@/components/dashboard/SentimentTrendCard";
import { safeFetch } from "@/lib/safe-fetch";
import { InsightResponse } from "@/types/insight";
import { RefreshCw } from "lucide-react";
import { normalizeInsightGenerationRequest } from "@/lib/insight-generation-request.mjs";
import {
  buildInsightDiscoveryUrl,
  buildInsightReadUrl,
  getInsightContextKey,
  insightContextLabel,
  insightResponseMatchesContext,
  resolveDashboardInsightContext,
} from "@/lib/dashboard-insight-context.mjs";

type ProductContext = {
  frequency?: "D" | "W" | null;
  freq?: "D" | "W" | null;
  scope: string;
  productMappingId?: string | null;
  provenance?: { reviewDatasetId?: string | null } | null;
};
type Product = { id: string; name: string; datasetType?: string | null; contexts?: ProductContext[] };
const EMPTY_PRODUCT_CONTEXTS: ProductContext[] = [];
type ValidatedMapping = {
  id: string;
  status: "VALIDATED";
  reviewProduct: { id: string; name: string; externalProductKey: string | null };
  salesProduct: { id: string; name: string; externalProductKey: string | null };
  reviewDataset: { id: string; displayName: string | null; source: string };
  salesDataset: { id: string; displayName: string | null; source: string };
};
type DashboardAnalyticsResponse = {
  totalReviews?: number;
  totalProducts?: number;
  avgRating?: number;
  sentimentStats?: { positive: number; neutral: number; negative: number };
};

export default function InsightPage() {
  const [products, setProducts] = useState<Product[]>([]);
  const [productsLoaded, setProductsLoaded] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState("");
  const [insight, setInsight] = useState<InsightResponse | null>(null);
  const [selectedContextKey, setSelectedContextKey] = useState("");
  const [selectedFrequency, setSelectedFrequency] = useState<"D" | "W">("D");
  const [generationScope, setGenerationScope] = useState<"SALES_ONLY" | "MAPPED_COMBINED">("SALES_ONLY");
  const [readerError, setReaderError] = useState("");
  const [readerRequestVersion, setReaderRequestVersion] = useState(0);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [mappingLoading, setMappingLoading] = useState(true);
  const [mappingError, setMappingError] = useState("");
  const [generationError, setGenerationError] = useState("");
  const [validatedMappings, setValidatedMappings] = useState<ValidatedMapping[]>([]);
  const [selectedMappingId, setSelectedMappingId] = useState("");
  const [stats, setStats] = useState({
    totalReviews: 0,
    avgRating: 0,
    totalProducts: 0,
    sentimentStats: { positive: 0, neutral: 0, negative: 0 },
  });

  const selectedProductData = products.find((product) => product.id === selectedProduct);
  const productContexts = selectedProductData?.contexts ?? EMPTY_PRODUCT_CONTEXTS;
  const contextResolution = useMemo(() => resolveDashboardInsightContext(
    selectedProduct,
    productContexts,
    selectedContextKey,
  ), [selectedProduct, productContexts, selectedContextKey]);
  const selectedReaderContext = contextResolution.kind === "selected" ? contextResolution.context : null;
  const selectableContexts = productContexts.filter((context) =>
    Boolean(getInsightContextKey(selectedProduct, context)),
  );
  const selectedReaderKey = selectedReaderContext
    ? getInsightContextKey(selectedProduct, selectedReaderContext) ?? ""
    : "";
  const visibleInsight = insight && selectedReaderContext &&
    insightResponseMatchesContext(insight, selectedReaderContext)
    ? insight
    : null;

  // ── Baca Insight hanya dengan konteks eksplisit ──
  const fetchInsightFromDB = useCallback(async (
    productId: string,
    readerContext: { frequency: "D" | "W"; scope: "SALES_ONLY" | "MAPPED_COMBINED"; productMappingId: string | null } | null,
    signal?: AbortSignal,
  ) => {
    if (!productId) return;
    setLoading(true);
    setInsight(null);
    setReaderError("");
    try {
      const response = await fetch(readerContext
        ? buildInsightReadUrl(productId, readerContext)
        : buildInsightDiscoveryUrl(productId), {
        cache: "no-store",
        signal,
      });
      const payload = await response.json().catch(() => null);
      if (response.status === 409 && payload?.code === "CONTEXT_REQUIRED") {
        setProducts((current) => current.map((product) => product.id === productId
          ? { ...product, contexts: payload.contexts ?? [] }
          : product));
        setSelectedContextKey("");
        setReaderError("Pilih salah satu konteks Insight yang tersedia.");
        return;
      }
      if (!response.ok) {
        setReaderError(payload?.code === "INVALID_CONTEXT"
          ? "Konteks atau ProductMapping sudah tidak valid/dicabut. Muat ulang mapping dan pilih konteks yang aktif."
          : payload?.error || payload?.message || "Insight tidak dapat dimuat untuk konteks ini.");
        return;
      }
      if (!payload) {
        setReaderError("Belum ada Insight aktif untuk konteks ini.");
        return;
      }
      if (!readerContext) {
        const discoveredContext = {
          frequency: payload.freq,
          scope: payload.scope,
          productMappingId: payload.productMappingId ?? null,
          provenance: payload.provenance ?? null,
        };
        const key = getInsightContextKey(productId, discoveredContext);
        if (!key) {
          setReaderError("API mengembalikan konteks Insight yang tidak valid.");
          return;
        }
        setProducts((current) => current.map((product) => {
          if (product.id !== productId) return product;
          const contexts = product.contexts ?? [];
          return contexts.some((context) => getInsightContextKey(productId, context) === key)
            ? product
            : { ...product, contexts: [...contexts, discoveredContext] };
        }));
        setSelectedContextKey(key);
        return;
      }
      if (!insightResponseMatchesContext(payload, readerContext)) {
        setReaderError("Respons Insight tidak sesuai dengan konteks yang dipilih. Hasil tidak ditampilkan.");
        return;
      }
      setInsight(payload as InsightResponse);
    } catch (error) {
      if (!signal?.aborted) setReaderError(error instanceof Error ? error.message : "Insight tidak dapat dimuat.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  // ── Generate ulang Insight dari hasil Forecasting V2 yang sudah tersimpan ──
  const regenerateInsight = useCallback(
    async (productId: string) => {
      if (!productId) return;
      if (mappingLoading || mappingError) {
        setGenerationError(mappingError || "Daftar ProductMapping masih dimuat.");
        return;
      }
      const choices = validatedMappings.filter((mapping) => mapping.salesProduct.id === productId);
      const scope = generationScope;
      let productMappingId: string | undefined;
      if (scope === "MAPPED_COMBINED") {
        const selected = choices.find((mapping) => mapping.id === selectedMappingId) ??
          (choices.length === 1 ? choices[0] : undefined);
        if (!selected) {
          setGenerationError(choices.length > 1
            ? "Pilih ProductMapping yang akan digunakan untuk Insight."
            : "Tidak ada ProductMapping tervalidasi untuk MAPPED_COMBINED.");
          return;
        }
        productMappingId = selected.id;
      }

      let generationRequest: ReturnType<typeof normalizeInsightGenerationRequest>;
      try {
        generationRequest = normalizeInsightGenerationRequest({
          frequency: selectedFrequency,
          scope,
          ...(productMappingId ? { productMappingId } : {}),
        });
      } catch {
        setGenerationError("Konteks Insight yang dipilih tidak valid.");
        return;
      }

      setGenerating(true);
      setGenerationError("");
      try {
        const response = await fetch(`/api/insights/${encodeURIComponent(productId)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(generationRequest),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          if (["AMBIGUOUS_MAPPING", "MAPPING_NOT_FOUND", "MAPPING_NOT_VALID"].includes(payload?.category)) {
            setMappingError("Daftar ProductMapping berubah atau sudah kedaluwarsa. Muat ulang sebelum membuat Insight.");
          }
          const messages: Record<string, string> = {
            AMBIGUOUS_MAPPING: "Ada beberapa ProductMapping yang cocok. Muat ulang daftar lalu pilih salah satu.",
            MAPPING_NOT_FOUND: "ProductMapping tidak ditemukan untuk produk ini.",
            MAPPING_NOT_VALID: "ProductMapping berubah atau dicabut setelah daftar dimuat. Muat ulang daftar mapping.",
            AI_SERVICE_UNAVAILABLE: "AI service tidak tersedia. Coba lagi setelah layanan pulih.",
          };
          throw new Error(messages[payload?.category] || payload?.error || "Gagal membuat Insight");
        }
        const readerContext = {
          frequency: selectedFrequency,
          scope,
          productMappingId: productMappingId ?? null,
        };
        const contextKey = getInsightContextKey(productId, readerContext);
        setProducts((current) => current.map((product) => {
          if (product.id !== productId) return product;
          const contexts = product.contexts ?? [];
          const exists = contexts.some((context) => getInsightContextKey(productId, context) === contextKey);
          return exists ? product : { ...product, contexts: [...contexts, readerContext] };
        }));
        setSelectedContextKey(contextKey ?? "");
        setReaderError("");
        setReaderRequestVersion((version) => version + 1);
      } catch (error) {
        setGenerationError(error instanceof Error ? error.message : "Gagal membuat Insight.");
      } finally {
        setGenerating(false);
      }
    },
    [generationScope, mappingError, mappingLoading, selectedFrequency, selectedMappingId, validatedMappings],
  );

  const loadValidatedMappings = useCallback(async () => {
    setMappingLoading(true);
    setMappingError("");
    try {
      const response = await fetch("/api/product-mappings", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(payload?.data)) {
        throw new Error(payload?.error || "Daftar ProductMapping tidak dapat dimuat.");
      }
      setValidatedMappings(payload.data.filter((mapping: { status?: string }) => mapping.status === "VALIDATED"));
    } catch (error) {
      setMappingError(error instanceof Error ? error.message : "Daftar ProductMapping tidak dapat dimuat.");
    } finally {
      setMappingLoading(false);
    }
  }, []);

  // ── Initial load data ──
  useEffect(() => {
    const loadInitialData = async () => {
      try {
        const productResponse = await fetch("/api/products", { cache: "no-store" });
        const productData = productResponse.ok ? await productResponse.json() as Product[] : [];
        const salesProducts = productData.filter((product) => product.datasetType === "SALES");
        setProducts(salesProducts);
        const initialProduct = salesProducts[0]?.id ?? "";
        setSelectedProduct(initialProduct);
        await loadValidatedMappings();
        const analytics = salesProducts.length > 0
          ? await safeFetch<DashboardAnalyticsResponse>(
              `/api/dashboard-analytics?productId=${encodeURIComponent(salesProducts[0].id)}`,
              {
                totalReviews: 0,
                totalProducts: salesProducts.length,
                avgRating: 0,
                sentimentStats: { positive: 0, neutral: 0, negative: 0 },
              },
            )
          : {
              totalReviews: 0,
              totalProducts: 0,
              avgRating: 0,
              sentimentStats: { positive: 0, neutral: 0, negative: 0 },
            };

        setStats({
          totalReviews: analytics.totalReviews || 0,
          totalProducts: analytics.totalProducts || 0,
          avgRating: Math.round((analytics.avgRating || 0) * 10) / 10,
          sentimentStats: analytics.sentimentStats || {
            positive: 0,
            neutral: 0,
            negative: 0,
          },
        });
      } catch (error) {
        setProducts([]);
        setSelectedProduct("");
        setReaderError(error instanceof Error ? error.message : "Data produk tidak dapat dimuat.");
      } finally {
        setProductsLoaded(true);
      }
    };
    loadInitialData();
  }, [loadValidatedMappings]);

  const selectedMappings = validatedMappings.filter((mapping) => mapping.salesProduct.id === selectedProduct);

  useEffect(() => {
    setSelectedMappingId((current) => selectedMappings.some((mapping) => mapping.id === current)
      ? current
      : selectedMappings.length === 1 ? selectedMappings[0].id : "");
    setGenerationScope(selectedMappings.length > 0 ? "MAPPED_COMBINED" : "SALES_ONLY");
  }, [selectedProduct, validatedMappings]);

  useEffect(() => {
    if (!selectedReaderContext) return;
    setSelectedFrequency(selectedReaderContext.frequency);
    setGenerationScope(selectedReaderContext.scope);
    setSelectedMappingId(selectedReaderContext.productMappingId ?? "");
  }, [selectedReaderContext, selectedReaderKey]);

  // ── Load only the selected context (or require a choice) ──
  useEffect(() => {
    if (!selectedProduct || !productsLoaded) {
      setInsight(null);
      setLoading(false);
      return;
    }
    if (contextResolution.kind === "invalid") {
      setInsight(null);
      setLoading(false);
      setReaderError("Konteks yang dipilih tidak tersedia lagi. Pilih konteks aktif atau cari ulang konteks.");
      return;
    }
    if (contextResolution.kind !== "selected" || !selectedReaderContext) {
      setInsight(null);
      const controller = new AbortController();
      if (contextResolution.kind === "required") setReaderError("Pilih konteks Insight yang ingin dibuka.");
      void fetchInsightFromDB(selectedProduct, null, controller.signal);
      return () => controller.abort();
    }
    const controller = new AbortController();
    void fetchInsightFromDB(selectedProduct, selectedReaderContext, controller.signal);
    return () => controller.abort();
  }, [
    selectedProduct,
    productsLoaded,
    selectedContextKey,
    selectedReaderKey,
    contextResolution.kind,
    selectedReaderContext,
    readerRequestVersion,
    fetchInsightFromDB,
  ]);

  return (
    <div className="mx-auto max-w-[1200px] space-y-5 pb-8 pt-4 lg:space-y-6 lg:pt-6 bg-background text-foreground">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-wider text-primary mb-1">
            AI Decision Support
          </p>
          <h1 className="text-2xl font-bold text-foreground">AI Insight</h1>
          <p className="text-sm text-muted mt-2 max-w-lg">
            Analisis kesehatan produk, risiko, isu dominan, dan rekomendasi
            bisnis berbasis rule engine dan LLM.
          </p>
        </div>

        {/* Tombol Generate Ulang */}
        <button
          onClick={() => regenerateInsight(selectedProduct)}
          disabled={generating || loading || mappingLoading || Boolean(mappingError) || !selectedProduct || (generationScope === "MAPPED_COMBINED" && (!selectedMappings.length || (selectedMappings.length > 1 && !selectedMappingId)))}
          className={`inline-flex items-center gap-2 h-9 px-4 rounded-lg text-sm font-medium transition-colors ${
            generating || loading || mappingLoading || Boolean(mappingError) || !selectedProduct || (generationScope === "MAPPED_COMBINED" && (!selectedMappings.length || (selectedMappings.length > 1 && !selectedMappingId)))
              ? "bg-card text-muted cursor-not-allowed"
              : "bg-primary/10 border border-primary/20 text-primary hover:bg-primary/20"
          }`}
        >
          <RefreshCw size={14} className={generating ? "animate-spin" : ""} />
          {generating ? "Memproses..." : "Generate Ulang"}
        </button>
      </div>

      {generationError && <div role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">{generationError}</div>}

      <section className="glass-card space-y-3 rounded-xl border border-border p-4">
        <h2 className="text-sm font-semibold">Konteks Insight tersimpan</h2>
        {!productsLoaded ? (
          <p className="text-sm text-muted">Memuat konteks Insight…</p>
        ) : selectableContexts.length === 0 ? (
          <p className="text-sm text-muted">Belum ada konteks Insight aktif untuk Product ini.</p>
        ) : selectableContexts.length === 1 && contextResolution.kind !== "invalid" ? (
          <p className="text-sm text-muted">{insightContextLabel(selectableContexts[0])}</p>
        ) : (
          <label className="block max-w-2xl text-sm">
            Beberapa konteks aktif tersedia. Pilih frequency, scope, dan mapping yang akan dibaca.
            <select
              aria-label="Pilih konteks Insight tersimpan"
              value={selectedReaderContext ? selectedReaderKey : ""}
              onChange={(event) => {
                const choice = selectableContexts.find((context) =>
                  getInsightContextKey(selectedProduct, context) === event.target.value,
                );
                if (!choice) return;
                setSelectedContextKey(event.target.value);
                setSelectedFrequency(choice.frequency ?? choice.freq ?? "D");
                setGenerationScope(choice.scope as "SALES_ONLY" | "MAPPED_COMBINED");
                setSelectedMappingId(choice.productMappingId ?? "");
                setReaderError("");
              }}
              className="mt-2 block h-11 w-full rounded-lg border border-border bg-card px-3 text-sm"
            >
              <option value="">Pilih konteks</option>
              {selectableContexts.map((choice) => {
                const key = getInsightContextKey(selectedProduct, choice)!;
                return <option key={key} value={key}>{insightContextLabel(choice)}</option>;
              })}
            </select>
          </label>
        )}
        {contextResolution.kind === "invalid" && selectableContexts.length === 0 && (
          <button type="button" onClick={() => setSelectedContextKey("")} className="text-xs text-primary underline">
            Cari ulang konteks aktif
          </button>
        )}
        {readerError && <p role="alert" className="text-sm text-danger">{readerError}</p>}

        <h2 className="border-t border-border pt-3 text-sm font-semibold">Konteks untuk generate</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm">
            Frequency
            <select
              aria-label="Frequency Insight"
              value={selectedFrequency}
              onChange={(event) => setSelectedFrequency(event.target.value as "D" | "W")}
              className="mt-2 block h-11 w-full rounded-lg border border-border bg-card px-3 text-sm"
            >
              <option value="D">Harian</option>
              <option value="W">Mingguan</option>
            </select>
          </label>
          <label className="block text-sm">
            Scope
            <select
              aria-label="Scope Insight"
              value={generationScope}
              onChange={(event) => {
                const scope = event.target.value as "SALES_ONLY" | "MAPPED_COMBINED";
                setGenerationScope(scope);
                if (scope === "SALES_ONLY") setSelectedMappingId("");
                else if (selectedMappings.length === 1) setSelectedMappingId(selectedMappings[0].id);
              }}
              className="mt-2 block h-11 w-full rounded-lg border border-border bg-card px-3 text-sm"
            >
              <option value="SALES_ONLY">Penjualan saja (SALES_ONLY)</option>
              <option value="MAPPED_COMBINED" disabled={selectedMappings.length === 0}>Penjualan + ulasan (MAPPED_COMBINED)</option>
            </select>
          </label>
        </div>

        {mappingLoading ? (
          <p className="text-sm text-muted">Memuat ProductMapping tervalidasi…</p>
        ) : mappingError ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="alert" className="text-sm text-danger">{mappingError}</p>
            <button onClick={() => void loadValidatedMappings()} className="rounded-lg border border-border px-3 py-2 text-xs font-medium">Muat ulang mapping</button>
          </div>
        ) : generationScope === "MAPPED_COMBINED" && selectedMappings.length > 1 ? (
          <label className="block max-w-2xl text-sm">
            Beberapa ProductMapping tervalidasi tersedia. Pilih Review Product dan Dataset yang akan dipakai.
            <select
              value={selectedMappingId}
              onChange={(event) => { setSelectedMappingId(event.target.value); setGenerationError(""); }}
              className="mt-2 block h-11 w-full rounded-lg border border-border bg-card px-3 text-sm"
            >
              <option value="">Pilih konteks ulasan</option>
              {selectedMappings.map((mapping) => (
                <option key={mapping.id} value={mapping.id}>
                  {mapping.reviewProduct.name} — {mapping.reviewDataset.displayName || mapping.reviewDataset.source}
                </option>
              ))}
            </select>
          </label>
        ) : generationScope === "MAPPED_COMBINED" && selectedMappings.length === 1 ? (
          <p className="text-sm text-muted">
            Review Product <strong className="text-foreground">{selectedMappings[0].reviewProduct.name}</strong>
            {" · Dataset "}{selectedMappings[0].reviewDataset.displayName || selectedMappings[0].reviewDataset.source}
            {" · mapping tervalidasi dipilih otomatis"}
          </p>
        ) : generationScope === "MAPPED_COMBINED" ? (
          <p role="alert" className="text-sm text-danger">MAPPED_COMBINED tidak tersedia karena tidak ada mapping tervalidasi.</p>
        ) : (
          <p className="text-sm text-muted">Tidak ada ProductMapping tervalidasi untuk produk ini. Insight akan memakai scope SALES_ONLY.</p>
        )}
      </section>

      <InsightCard
        insight={visibleInsight}
        products={products}
        selectedProduct={selectedProduct}
        onProductChange={(productId) => {
          setSelectedProduct(productId);
          setSelectedContextKey("");
          setReaderError("");
          setGenerationError("");
        }}
        loading={loading}
      />

      <InsightPanel
        insight={visibleInsight}
        totalReviews={stats.totalReviews}
        avgRating={stats.avgRating}
        totalProducts={stats.totalProducts}
        loading={loading}
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <section className="glass-card border border-border p-5" aria-live="polite">
            <p className="text-sm font-bold text-foreground mb-1">Snapshot Sentiment Insight</p>
            {loading ? (
              <p className="text-xs text-muted">Memuat snapshot untuk konteks terpilih…</p>
            ) : !visibleInsight ? (
              <p className="text-xs text-muted">Pilih atau muat konteks Insight untuk melihat snapshot.</p>
            ) : visibleInsight.sentiment_available === true ? (
              <p className="text-xs text-muted">
                Sentiment tersedia saat Insight dibuat · skor positif {visibleInsight.sentiment_score ?? "—"}%
              </p>
            ) : visibleInsight.sentiment_available === false ? (
              <p className="text-xs text-muted">Sentiment tidak tersedia saat Insight dibuat.</p>
            ) : (
              <p className="text-xs text-muted">Status sentiment belum diketahui untuk Insight legacy.</p>
            )}
          </section>
          <SentimentTrendCard
            data={visibleInsight?.sentiment_trend}
            loading={loading}
          />
        </div>
        <RiskOverview insight={visibleInsight} loading={loading} />
      </div>
    </div>
  );
}
