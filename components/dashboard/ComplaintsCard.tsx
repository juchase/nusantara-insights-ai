"use client";

import Link from "next/link";
import { Info, MessageSquareText } from "lucide-react";
import ComplaintsCardSkeleton from "@/components/dashboard/skeleton/ComplaintsCardSkeleton";

export default function ComplaintsCard({
  data,
  loading,
}: {
  data: [string, number][];
  loading: boolean;
}) {
  if (loading) return <ComplaintsCardSkeleton />;

  const hasData = Array.isArray(data) && data.length > 0;
  const maxCount = hasData ? Math.max(...data.map(([, count]) => count), 1) : 1;

  return (
    <section className="rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5">
      <div className="mb-4 flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-danger/10 text-danger">
          <MessageSquareText size={17} />
        </span>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="text-sm font-semibold text-foreground">
              Keluhan Pelanggan
            </h2>
            <span title="Topik keluhan diekstraksi dari ulasan pelanggan.">
              <Info size={13} className="text-muted" />
            </span>
          </div>
          <p className="mt-1 text-xs text-muted">
            Topik yang paling sering muncul pada ulasan pelanggan.
          </p>
        </div>
      </div>

      {hasData ? (
        <div className="space-y-4">
          {data.map(([category, count], index) => (
            <div key={`${category}-${index}`} className="space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="truncate font-medium capitalize text-foreground">
                  {category}
                </span>
                <span className="shrink-0 tabular-nums text-muted">
                  {count.toLocaleString("id-ID")} sebutan
                </span>
              </div>
              <div
                className="h-2 overflow-hidden rounded-full bg-background"
                role="progressbar"
                aria-label={`Keluhan ${category}`}
                aria-valuemin={0}
                aria-valuemax={maxCount}
                aria-valuenow={count}
              >
                <div
                  className="h-full rounded-full transition-all duration-500"
                  style={{
                    width: `${Math.max(0, Math.min((count / maxCount) * 100, 100))}%`,
                    background:
                      index === 0
                        ? "var(--color-danger)"
                        : "var(--color-tertiary)",
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex min-h-32 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-background/25 px-4 py-5 text-center">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-card text-muted">
            <MessageSquareText size={18} />
          </span>
          <p className="mt-3 text-sm font-semibold text-foreground">
            Belum ada data keluhan
          </p>
          <p className="mt-1 max-w-xs text-xs leading-relaxed text-muted">
            Keluhan akan muncul setelah ulasan pelanggan tersedia, dipetakan,
            dan diproses oleh analisis sentimen.
          </p>
        </div>
      )}

      <Link
        href="/dashboard/reviews"
        className="mt-4 inline-flex items-center gap-1 text-xs font-semibold text-primary transition hover:underline"
      >
        Lihat semua ulasan →
      </Link>
    </section>
  );
}
