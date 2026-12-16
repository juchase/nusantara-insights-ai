"use client";

import { Info } from "lucide-react";
import ForecastChartSkeleton from "@/components/dashboard/skeleton/ForecastChartSkeleton";
import {
  buildForecastChartMetrics,
  hasFiniteNumber,
} from "@/lib/forecast-chart-metrics.mjs";

type ForecastPoint = {
  date: string;
  actual?: number | null;
  predicted?: number | null;
  upper?: number | null;
  lower?: number | null;
};

type ConfidenceContext = {
  status?: "available" | "unavailable";
  reason?: string | null;
  label: string;
  message: string;
  color: "green" | "yellow" | "red" | "gray";
};

type ValidationMetrics = {
  wape: number | null;
  n_predictions: number;
};

type ForecastSummary = {
  avg: number;
  min: number;
  max: number;
  lower: number;
  upper: number;
};

function IntervalBar({
  lower,
  upper,
  avg,
}: {
  lower: number;
  upper: number;
  avg: number;
}) {
  const range = upper - lower;
  const pct = range > 0 ? ((avg - lower) / range) * 100 : 50;
  const clamped = Math.max(0, Math.min(100, pct));

  return (
    <div className="mt-3">
      <div className="flex justify-between mb-1">
        <span className="text-[10px] text-muted">
          Min {lower.toLocaleString("id-ID")}
        </span>
        <span className="text-[10px] text-muted">
          Maks {upper.toLocaleString("id-ID")}
        </span>
      </div>

      <div className="relative h-1.5 rounded-full bg-card overflow-visible">
        <div className="absolute inset-0 rounded-full bg-linear-to-r from-secondary/30 via-secondary/60 to-secondary/30" />
        <div
          className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-secondary border-2 border-background shadow-[0_0_8px_rgba(0,155,119,0.6)]"
          style={{ left: `${clamped}%` }}
        />
      </div>

      <p className="text-[10px] text-muted text-center mt-1.5">
        Rentang estimasi model
      </p>
    </div>
  );
}

export default function ForecastChart({
  data,
  growth,
  confidence,
  confidenceContext,
  validation,
  fallbackUsed = false,
  modelUsed,
  forecastSummary,
  freq = "D",
  loading,
}: {
  data: ForecastPoint[];
  growth: number;
  confidence: number | null;
  confidenceContext?: ConfidenceContext | null;
  validation?: ValidationMetrics | null;
  fallbackUsed?: boolean;
  modelUsed?: string;
  forecastSummary?: ForecastSummary | null;
  freq?: "D" | "W";
  loading: boolean;
}) {
  if (loading) return <ForecastChartSkeleton />;
  if (!data || data.length === 0) return null;

  const {
    latestActual,
    avgPredicted,
    growthDisplay,
    growthColor,
    alert,
  } = buildForecastChartMetrics({ data, growth, forecastSummary });

  const hasInterval =
    forecastSummary &&
    hasFiniteNumber(forecastSummary.lower) &&
    hasFiniteNumber(forecastSummary.upper) &&
    forecastSummary.upper > forecastSummary.lower;

  const unitLabel = freq === "W" ? "minggu" : "hari";
  const period = freq === "W" ? 4 : 7;

  if (modelUsed === "moving_average") {
    return (
      <div className="glass-card-lg p-5 sm:p-6 lg:p-7 min-h-105 flex flex-col justify-between border border-border">
        <div className="flex flex-col gap-6">
          <div>
            <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
              <p className="text-sm font-bold text-foreground">
                Estimasi Permintaan (Data Terbatas)
              </p>
              <Info size={14} className="text-muted" />
              <div className="absolute left-0 top-full mt-2 w-64 p-2.5 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-30 pointer-events-none">
                <p className="text-[11px] text-muted font-normal normal-case tracking-normal leading-relaxed">
                  Metode estimasi jangka pendek yang digunakan otomatis karena
                  data riwayat transaksi penjualan Anda belum mencukupi untuk
                  pemodelan AI tingkat lanjut.
                </p>
              </div>
            </div>
            <p className="text-xs text-muted mt-1">
              Karena data penjualan sangat minim, sistem menggunakan metode
              rata-rata tertimbang dari 3 data terakhir.
            </p>
          </div>

          <div>
            <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
              <p className="text-[10px] font-bold uppercase tracking-wider text-muted">
                Rata-rata Prediksi
              </p>
              <Info size={11} className="text-muted" />
              <div className="absolute left-0 top-full mt-1 w-60 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
                <p className="text-[11px] text-muted font-normal leading-relaxed">
                  Nilai rata-rata volume penjualan yang diekspektasikan muncul
                  di setiap periode ke depan berdasarkan tren jangka pendek.
                </p>
              </div>
            </div>
            <p className="text-4xl sm:text-5xl font-bold text-secondary flex items-baseline gap-2">
              {avgPredicted != null
                ? Math.round(avgPredicted).toLocaleString("id-ID")
                : "-"}
              <span className="text-base text-muted font-normal">
                unit/{unitLabel}
              </span>
            </p>
          </div>

          {hasInterval && forecastSummary && (
            <div className="bg-card/60 rounded-xl p-4 border border-border">
              <div className="flex items-center gap-1.5 group cursor-help w-fit mb-2 relative">
                <p className="text-[10px] text-muted">Rentang Estimasi</p>
                <Info size={11} className="text-muted" />
                <div className="absolute left-0 top-full mt-1 w-60 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
                  <p className="text-[11px] text-muted font-normal leading-relaxed">
                    Batas minimum dan maksimum toleransi deviasi statis
                    menggunakan metode deviasi standar MVA sederhana.
                  </p>
                </div>
              </div>
              <div className="flex justify-between text-sm text-foreground">
                <span>
                  {Math.round(forecastSummary.lower).toLocaleString("id-ID")}
                </span>
                <span className="text-muted">—</span>
                <span>
                  {Math.round(forecastSummary.upper).toLocaleString("id-ID")}
                </span>
              </div>
              <div className="h-1 bg-secondary/30 rounded-full mt-2">
                <div className="h-full w-full rounded-full bg-secondary" />
              </div>
              <p className="text-[10px] text-muted text-center mt-2">
                Rentang estimasi 80% (MVA sederhana)
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div className="bg-card/60 rounded-xl p-4 border border-border">
              <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
                <p className="text-[10px] font-bold uppercase tracking-wider text-muted">
                  Penjualan Terakhir
                </p>
                <Info size={11} className="text-muted" />
                <div className="absolute left-0 top-full mt-1 w-52 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
                  <p className="text-[11px] text-muted font-normal leading-relaxed">
                    Volume transaksi riil terakhir yang berhasil disinkronisasi
                    oleh sistem sebelum proyeksi dimulai.
                  </p>
                </div>
              </div>
              <p className="text-2xl font-bold text-foreground">
                {latestActual != null
                  ? latestActual.toLocaleString("id-ID")
                  : "-"}
              </p>
              <p className="text-[10px] text-muted mt-1">unit terjual</p>
            </div>
            <div className="bg-card/60 rounded-xl p-4 border border-border">
              <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
                <p className="text-[10px] font-bold uppercase tracking-wider text-muted">
                  Rata-rata Prediksi
                </p>
                <Info size={11} className="text-muted" />
                <div className="absolute right-0 top-full mt-1 w-52 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
                  <p className="text-[11px] text-muted font-normal leading-relaxed">
                    Representasi target permintaan tengah per interval waktu (
                    {unitLabel}).
                  </p>
                </div>
              </div>
              <p className="text-2xl font-bold text-foreground">
                {avgPredicted != null
                  ? Math.round(avgPredicted).toLocaleString("id-ID")
                  : "-"}
              </p>
              <p className="text-[10px] text-muted mt-1">unit/{unitLabel}</p>
            </div>
          </div>
        </div>

        <p className="text-[10px] text-muted mt-6 leading-relaxed">
          Estimasi menggunakan rata-rata tertimbang (Moving Average) dari data
          penjualan terakhir karena data historis masih sangat terbatas.
        </p>
      </div>
    );
  }

  return (
    <div className="glass-card-lg p-5 sm:p-6 lg:p-7 min-h-105 flex flex-col justify-between border border-border">
      <div className="flex flex-col gap-6">
        <div>
          <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
            <p className="text-sm font-bold text-foreground">
              Prediksi Permintaan
            </p>
            <Info size={14} className="text-muted" />
            <div className="absolute left-0 top-full mt-2 w-64 p-2.5 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
              <p className="text-[11px] text-muted font-normal normal-case tracking-normal leading-relaxed">
                Analisis perkiraan volume penjualan ke depan menggunakan model
                kecerdasan buatan (*time-series*) guna mendeteksi pola musiman
                dan siklus penjualan produk.
              </p>
            </div>
          </div>
          <p className="text-xs text-muted mt-1">
            Berdasarkan tren penjualan historis
          </p>
        </div>

        <div>
          <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted">
              Prediksi Pertumbuhan
            </p>
            <Info size={11} className="text-muted" />
            <div className="absolute left-0 top-full mt-1 w-64 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
              <p className="text-[11px] text-muted font-normal leading-relaxed">
                Persentase kenaikan atau penurunan yang dihitung dengan
                membandingkan titik data aktual terakhir dengan rata-rata hasil
                ramalan AI.
              </p>
            </div>
          </div>
          <p
            className="text-4xl sm:text-5xl font-bold"
            style={{ color: growthColor, lineHeight: 1 }}
          >
            {growthDisplay}
          </p>
          <div
            className={`inline-flex items-center gap-2 mt-2 px-3 py-1 rounded-full ${alert.className}`}
          >
            <div className="w-1.5 h-1.5 rounded-full bg-current" />
            <span className="text-xs font-semibold">{alert.text}</span>
          </div>
        </div>

        {/* Confidence berbasis Validation WAPE Forecasting V2 */}
        <div className="bg-card/60 rounded-xl p-4 border border-border">
          <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
            <p className="text-[10px] text-muted">Reliabilitas Forecast</p>
            <Info size={11} className="text-muted" />
            <div className="absolute left-0 top-full mt-2 w-72 p-3 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-30 pointer-events-none">
              <p className="text-[11px] text-foreground font-semibold mb-1">
                Bagaimana skor dihitung?
              </p>
              <p className="text-[10px] text-muted font-normal leading-relaxed">
                Skor dihitung dari hasil validasi model menggunakan rumus max(0,
                100 - Validation WAPE). Ini adalah indikator kesalahan relatif
                pada data validasi, bukan probabilitas bahwa prediksi pasti
                benar.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-2xl font-bold text-foreground">
              {confidence == null
                ? "Belum tersedia"
                : `${confidence.toFixed(1)}%`}
            </span>
            {confidenceContext?.label && (
              <span
                className={`text-xs font-semibold ${confidenceContext.color === "green" ? "text-secondary" : confidenceContext.color === "yellow" ? "text-primary" : confidenceContext.color === "red" ? "text-danger" : "text-muted"}`}
              >
                {confidenceContext.label}
              </span>
            )}
          </div>

          <p className="text-[10px] text-muted mt-2 leading-relaxed">
            {confidenceContext?.message ??
              "Jalankan Forecasting V2 untuk memperoleh metrik validasi."}
          </p>
          {validation && (
            <p className="text-[10px] text-muted mt-2">
              {validation.wape == null
                ? "Validation WAPE tidak tersedia"
                : `Validation WAPE: ${validation.wape.toFixed(2)}%`}
              {` · ${validation.n_predictions} titik validasi`}
            </p>
          )}
          {modelUsed && (
            <p className="text-[10px] text-muted mt-1">
              Model digunakan: {modelUsed.replace(/_/g, " ")}
              {fallbackUsed ? " (fallback)" : ""}
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="bg-card/60 rounded-xl p-4 border border-border">
            <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
              <p className="text-[10px] font-bold uppercase tracking-wider text-muted">
                Penjualan Terakhir
              </p>
              <Info size={11} className="text-muted" />
              <div className="absolute left-0 top-full mt-1 w-52 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
                <p className="text-[11px] text-muted font-normal leading-relaxed">
                  Volume transaksi riil terakhir yang berhasil terekam sistem
                  sebelum masuk ke masa proyeksi depan.
                </p>
              </div>
            </div>
            <p className="text-2xl font-bold text-foreground">
              {latestActual != null
                ? latestActual.toLocaleString("id-ID")
                : "-"}
            </p>
            <p className="text-[10px] text-muted mt-1">unit terjual</p>
          </div>
          <div className="bg-card/60 rounded-xl p-4 border border-border">
            <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
              <p className="text-[10px] font-bold uppercase tracking-wider text-muted">
                Rata-rata Prediksi
              </p>
              <Info size={11} className="text-muted" />
              <div className="absolute right-0 top-full mt-1 w-52 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
                <p className="text-[11px] text-muted font-normal leading-relaxed">
                  Target volume rata-rata yang diekspektasikan muncul di masa
                  mendatang berdasarkan kalkulasi AI.
                </p>
              </div>
            </div>
            <p className="text-2xl font-bold text-foreground">
              {avgPredicted != null
                ? Math.round(avgPredicted).toLocaleString("id-ID")
                : "-"}
            </p>
            <p className="text-[10px] text-muted mt-1">unit/{unitLabel}</p>
          </div>
        </div>

        {hasInterval && forecastSummary && (
          <div className="bg-secondary/10 rounded-xl p-4 border border-secondary/20">
            <div className="flex items-center gap-1.5 group cursor-help w-fit mb-1 relative">
              <p className="text-[10px] text-muted">
                Rentang Prediksi {period} {unitLabel}
              </p>
              <Info size={11} className="text-muted" />
              <div className="absolute left-0 top-full mt-1 w-64 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
                <p className="text-[11px] text-muted font-normal leading-relaxed">
                  Batas atas & batas bawah probabilistik (Uncertainty Interval).
                  Menunjukkan area di mana data riil di lapangan kemungkinan
                  besar akan jatuh (probabilitas 80%).
                </p>
              </div>
            </div>
            <div className="flex items-baseline gap-2 mb-1">
              <span className="text-sm font-semibold text-secondary">
                {Math.round(forecastSummary.lower).toLocaleString("id-ID")}
              </span>
              <span className="text-[10px] text-muted">—</span>
              <span className="text-sm font-semibold text-secondary">
                {Math.round(forecastSummary.upper).toLocaleString("id-ID")}
              </span>
              <span className="text-[10px] text-muted ml-1">
                unit/{unitLabel}
              </span>
            </div>
            <IntervalBar
              lower={forecastSummary.lower}
              upper={forecastSummary.upper}
              avg={forecastSummary.avg}
            />
          </div>
        )}
      </div>

      <p className="text-[10px] text-muted mt-6 leading-relaxed">
        Prediksi menggunakan{" "}
        {modelUsed
          ? modelUsed.replace(/_/g, " ") === "moving average"
            ? "rata-rata tertimbang (Moving Average)"
            : modelUsed.replace(/_/g, " ")
          : "Forecasting V2"}{" "}
        berdasarkan data historis penjualan produk ini
      </p>
    </div>
  );
}
