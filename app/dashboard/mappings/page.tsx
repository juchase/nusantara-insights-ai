"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Link2, Loader2, RefreshCw, X } from "lucide-react";

type ProductOption = {
  id: string;
  name: string;
  category: string | null;
  externalProductKey: string | null;
  datasetId: string;
  dataset: { id: string; type: "REVIEW" | "SALES"; status: "PROCESSED" | "PARTIAL"; rowsAccepted: number; displayName: string | null };
};

type Mapping = {
  id: string;
  status: "PENDING" | "VALIDATED" | "REJECTED" | "REVOKED";
  reviewProduct: { id: string; name: string; externalProductKey: string | null };
  salesProduct: { id: string; name: string; externalProductKey: string | null };
  reviewDataset: { id: string; displayName: string | null; source: string };
  salesDataset: { id: string; displayName: string | null; source: string };
};

type MappingPayload = {
  data: Mapping[];
  eligibleProducts: { review: ProductOption[]; sales: ProductOption[] };
};

function productLabel(product: ProductOption) {
  const dataset = product.dataset.displayName || product.dataset.id;
  const key = product.externalProductKey ? ` · key ${product.externalProductKey}` : "";
  const status = product.dataset.status === "PARTIAL" ? " · parsial" : "";
  return `${product.name}${product.category ? ` (${product.category})` : ""}${key} — ${dataset}${status}`;
}


function productsMatch(review: ProductOption, sales: ProductOption): boolean {
  const reviewKey = review.externalProductKey?.trim() ?? "";
  const salesKey = sales.externalProductKey?.trim() ?? "";
  if (reviewKey && salesKey) return reviewKey === salesKey;
  const normalize = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase("id-ID").replace(/\s+/g, " ");
  return Boolean(review.name && sales.name && normalize(review.name) === normalize(sales.name));
}

export default function ProductMappingsPage() {
  const [payload, setPayload] = useState<MappingPayload | null>(null);
  const [reviewProductId, setReviewProductId] = useState("");
  const [salesProductId, setSalesProductId] = useState("");
  const [reason, setReason] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const loadMappings = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/product-mappings", { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || "Gagal memuat pemetaan produk");
      setPayload(result as MappingPayload);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Gagal memuat pemetaan produk");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadMappings(); }, [loadMappings]);

  const submitMapping = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const review = payload?.eligibleProducts.review.find((product) => product.id === reviewProductId);
    const sales = payload?.eligibleProducts.sales.find((product) => product.id === salesProductId);
    if (!review || !sales) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/product-mappings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reviewDatasetId: review.datasetId,
          salesDatasetId: sales.datasetId,
          reviewProductId: review.id,
          salesProductId: sales.id,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || "Pemetaan tidak dapat dibuat");
      setReviewProductId("");
      setSalesProductId("");
      setReason("");
      setNotice("Pemetaan dibuat dengan status PENDING. Periksa pasangan produk sebelum memvalidasi.");
      await loadMappings();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Pemetaan tidak dapat dibuat");
    } finally {
      setSaving(false);
    }
  };

  const transition = async (mappingId: string, status: "VALIDATED" | "REVOKED") => {
    if (!reason.trim()) {
      setError("Isi alasan validasi atau pencabutan terlebih dahulu.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/product-mappings/${encodeURIComponent(mappingId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, reason: reason.trim() }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || "Status pemetaan tidak dapat diperbarui");
      setReason("");
      if (status === "VALIDATED") {
        const stageStatus = result?.downstream?.insightStageStatus;
        setNotice(
          stageStatus === "PENDING" || stageStatus === "PROCESSING"
            ? "Pemetaan berhasil divalidasi. Insight gabungan otomatis masuk antrean pemrosesan."
            : stageStatus === "COMPLETED"
              ? "Pemetaan berhasil divalidasi dan Insight gabungan sudah selesai dibuat."
              : stageStatus === "FAILED"
                ? "Pemetaan berhasil divalidasi, tetapi pemrosesan Insight gagal. Periksa status pemrosesan untuk mencoba ulang."
                : "Pemetaan berhasil divalidasi, tetapi antrean Insight belum tersedia untuk dataset SALES ini."
        );
      } else {
        setNotice("Pemetaan berhasil dicabut.");
      }
      await loadMappings();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Status pemetaan tidak dapat diperbarui");
    } finally {
      setSaving(false);
    }
  };

  const reviewProducts = payload?.eligibleProducts.review ?? [];
  const salesProducts = payload?.eligibleProducts.sales ?? [];
  const mappings = payload?.data ?? [];
  const selectedReview = reviewProducts.find((product) => product.id === reviewProductId);
  const selectedSales = salesProducts.find((product) => product.id === salesProductId);
  const selectedPairMatches = Boolean(selectedReview && selectedSales && productsMatch(selectedReview, selectedSales));

  return (
    <div className="mx-auto max-w-[1100px] space-y-6 pb-8 pt-4 lg:pt-6">
      <header>
        <p className="text-xs font-bold uppercase tracking-wider text-primary">Dataset REVIEW dan SALES</p>
        <h1 className="mt-1 text-2xl font-bold text-foreground">Pemetaan produk</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted">
          Pasangkan produk secara eksplisit. Nama hanya membantu mengenali produk; sistem tidak mencocokkan produk secara otomatis.
        </p>
      </header>

      {error && <div role="alert" className="rounded-xl border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{error}</div>}
      {notice && <div role="status" className="rounded-xl border border-secondary/40 bg-secondary/10 p-3 text-sm text-foreground">{notice}</div>}

      <section className="glass-card space-y-4 rounded-xl border border-border p-5">
        <h2 className="flex items-center gap-2 text-base font-semibold"><Link2 size={18} /> Buat pemetaan</h2>
        {loading ? <p className="flex items-center gap-2 text-sm text-muted"><Loader2 className="animate-spin" size={16} /> Memuat Dataset…</p> :
          reviewProducts.length === 0 || salesProducts.length === 0 ? (
            <p className="text-sm text-muted">Pemetaan tersedia setelah Anda memiliki Dataset PROCESSED atau PARTIAL yang memiliki baris diterima, dengan Product REVIEW dan Product SALES.</p>
          ) : (
            <form onSubmit={submitMapping} className="grid gap-4 md:grid-cols-2">
              <label className="text-sm font-medium">Product REVIEW
                <select required value={reviewProductId} onChange={(event) => setReviewProductId(event.target.value)} className="mt-2 block h-11 w-full rounded-lg border border-border bg-card px-3 text-sm">
                  <option value="">Pilih produk ulasan</option>
                  {reviewProducts.map((product) => <option key={product.id} value={product.id}>{productLabel(product)}</option>)}
                </select>
              </label>
              <label className="text-sm font-medium">Product SALES
                <select required value={salesProductId} onChange={(event) => setSalesProductId(event.target.value)} className="mt-2 block h-11 w-full rounded-lg border border-border bg-card px-3 text-sm">
                  <option value="">Pilih produk penjualan</option>
                  {salesProducts.map((product) => <option key={product.id} value={product.id}>{productLabel(product)}</option>)}
                </select>
              </label>
              {selectedReview && selectedSales && (
                <div className={`md:col-span-2 rounded-lg border p-3 text-xs ${selectedPairMatches ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-300" : "border-danger/40 bg-danger/5 text-danger"}`}>
                  {selectedPairMatches
                    ? "Identitas produk cocok. Mapping dapat dibuat dan tetap memerlukan validasi sebelum digunakan."
                    : "Produk tidak cocok. Mapping ditolak: kunci eksternal harus sama; jika salah satu kunci tidak tersedia, nama produk harus sama."}
                </div>
              )}
              <div className="md:col-span-2 flex flex-wrap items-center gap-3">
                <button disabled={saving || !reviewProductId || !salesProductId || !selectedPairMatches} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                  {saving ? "Menyimpan…" : "Buat mapping PENDING"}
                </button>
                <span className="text-xs text-muted">Pembuatan mapping tidak otomatis memvalidasi pasangan. Server memeriksa ulang identitas dan kepemilikan produk.</span>
              </div>
            </form>
          )}
      </section>

      <section className="glass-card space-y-4 rounded-xl border border-border p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold">Mapping Anda</h2>
          <button onClick={() => void loadMappings()} disabled={loading || saving} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50"><RefreshCw size={15} /> Muat ulang</button>
        </div>
        {loading ? <p className="text-sm text-muted">Memuat pemetaan…</p> : mappings.length === 0 ? (
          <p className="text-sm text-muted">Belum ada ProductMapping.</p>
        ) : (
          <div className="space-y-3">
            <label className="block max-w-2xl text-sm font-medium">Alasan untuk tindakan berikutnya
              <input maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} className="mt-2 h-10 w-full rounded-lg border border-border bg-card px-3 text-sm" placeholder="Contoh: pasangan diverifikasi berdasarkan kunci produk eksternal" />
            </label>
            {mappings.map((mapping) => (
              <article key={mapping.id} className="flex flex-col gap-3 rounded-lg border border-border bg-card/40 p-4 md:flex-row md:items-center md:justify-between">
                <div className="min-w-0 text-sm">
                  <p className="font-semibold">{mapping.reviewProduct.name} <span className="text-muted">↔</span> {mapping.salesProduct.name}</p>
                  <p className="mt-1 truncate text-xs text-muted">REVIEW: {mapping.reviewDataset.displayName || mapping.reviewDataset.source} · SALES: {mapping.salesDataset.displayName || mapping.salesDataset.source}</p>
                  <p className="mt-1 text-xs font-semibold">Status: {mapping.status}</p>
                </div>
                <div className="flex shrink-0 gap-2">
                  {mapping.status === "PENDING" && <button onClick={() => void transition(mapping.id, "VALIDATED")} disabled={saving} className="inline-flex items-center gap-1 rounded-lg bg-secondary px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"><Check size={14} /> Validasi</button>}
                  {mapping.status === "VALIDATED" && <button onClick={() => void transition(mapping.id, "REVOKED")} disabled={saving} className="inline-flex items-center gap-1 rounded-lg border border-danger/50 px-3 py-2 text-xs font-semibold text-danger disabled:opacity-50"><X size={14} /> Cabut</button>}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
