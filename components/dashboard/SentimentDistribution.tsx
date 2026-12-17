"use client";

import Link from "next/link";
import SentimentDistributionSkeleton from "@/components/dashboard/skeleton/SentimentDistributionSkeleton";
import { Info } from "lucide-react";

interface Props {
  positive: number;
  neutral: number;
  negative: number;
  loading: boolean;
  available?: boolean | null;
}

const BARS = [
  {
    label: "Positif",
    key: "positive" as const,
    color: "var(--color-secondary)",
  },
  { label: "Netral", key: "neutral" as const, color: "var(--color-muted)" },
  { label: "Negatif", key: "negative" as const, color: "var(--color-danger)" },
];

export default function SentimentDistribution({
  positive,
  neutral,
  negative,
  loading,
  available,
}: Props) {
  if (loading) return <SentimentDistributionSkeleton />;
  if (available === false) {
    return (
      <div className="glass-card border border-border p-5">
        <p className="text-sm font-bold text-foreground mb-1">Distribusi Sentimen</p>
        <p className="text-xs text-muted">Analisis sentiment belum tersedia untuk produk ini.</p>
        <Link
          href="/dashboard/reviews"
          className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-primary transition hover:underline"
        >
          Lihat analisis sentimen →
        </Link>
      </div>
    );
  }
  if (available === null) {
    return (
      <div className="glass-card border border-border p-5" role="status">
        <p className="text-sm font-bold text-foreground mb-1">Distribusi Sentimen</p>
        <p className="text-xs text-muted">Status sentiment belum diketahui.</p>
        <Link
          href="/dashboard/reviews"
          className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-primary transition hover:underline"
        >
          Lihat analisis sentimen →
        </Link>
      </div>
    );
  }
  if (available !== true && positive === 0 && neutral === 0 && negative === 0) return null;

  const data = { positive, neutral, negative };

  return (
    <div className="glass-card border border-border p-5">
      {/* ── Judul dengan Tooltip ── */}
      <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
        <p className="text-sm font-bold text-foreground">Distribusi Sentimen</p>
        <Info size={14} className="text-muted" />

        {/* Konten Tooltip */}
        <div className="absolute left-0 top-full mt-2 w-60 p-2.5 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
          <p className="text-[11px] text-muted font-normal normal-case tracking-normal leading-relaxed">
            Persentase ulasan pelanggan yang dikategorikan ke dalam sentimen
            Positif, Netral, dan Negatif oleh model analisis AI.
          </p>
        </div>
      </div>

      <p className="text-xs text-muted mb-4">Seluruh ulasan valid (agregasi terkini)</p>

      <div className="flex flex-col gap-3">
        {BARS.map((bar) => (
          <div key={bar.key} className="flex items-center gap-3">
            <span className="text-xs text-muted w-14 shrink-0 font-medium">
              {bar.label}
            </span>
            <div className="flex-1 h-2 bg-card rounded-full overflow-hidden">
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{ width: `${data[bar.key]}%`, background: bar.color }}
              />
            </div>
            <span className="text-xs font-bold text-foreground w-9 text-right shrink-0">
              {data[bar.key]}%
            </span>
          </div>
        ))}
      </div>

      <Link
        href="/dashboard/reviews"
        className="mt-4 inline-flex items-center gap-1 text-xs font-semibold text-primary transition hover:underline"
      >
        Lihat analisis sentimen →
      </Link>
    </div>
  );
}
