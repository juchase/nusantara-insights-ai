"use client";

import {
  Activity,
  Info,
  ArrowUpRight,
  CalendarDays,
  ChartNoAxesCombined,
} from "lucide-react";
import Link from "next/link";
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
  mae?: number | null;
  rmse?: number | null;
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

function ReliabilityCard({
  confidence,
  confidenceContext,
  validation,
  fallbackUsed,
  modelUsed,
}: {
  confidence: number | null;
  confidenceContext?: ConfidenceContext | null;
  validation?: ValidationMetrics | null;
  fallbackUsed: boolean;
  modelUsed?: string;
}) {
  const hasWape =
    validation?.wape != null && Number.isFinite(Number(validation.wape));
  const hasValidationPoints =
    validation != null &&
    Number.isFinite(Number(validation.n_predictions)) &&
    Number(validation.n_predictions) > 0;

  return (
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
            100 - Validation WAPE). Ini adalah indikator kesalahan relatif pada
            data validasi, bukan probabilitas bahwa prediksi pasti benar.
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-2xl font-bold text-foreground">
          {confidence == null ? "Belum tersedia" : `${confidence.toFixed(1)}%`}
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

      <div className="mt-3 grid grid-cols-2 gap-2">
        <div className="rounded-lg border border-border/70 bg-background/30 px-3 py-2">
          <p className="text-[9px] uppercase tracking-wider text-muted">
            Validation WAPE
          </p>
          <p className="mt-0.5 text-xs font-semibold text-foreground">
            {hasWape
              ? `${Number(validation?.wape).toFixed(2)}%`
              : "Belum tersedia"}
          </p>
        </div>
        <div className="rounded-lg border border-border/70 bg-background/30 px-3 py-2">
          <p className="text-[9px] uppercase tracking-wider text-muted">
            Titik validasi
          </p>
          <p className="mt-0.5 text-xs font-semibold text-foreground">
            {hasValidationPoints
              ? `${Number(validation?.n_predictions).toLocaleString("id-ID")} titik`
              : "Belum tersedia"}
          </p>
        </div>
      </div>

      {fallbackUsed && (
        <p className="mt-2 text-[10px] font-semibold text-primary">
          Status model: fallback digunakan
        </p>
      )}
      {modelUsed && (
        <p className="text-[10px] text-muted mt-1">
          Model digunakan: {modelUsed.replace(/_/g, " ")}
        </p>
      )}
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
  salesDatasetConnected = false,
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
  salesDatasetConnected?: boolean;
}) {
  if (loading) return <ForecastChartSkeleton />;
  if (!data || data.length === 0)
    return (
      <div className="glass-card rounded-2xl border border-border p-5 sm:p-6">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
            <ChartNoAxesCombined size={18} />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              Ringkasan permintaan
            </h2>
            <p className="mt-1 text-xs text-muted">
              {salesDatasetConnected
                ? "Dataset SALES terhubung, tetapi belum ada transaksi untuk produk ini."
                : "Belum ada dataset penjualan yang terhubung ke produk ini."}
            </p>
          </div>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-muted">
          {salesDatasetConnected
            ? "Periksa isi dataset dan pastikan baris transaksi sudah dipetakan ke produk yang sedang dianalisis."
            : "Unggah dataset SALES dan hubungkan ke produk agar histori penjualan dapat ditampilkan."}
        </p>
        <Link
          href="/dashboard/upload"
          className="mt-4 inline-flex min-h-9 items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs font-semibold text-foreground transition hover:border-primary/50 hover:bg-card"
        >
          Periksa dataset
          <ArrowUpRight size={14} />
        </Link>
      </div>
    );

  const hasForecast = data.some((point) => hasFiniteNumber(point.predicted));

  if (!hasForecast) {
    const actualPoints = data.filter((point) => hasFiniteNumber(point.actual));
    const latestActualPoint = actualPoints[actualPoints.length - 1];
    const latestActualDate = latestActualPoint?.date
      ? new Date(`${latestActualPoint.date}T00:00:00`).toLocaleDateString(
          "id-ID",
          { day: "numeric", month: "long", year: "numeric" },
        )
      : null;

    return (
      <section className="glass-card-lg rounded-2xl border border-border p-5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
              <ChartNoAxesCombined size={18} />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-foreground">
                Ringkasan permintaan
              </h2>
              <p className="mt-1 text-xs text-muted">
                Histori penjualan tersedia, tetapi prediksi belum dibuat.
              </p>
            </div>
          </div>
          <span className="inline-flex w-fit items-center rounded-full border border-amber-500/20 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-300">
            Menunggu Forecasting
          </span>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-border bg-background/30 p-4">
            <div className="flex items-center gap-2 text-xs text-muted">
              <Activity size={14} />
              Penjualan aktual terakhir
            </div>
            <p className="mt-2 text-2xl font-semibold tracking-tight text-foreground">
              {latestActualPoint
                ? Number(latestActualPoint.actual).toLocaleString("id-ID")
                : "—"}
              <span className="ml-1.5 text-xs font-normal text-muted">
                unit
              </span>
            </p>
            <p className="mt-1 text-[11px] text-muted">
              {latestActualDate ?? "Tanggal transaksi belum tersedia"}
            </p>
          </div>

          <div className="rounded-xl border border-border bg-background/30 p-4">
            <div className="flex items-center gap-2 text-xs text-muted">
              <CalendarDays size={14} />
              Periode historis tersedia
            </div>
            <p className="mt-2 text-2xl font-semibold tracking-tight text-foreground">
              {actualPoints.length.toLocaleString("id-ID")}
              <span className="ml-1.5 text-xs font-normal text-muted">
                titik data
              </span>
            </p>
            <p className="mt-1 text-[11px] text-muted">
              Data aktual yang berhasil dimuat untuk produk ini.
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-col gap-3 rounded-xl border border-border bg-background/20 p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="max-w-2xl text-xs leading-relaxed text-muted">
            Data penjualan sudah terhubung. Jalankan Forecasting V2 untuk
            menghasilkan estimasi permintaan; ringkasan ini hanya menampilkan
            data aktual dan tidak mengasumsikan nilai prediksi.
          </p>
          <Link
            href="/dashboard/forecast"
            className="inline-flex min-h-9 shrink-0 items-center justify-center gap-2 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-background transition hover:brightness-110"
          >
            Buka Forecast
            <ArrowUpRight size={14} />
          </Link>
        </div>
      </section>
    );
  }

  const {
    latestActual,
    avgPredicted,
    growthDisplay,
    growthColor,
    alert,
    shouldShowAbsUnit,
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

          <ReliabilityCard
            confidence={confidence}
            confidenceContext={confidenceContext}
            validation={validation}
            fallbackUsed={fallbackUsed}
            modelUsed={modelUsed}
          />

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

        <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] text-muted leading-relaxed">
            Estimasi menggunakan rata-rata tertimbang (Moving Average) dari data
            penjualan terakhir karena data historis masih sangat terbatas.
          </p>
          <Link
            href="/dashboard/forecast"
            className="shrink-0 text-xs font-semibold text-primary transition hover:underline"
          >
            Lihat detail prediksi →
          </Link>
        </div>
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
              {shouldShowAbsUnit
                ? "Perubahan vs aktual terakhir"
                : "Prediksi pertumbuhan"}
            </p>
            <Info size={11} className="text-muted" />
            <div className="absolute left-0 top-full mt-1 w-64 p-2 bg-background border border-border rounded-lg shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-20 pointer-events-none">
              <p className="text-[11px] text-muted font-normal leading-relaxed">
                {shouldShowAbsUnit
                  ? "Selisih dalam unit antara rata-rata prediksi dan penjualan aktual terakhir. Nilai negatif bukan prediksi permintaan negatif."
                  : "Persentase perubahan yang dihitung dengan membandingkan rata-rata prediksi dengan baseline penjualan historis."}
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
        <ReliabilityCard
          confidence={confidence}
          confidenceContext={confidenceContext}
          validation={validation}
          fallbackUsed={fallbackUsed}
          modelUsed={modelUsed}
        />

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

      <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] text-muted leading-relaxed">
          Prediksi menggunakan{" "}
          {modelUsed
            ? modelUsed.replace(/_/g, " ") === "moving average"
              ? "rata-rata tertimbang (Moving Average)"
              : modelUsed.replace(/_/g, " ")
            : "Forecasting V2"}{" "}
          berdasarkan data historis penjualan produk ini
        </p>
        <Link
          href="/dashboard/forecast"
          className="shrink-0 text-xs font-semibold text-primary transition hover:underline"
        >
          Lihat detail prediksi →
        </Link>
      </div>
    </div>
  );
}
