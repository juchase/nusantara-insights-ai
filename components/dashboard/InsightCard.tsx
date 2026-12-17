"use client";

import type { ReactNode } from "react";
import { InsightResponse } from "@/types/insight";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Database,
  MessageSquareText,
  Sparkles,
  Upload,
  HeartPulse,
  Package,
} from "lucide-react";
import Link from "next/link";
import InsightCardSkeleton from "@/components/dashboard/skeleton/InsightCardSkeleton";

interface Props {
  insight: InsightResponse | null;
  products: { id: string; name: string }[];
  selectedProduct: string;
  onProductChange: (value: string) => void;
  loading: boolean;
  reviewAvailable?: boolean;
}

function AvailabilityItem({
  available,
  label,
  detail,
  icon,
}: {
  available: boolean;
  label: string;
  detail: string;
  icon: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-3 rounded-xl border border-border/80 bg-background/35 p-3.5 transition-colors hover:border-border">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-card text-muted">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs font-semibold text-foreground">{label}</p>
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              available
                ? "bg-secondary/10 text-secondary"
                : "bg-primary/10 text-primary"
            }`}
          >
            {available ? <CheckCircle2 size={11} /> : <AlertCircle size={11} />}
            {available ? "Terhubung" : "Belum tersedia"}
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{detail}</p>
      </div>
    </div>
  );
}

function MetricCard({
  label,
  value,
  helper,
  icon,
  accent = "text-foreground",
}: {
  label: string;
  value: string;
  helper: string;
  icon: ReactNode;
  accent?: string;
}) {
  return (
    <div className="min-w-0 rounded-xl border border-border/80 bg-background/35 p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted">{label}</span>
        <span className="text-muted">{icon}</span>
      </div>
      <p
        className={`mt-3 truncate text-lg font-semibold tracking-tight ${accent}`}
      >
        {value}
      </p>
      <p className="mt-1 text-[11px] leading-relaxed text-muted">{helper}</p>
    </div>
  );
}

export default function InsightCard({
  insight,
  products,
  selectedProduct,
  onProductChange,
  loading,
  reviewAvailable = false,
}: Props) {
  const healthScoreAvailable =
    insight?.health_score_available === true &&
    insight?.sentiment_available === true &&
    insight?.scope === "MAPPED_COMBINED" &&
    insight.health_score != null;

  const risk = healthScoreAvailable ? insight?.risk_level : "unavailable";
  const riskLabel =
    risk === "high"
      ? "Risiko tinggi"
      : risk === "medium"
        ? "Perlu perhatian"
        : risk === "low"
          ? "Kondisi baik"
          : "Belum dinilai";
  const riskAccent =
    risk === "high"
      ? "text-danger"
      : risk === "medium"
        ? "text-primary"
        : risk === "low"
          ? "text-secondary"
          : "text-foreground";

  if (loading) return <InsightCardSkeleton />;

  if (products.length === 0) {
    return (
      <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex flex-col items-center px-6 py-12 text-center sm:px-10">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-primary/20 bg-primary/10 text-primary">
            <Upload size={24} />
          </span>
          <h1 className="mt-5 text-lg font-semibold text-foreground">
            Mulai analisis bisnis Anda
          </h1>
          <p className="mt-2 max-w-lg text-sm leading-relaxed text-muted">
            Belum ada produk dengan dataset penjualan. Unggah dataset SALES
            untuk memulai analisis permintaan. Dataset REVIEW dapat ditambahkan
            untuk analisis sentimen dan keluhan pelanggan.
          </p>
          <Link
            href="/dashboard/upload"
            className="mt-5 inline-flex min-h-10 items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-background transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <Upload size={15} /> Upload dataset
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      <div className="flex flex-col gap-4 border-b border-border/80 px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-tertiary/20 bg-tertiary/10 text-tertiary">
            <Activity size={19} />
          </span>
          <div className="min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-foreground">
              Ringkasan bisnis
            </h1>
            <p className="mt-1 text-xs text-muted">
              Kondisi dan ketersediaan data produk yang sedang dianalisis.
            </p>
          </div>
        </div>

        <label className="block w-full lg:max-w-xs">
          <span className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
            Produk yang dianalisis
          </span>
          <span className="relative block">
            <select
              value={selectedProduct}
              onChange={(event) => onProductChange(event.target.value)}
              aria-label="Pilih produk yang dianalisis"
              className="h-10 w-full appearance-none rounded-xl border border-border bg-background px-3 pr-10 text-sm text-foreground outline-none transition hover:border-primary/50 focus:border-primary focus:ring-2 focus:ring-primary/20"
            >
              {products.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.name}
                </option>
              ))}
            </select>
            <ChevronDown
              size={15}
              className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted"
            />
          </span>
        </label>
      </div>

      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-3 sm:p-5">
        <MetricCard
          label="Business status"
          value={riskLabel}
          helper={
            healthScoreAvailable
              ? "Berdasarkan analisis sentimen dan konteks penjualan."
              : "Belum cukup data untuk menilai kondisi bisnis."
          }
          icon={<Sparkles size={15} />}
          accent={riskAccent}
        />
        <MetricCard
          label="Health score"
          value={
            healthScoreAvailable
              ? `${insight.health_score}/100`
              : "Belum dihitung"
          }
          helper={
            healthScoreAvailable
              ? insight.health_label || "Skor kesehatan produk."
              : "Memerlukan data sentimen yang tervalidasi."
          }
          icon={<HeartPulse size={15} />}
          accent={healthScoreAvailable ? "text-foreground" : "text-muted"}
        />
        <MetricCard
          label="Produk dianalisis"
          value="1 produk"
          helper="Produk terpilih sebagai fokus analisis."
          icon={<Package size={15} />}
        />
      </div>

      <div className="px-4 pb-4 sm:px-5 sm:pb-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">
            Ketersediaan sumber data
          </h2>
          <span className="text-[10px] text-muted">Status koneksi dataset</span>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <AvailabilityItem
            available
            label="Dataset penjualan (SALES)"
            detail="Produk terdaftar dengan sumber dataset penjualan. Transaksi valid ditampilkan pada ringkasan permintaan."
            icon={<Database size={17} />}
          />
          <AvailabilityItem
            available={reviewAvailable}
            label="Ulasan pelanggan (REVIEW)"
            detail={
              reviewAvailable
                ? "Konteks ulasan telah dipetakan ke produk ini."
                : "Tambahkan dan petakan dataset ulasan untuk mengaktifkan analisis sentimen dan keluhan."
            }
            icon={<MessageSquareText size={17} />}
          />
        </div>
        {!reviewAvailable && (
          <div className="mt-3 flex flex-col gap-3 rounded-xl border border-tertiary/20 bg-tertiary/5 p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2.5">
              <Sparkles size={16} className="mt-0.5 shrink-0 text-tertiary" />
              <div>
                <p className="text-xs font-semibold text-foreground">
                  Analisis pelanggan belum aktif
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-muted">
                  Pemetaan dataset REVIEW diperlukan untuk menghasilkan
                  sentimen, topik keluhan, dan health score.
                </p>
              </div>
            </div>
            <Link
              href="/dashboard/mappings"
              className="inline-flex min-h-9 shrink-0 items-center justify-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs font-semibold text-foreground transition hover:border-primary/50"
            >
              Kelola pemetaan <Upload size={12} />
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
