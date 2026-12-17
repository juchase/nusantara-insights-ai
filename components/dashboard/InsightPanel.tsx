"use client";

import { InsightResponse } from "@/types/insight";
import InsightPanelSkeleton from "@/components/dashboard/skeleton/InsightPanelSkeleton";
import {
  ArrowUpRight,
  CheckCircle2,
  Info,
  Lightbulb,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import {
  previewInsightNarrative,
  resolveInsightNarrative,
} from "@/lib/insight-narrative.mjs";

interface Props {
  insight: InsightResponse | null;
  totalReviews?: number;
  avgRating?: number;
  totalProducts?: number;
  loading: boolean;
  showInsightCta?: boolean;
}

const DOT_COLOR: Record<string, string> = {
  warning: "var(--color-primary)",
  positive: "var(--color-secondary)",
  danger: "var(--color-danger)",
  opportunity: "var(--color-tertiary)",
  neutral: "var(--color-muted)",
};

const PRIORITY_STYLE: Record<string, string> = {
  HIGH: "bg-danger/10 text-danger",
  MEDIUM: "bg-primary/10 text-primary",
  LOW: "bg-secondary/10 text-secondary",
};

function EmptyContent({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="flex min-h-32 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-background/25 px-4 py-5 text-center">
      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-card text-muted">
        <Info size={18} />
      </span>
      <p className="mt-3 text-sm font-semibold text-foreground">{title}</p>
      <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted">
        {description}
      </p>
    </div>
  );
}

export default function InsightPanel({
  insight,
  loading,
  showInsightCta = false,
}: Props) {
  if (loading) return <InsightPanelSkeleton />;

  const insights = insight?.insights ?? [];
  const recommendations = insight?.recommendations ?? [];
  const narrative = resolveInsightNarrative(insight);
  const narrativePreview = previewInsightNarrative(narrative.text, 3);

  return (
    <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="min-w-0 rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-tertiary/10 text-tertiary">
              <Sparkles size={17} />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-foreground">
                AI Insight Bisnis
              </h2>
              <p className="mt-1 text-xs text-muted">
                Temuan utama dari analisis data produk.
              </p>
            </div>
          </div>
          {insight && (
            <span className="shrink-0 rounded-full border border-border bg-background/40 px-2.5 py-1 text-[10px] font-medium text-muted">
              {insight.llm_used ? "AI generatif" : "Rule engine"}
            </span>
          )}
        </div>

        <div className="mb-4 rounded-xl border border-tertiary/20 bg-tertiary/5 p-3.5">
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
            Ringkasan Insight AI
          </p>
          {narrativePreview ? (
            <p className="mt-2 text-xs leading-relaxed text-foreground/90">
              {narrativePreview}
            </p>
          ) : (
            <p className="mt-2 text-xs leading-relaxed text-muted">
              Narasi AI belum tersedia untuk produk dan konteks ini. Jalankan
              Generate Insight untuk membuat ringkasan.
            </p>
          )}
        </div>

        {insights.length > 0 ? (
          <div className="space-y-2.5">
            {insights.map((item, index) => (
              <article
                key={`${item.title}-${index}`}
                className="flex items-start gap-3 rounded-xl border border-border/80 bg-background/25 p-3.5"
              >
                <span
                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
                  style={{
                    background: DOT_COLOR[item.type] ?? "var(--color-muted)",
                  }}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-foreground">
                      {item.title}
                    </p>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[9px] font-bold ${
                        PRIORITY_STYLE[item.priority] ?? "bg-card text-muted"
                      }`}
                    >
                      {item.priority}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-muted">
                    {item.description}
                  </p>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <EmptyContent
            title="Belum ada temuan insight"
            description="Insight akan ditampilkan setelah data ulasan dan penjualan yang relevan tersedia dan berhasil dianalisis."
          />
        )}

        {showInsightCta && (
          <Link
            href="/dashboard/insight"
            className="mt-4 inline-flex items-center gap-1.5 text-xs font-semibold text-primary transition hover:underline"
          >
            Lihat insight lengkap →
          </Link>
        )}
      </div>

      <div className="min-w-0 rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5">
        <div className="mb-4 flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary/10 text-secondary">
            <Lightbulb size={17} />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              Rekomendasi Aksi
            </h2>
            <p className="mt-1 text-xs text-muted">
              Langkah yang dapat dipertimbangkan berdasarkan hasil analisis.
            </p>
          </div>
        </div>

        {recommendations.length > 0 ? (
          <div className="space-y-3">
            {recommendations.map((recommendation, index) => (
              <div
                key={`${recommendation}-${index}`}
                className="flex items-start gap-3 rounded-xl border border-border/80 bg-background/25 p-3"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-secondary/10 text-[11px] font-bold text-secondary">
                  {index + 1}
                </span>
                <p className="flex-1 text-sm leading-relaxed text-muted">
                  {recommendation}
                </p>
                <CheckCircle2
                  size={15}
                  className="mt-0.5 shrink-0 text-secondary/70"
                />
              </div>
            ))}
          </div>
        ) : (
          <EmptyContent
            title="Rekomendasi belum tersedia"
            description="Sistem akan menyusun rekomendasi setelah temuan bisnis berhasil dihasilkan."
          />
        )}

        {!insight && (
          <Link
            href="/dashboard/upload"
            className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-primary transition hover:underline"
          >
            Periksa dataset <ArrowUpRight size={13} />
          </Link>
        )}
      </div>
    </section>
  );
}
