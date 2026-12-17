"use client";

import { InsightResponse } from "@/types/insight";
import {
  AlertCircle,
  Check,
  Info,
  Minus,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import RiskOverviewSkeleton from "@/components/dashboard/skeleton/RiskOverviewSkeleton";

interface Props {
  insight: InsightResponse | null;
  loading: boolean;
}

const RISK_STYLE: Record<string, { className: string; label: string }> = {
  high: { className: "bg-danger/10 text-danger", label: "Tinggi" },
  medium: { className: "bg-primary/10 text-primary", label: "Sedang" },
  low: { className: "bg-secondary/10 text-secondary", label: "Rendah" },
  unknown: { className: "bg-background text-muted", label: "Belum tersedia" },
  unavailable: {
    className: "bg-background text-muted",
    label: "Belum tersedia",
  },
};

export default function RiskOverview({ insight, loading }: Props) {
  if (loading) return <RiskOverviewSkeleton />;

  const healthScoreAvailable =
    insight?.health_score_available === true &&
    insight.sentiment_available === true &&
    insight.scope === "MAPPED_COMBINED";
  const riskValue = healthScoreAvailable ? insight?.risk_level : "unavailable";
  const risk = RISK_STYLE[riskValue ?? "unavailable"] ?? RISK_STYLE.unavailable;
  const trend = insight?.metrics?.forecast_trend ?? "unavailable";

  const rows = [
    {
      label: "Risk level",
      tooltip:
        "Tingkat risiko berdasarkan sentimen tervalidasi dan tren permintaan.",
      value: (
        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold ${risk.className}`}
        >
          {risk.label}
        </span>
      ),
    },
    {
      label: "Isu dominan",
      tooltip: "Topik masalah utama yang ditemukan dari ulasan pelanggan.",
      value: (
        <span className="text-sm font-medium capitalize text-foreground">
          {insight?.dominant_issue && insight.dominant_issue !== "—"
            ? insight.dominant_issue
            : "Belum tersedia"}
        </span>
      ),
    },
    {
      label: "Demand trend",
      tooltip: "Arah pergerakan permintaan berdasarkan hasil forecasting.",
      value:
        trend === "up" ? (
          <span className="flex items-center gap-1 text-xs font-semibold text-secondary">
            <TrendingUp size={14} /> Meningkat
          </span>
        ) : trend === "down" ? (
          <span className="flex items-center gap-1 text-xs font-semibold text-danger">
            <TrendingDown size={14} /> Menurun
          </span>
        ) : trend === "stable" ? (
          <span className="flex items-center gap-1 text-xs font-semibold text-muted">
            <Minus size={14} /> Stabil
          </span>
        ) : (
          <span className="text-xs font-medium text-muted">Belum tersedia</span>
        ),
    },
    {
      label: "Generative AI",
      tooltip: "Menunjukkan apakah teks insight diperkaya oleh model bahasa.",
      value: insight?.llm_used ? (
        <span className="flex items-center gap-1 text-xs font-semibold text-tertiary">
          <Check size={14} /> Digunakan
        </span>
      ) : (
        <span className="flex items-center gap-1 text-xs font-medium text-muted">
          <X size={14} /> Rule engine
        </span>
      ),
    },
  ];

  return (
    <section className="rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5">
      <div className="mb-4 flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <ShieldAlert size={17} />
        </span>
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            Risk overview
          </h2>
          <p className="mt-1 text-xs text-muted">
            Ringkasan indikator risiko dan kondisi produk.
          </p>
        </div>
      </div>

      {!insight && (
        <div className="mb-3 flex items-start gap-2.5 rounded-xl border border-primary/20 bg-primary/5 p-3">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-primary" />
          <p className="text-xs leading-relaxed text-muted">
            Belum ada hasil analisis yang dapat digunakan untuk menilai risiko
            produk. Indikator akan terisi setelah konteks data tersedia.
          </p>
        </div>
      )}

      <div className="space-y-2">
        {rows.map((row) => (
          <div
            key={row.label}
            className="group relative flex flex-col gap-1.5 rounded-xl border border-border/70 bg-background/25 p-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <span className="flex items-center gap-1.5 text-xs text-muted">
              {row.label}
              <Info size={12} className="text-muted/70" />
            </span>
            <div className="sm:text-right">{row.value}</div>
            <span className="pointer-events-none absolute bottom-full left-3 z-20 mb-1 hidden w-60 rounded-lg border border-border bg-background p-2 text-[10px] leading-relaxed text-muted shadow-xl group-hover:block">
              {row.tooltip}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
