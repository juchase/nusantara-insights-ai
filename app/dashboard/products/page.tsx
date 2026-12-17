"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Package,
  Search,
  Star,
} from "lucide-react";

import { safeFetch } from "@/lib/safe-fetch";
import {
  getInsightContextKey,
  insightContextLabel,
  resolveDashboardInsightContext,
} from "@/lib/dashboard-insight-context.mjs";

type Product = {
  id: string;
  name: string;
  category: string | null;
  createdAt: string;
  datasetType: "REVIEW" | "SALES" | "MAPPED_COMBINED" | "LEGACY_UNCLASSIFIED" | null;
  mapped?: boolean;
  contexts?: ProductInsightContext[];
  _count?: {
    reviews: number;
    sales: number;
    predictions: number;
  };
  insights?: {
    healthScore: number | null;
    healthScoreAvailable: boolean | null;
    sentimentAvailable: boolean | null;
    sentimentAvailabilityStatus: "available" | "unavailable" | "unknown";
    sentimentScore: number | null;
    scope: "SALES_ONLY" | "MAPPED_COMBINED" | "LEGACY_UNVERIFIED";
    riskLevel: string;
    dominantIssue: string;
    updatedAt: string;
  }[];
};

type ProductMappingSummary = {
  id: string;
  status: string;
  reviewProduct: { id: string };
  salesProduct: { id: string };
};

type ProductInsightContext = {
  frequency?: "D" | "W" | null;
  freq?: "D" | "W" | null;
  scope: "SALES_ONLY" | "MAPPED_COMBINED" | "REVIEW_ONLY" | "LEGACY_UNVERIFIED";
  productMappingId?: string | null;
  provenance?: { reviewDatasetId?: string | null } | null;
  generationId?: string;
  healthScore: number | null;
  healthScoreAvailable: boolean | null;
  sentimentAvailable: boolean | null;
  sentimentAvailabilityStatus: "available" | "unavailable" | "unknown";
  sentimentScore: number | null;
  riskLevel: string;
  dominantIssue: string;
  updatedAt: string;
};

const riskStyles: Record<string, { label: string; className: string }> = {
  low: { label: "Rendah", className: "bg-secondary/15 text-secondary" },
  medium: { label: "Sedang", className: "bg-primary/15 text-primary" },
  high: { label: "Tinggi", className: "bg-danger/15 text-danger" },
  unknown: { label: "Belum ada", className: "bg-card text-muted" },
  unavailable: { label: "Belum tersedia", className: "bg-card text-muted" },
};

function MetricTile({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string | number;
}) {
  return (
    <div className="glass-card border border-border rounded-xl px-4 py-3">
      <div className="flex items-center gap-3">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-tertiary/15 text-tertiary">
          {icon}
        </div>
        <div>
          <p className="text-xs text-muted">{label}</p>
          <p className="text-lg font-semibold text-foreground">{value}</p>
        </div>
      </div>
    </div>
  );
}

export default function ProductsPage() {
  const [products, setProducts] = useState<Product[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [selectedContextKeys, setSelectedContextKeys] = useState<Record<string, string>>({});
  const [validatedMappings, setValidatedMappings] = useState<ProductMappingSummary[]>([]);

  useEffect(() => {
    let active = true;
    const loadProducts = async () => {
      try {
        const [data, mappingsResponse] = await Promise.all([
          safeFetch<Product[]>("/api/products", []),
          fetch("/api/product-mappings", { cache: "no-store" }),
        ]);
        const mappingsPayload = mappingsResponse.ok ? await mappingsResponse.json() : null;
        if (!active) return;
        setProducts(data);
        setValidatedMappings(
          (Array.isArray(mappingsPayload?.data) ? mappingsPayload.data : [])
            .filter((mapping: ProductMappingSummary) => mapping.status === "VALIDATED"),
        );
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadProducts();
    return () => { active = false; };
  }, []);

  const businessProducts = useMemo(() => {
    const byId = new Map(products.map((product) => [product.id, product]));
    const mappedReviewIds = new Set(validatedMappings.map((mapping) => mapping.reviewProduct.id));
    const mappedSalesIds = new Set(validatedMappings.map((mapping) => mapping.salesProduct.id));
    const combined = validatedMappings.flatMap((mapping) => {
      const review = byId.get(mapping.reviewProduct.id);
      const sales = byId.get(mapping.salesProduct.id);
      if (!review || !sales) return [];
      return [{
        ...sales,
        datasetType: "MAPPED_COMBINED" as const,
        mapped: true,
        _count: {
          reviews: review._count?.reviews ?? 0,
          sales: sales._count?.sales ?? 0,
          predictions: sales._count?.predictions ?? 0,
        },
      }];
    });
    const unpaired = products.filter((product) =>
      !(product.datasetType === "REVIEW" && mappedReviewIds.has(product.id)) &&
      !(product.datasetType === "SALES" && mappedSalesIds.has(product.id)),
    );
    return [...combined, ...unpaired];
  }, [products, validatedMappings]);

  const contextResolutions = useMemo(() => new Map(businessProducts.map((product) => [
    product.id,
    resolveDashboardInsightContext(
      product.id,
      product.contexts ?? [],
      selectedContextKeys[product.id] ?? "",
    ),
  ])), [businessProducts, selectedContextKeys]);

  const selectedInsights = useMemo(() => businessProducts.flatMap((product) => {
    const resolution = contextResolutions.get(product.id);
    return resolution?.kind === "selected" ? [{ product, insight: resolution.context }] : [];
  }), [businessProducts, contextResolutions]);

  const filteredProducts = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return businessProducts;

    return businessProducts.filter((product) => {
      const resolution = contextResolutions.get(product.id);
      const selectedInsight = resolution?.kind === "selected" ? resolution.context : null;
      const riskLabel = riskStyles[selectedInsight?.riskLevel ?? "unknown"]?.label;
      const contextLabel = selectedInsight ? insightContextLabel(selectedInsight) : null;
      return [product.name, product.category, riskLabel, contextLabel]
        .filter(Boolean)
        .some((value) => value?.toLowerCase().includes(term));
    });
  }, [businessProducts, query, contextResolutions]);

  const totalReviews = businessProducts.reduce(
    (sum, product) => sum + (product._count?.reviews ?? 0),
    0,
  );
  const productsWithInsights = businessProducts.filter((product) =>
    (product.contexts ?? []).some((context) => Boolean(getInsightContextKey(product.id, context))),
  ).length;
  const highRiskProducts = selectedInsights.filter(({ insight }) => insight.riskLevel === "high").length;

  return (
    <div className="mx-auto max-w-[1200px] space-y-5 pb-8 pt-4 lg:space-y-6 lg:pt-6 bg-background text-foreground">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-primary">
            Inventory Analytics
          </p>
          <h1 className="mt-1 text-2xl font-bold text-foreground">Produk</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted">
            Ringkasan produk, volume ulasan, status prediksi, dan risiko bisnis
            terbaru.
          </p>
        </div>

        <label className="flex h-10 w-full items-center gap-2 rounded-lg border border-border bg-card/50 px-3 lg:w-80 focus-within:border-primary">
          <Search size={16} className="text-muted" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted"
            placeholder="Cari produk..."
          />
        </label>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile
          icon={<Package size={18} />}
          label="Total produk"
          value={products.length}
        />
        <MetricTile
          icon={<Star size={18} />}
          label="Total ulasan"
          value={totalReviews}
        />
        <MetricTile
          icon={<CheckCircle2 size={18} />}
          label="Sudah dianalisis"
          value={productsWithInsights}
        />
        <MetricTile
          icon={<AlertTriangle size={18} />}
          label="Risiko tinggi"
          value={highRiskProducts}
        />
      </div>

      <div className="overflow-hidden rounded-xl glass-card border border-border p-5">
        <div className="flex items-center justify-between border-b border-border px-1 pb-4 mb-2">
          <div>
            <p className="text-sm font-medium text-foreground">Daftar produk</p>
            <p className="mt-1 text-xs text-muted">
              {filteredProducts.length} produk ditampilkan
            </p>
          </div>
          <BarChart3 size={18} className="text-muted" />
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[1100px] text-left">
            <thead className="bg-card/50 text-xs font-bold uppercase tracking-wider text-muted">
              <tr>
                <th className="px-5 py-3">Produk</th>
                <th className="px-5 py-3">Kategori</th>
                <th className="px-5 py-3">Tipe dataset</th>
                <th className="px-5 py-3">Ulasan (REVIEW)</th>
                <th className="px-5 py-3">Sales (SALES)</th>
                <th className="px-5 py-3">Konteks Insight</th>
                <th className="px-5 py-3">Health</th>
                <th className="px-5 py-3">Sentiment snapshot</th>
                <th className="px-5 py-3">Risiko</th>
                <th className="px-5 py-3">Isu dominan</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border text-sm">
              {loading ? (
                <tr>
                  <td className="px-5 py-8 text-center text-muted" colSpan={10}>
                    Memuat produk...
                  </td>
                </tr>
              ) : filteredProducts.length === 0 ? (
                <tr>
                  <td className="px-5 py-8 text-center text-muted" colSpan={10}>
                    Tidak ada produk yang cocok.
                  </td>
                </tr>
              ) : (
                filteredProducts.map((product) => {
                  const resolution = contextResolutions.get(product.id) ?? { kind: "none" as const };
                  const contexts = (product.contexts ?? []).filter((context) =>
                    Boolean(getInsightContextKey(product.id, context)),
                  );
                  const insight = resolution.kind === "selected" ? resolution.context : null;
                  const risk =
                    riskStyles[insight?.riskLevel ?? "unknown"] ??
                    riskStyles.unknown;
                  const sentimentSnapshot = !insight
                    ? "Pilih konteks"
                    : insight.sentimentAvailable === true
                      ? `Tersedia · skor ${insight.sentimentScore ?? "—"}%`
                      : insight.sentimentAvailable === false
                        ? "Tidak tersedia"
                        : "Status belum diketahui";

                  return (
                    <tr
                      key={product.id}
                      className="hover:bg-card/30 transition-colors"
                    >
                      <td className="px-5 py-4">
                        <p className="font-medium text-foreground">
                          {product.name}
                        </p>
                        {product.mapped && <p className="mt-1 text-[10px] font-medium text-secondary">Produk terpeta · satu identitas bisnis</p>}
                        <p className="mt-1 text-xs text-muted">
                          {new Date(product.createdAt).toLocaleDateString(
                            "id-ID",
                            { day: "2-digit", month: "short", year: "numeric" },
                          )}
                        </p>
                      </td>
                      <td className="px-5 py-4 text-muted">
                        {product.category ?? "-"}
                      </td>
                      <td className="px-5 py-4 text-muted">
                        {product.datasetType === "MAPPED_COMBINED" ? "REVIEW + SALES" : product.datasetType ?? "Tidak tersedia"}
                      </td>
                      <td className="px-5 py-4 text-foreground">
                        {product._count?.reviews ?? 0}
                      </td>
                      <td className="px-5 py-4 text-foreground">
                        {product._count?.sales ?? 0}
                      </td>
                      <td className="px-5 py-4">
                        {contexts.length === 0 ? (
                          <p className="text-xs text-muted">Belum ada konteks Insight aktif.</p>
                        ) : contexts.length === 1 && resolution.kind !== "invalid" ? (
                          <p className="text-xs text-muted">{insightContextLabel(contexts[0])}</p>
                        ) : (
                          <div className="space-y-1">
                            <label className="sr-only" htmlFor={`insight-context-${product.id}`}>
                              Pilih konteks Insight untuk {product.name}
                            </label>
                            <select
                              id={`insight-context-${product.id}`}
                              aria-label={`Pilih konteks Insight untuk ${product.name}`}
                              value={insight ? getInsightContextKey(product.id, insight) ?? "" : ""}
                              onChange={(event) => setSelectedContextKeys((current) => ({
                                ...current,
                                [product.id]: event.target.value,
                              }))}
                              className="max-w-64 rounded-md border border-border bg-card px-2 py-1 text-xs"
                            >
                              <option value="">Pilih konteks</option>
                              {contexts.map((context) => {
                                const key = getInsightContextKey(product.id, context)!;
                                return <option key={key} value={key}>{insightContextLabel(context)}</option>;
                              })}
                            </select>
                            {resolution.kind === "invalid" && (
                              <p role="alert" className="text-xs text-danger">
                                Konteks sebelumnya sudah tidak aktif. Pilih konteks aktif secara eksplisit.
                              </p>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-5 py-4">
                        <span className="font-medium text-foreground">
                          {insight?.healthScoreAvailable ? insight.healthScore : "Belum tersedia"}
                        </span>
                      </td>
                      <td className="px-5 py-4 text-xs text-muted" data-sentiment-availability={insight?.sentimentAvailabilityStatus ?? "unselected"}>
                        {sentimentSnapshot}
                      </td>
                      <td className="px-5 py-4">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${risk.className}`}
                        >
                          {risk.label}
                        </span>
                      </td>
                      <td className="max-w-[220px] px-5 py-4 text-muted">
                        <span className="line-clamp-1">
                          {insight?.dominantIssue ?? "-"}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
