"use client";

import { useSession } from "next-auth/react";
import { useState, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  UploadCloud,
  FileSpreadsheet,
  Loader2,
  AlertCircle,
  CheckCircle2,
  ArrowLeft,
  Info,
} from "lucide-react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { formatReviewUploadNotification } from "@/lib/review-upload-persistence.mjs";
import { parseDataThroughDate } from "@/lib/sales-upload-validation.mjs";

export default function UploadPage() {
  const [file, setFile] = useState<File | null>(null);
  const [datasetType, setDatasetType] = useState<"REVIEW" | "SALES">("REVIEW");
  const [dataThroughDate, setDataThroughDate] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [successMessage, setSuccessMessage] = useState("");
  const [dragging, setDragging] = useState(false);
  const [uploadStatusMessage, setUploadStatusMessage] = useState("");
  const [completedAttemptKey, setCompletedAttemptKey] = useState("");
  const { data: session, status: sessionStatus } = useSession();
const userId = session?.user?.id;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  const validateFile = (selectedFile: File) => {
    const isCorrect =
      selectedFile.type === "text/csv" ||
      selectedFile.name.toLowerCase().endsWith(".csv");

    if (!isCorrect) {
      return "Format berkas tidak valid. Harap gunakan ekstensi .csv";
    }

    const maxSize = 5 * 1024 * 1024; // 5MB
    if (selectedFile.size > maxSize) {
      return "Ukuran berkas terlalu besar. Batas maksimal adalah 5MB";
    }

    return null;
  };

  const handleFileChange = (targetFile: File) => {
    setErrorMessage("");
    setSuccessMessage("");
    setUploadStatusMessage("");
    setCompletedAttemptKey("");

    const error = validateFile(targetFile);
    if (error) {
      setErrorMessage(error);
      setFile(null);
      return;
    }

    setFile(targetFile);
  };

  const handleUpload = async () => {
    if (!file) return;

    if (sessionStatus !== "authenticated" || !userId) {
      setErrorMessage("Session pengguna belum tersedia. Silakan login kembali.");
      return;
    }

    if (datasetType === "SALES" && dataThroughDate.trim()) {
      const parsedCoverageDate = parseDataThroughDate(dataThroughDate);
      if (!parsedCoverageDate) {
        setErrorMessage("Tanggal \"Data tersedia sampai tanggal\" tidak valid. Gunakan format YYYY-MM-DD.");
        return;
      }
      const now = new Date();
      const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      if (parsedCoverageDate.getTime() > todayUtc) {
        setErrorMessage("Tanggal \"Data tersedia sampai tanggal\" tidak boleh melebihi tanggal hari ini.");
        return;
      }
    }

    const attemptKey = `${userId}:${datasetType}:${file.name}:${file.size}:${file.lastModified}${datasetType === "SALES" ? `:${dataThroughDate}` : ""}`;
    const storageKey = `mf02-upload-attempt:${attemptKey}`;

    setLoading(true);
    setErrorMessage("");
    setSuccessMessage("");
    setUploadStatusMessage("");

    try {
      let uploadId: string | null = null;
      try { uploadId = sessionStorage.getItem(storageKey); } catch {
        throw new Error("Penyimpanan sesi browser tidak tersedia; upload dihentikan agar retry tetap dapat diverifikasi");
      }
      if (!uploadId) {
        uploadId = crypto.randomUUID();
        try {
          sessionStorage.setItem(storageKey, uploadId);
          if (sessionStorage.getItem(storageKey) !== uploadId) throw new Error("Session storage verification failed");
        } catch {
          throw new Error("Penyimpanan sesi browser tidak tersedia; upload dihentikan agar retry tetap dapat diverifikasi");
        }
      }

      // A response can be lost after persistence. Verify the owner-scoped
      // Dataset status before resending this same upload attempt.
      const statusResponse = await fetch(`/api/datasets/${encodeURIComponent(uploadId)}`, { cache: "no-store" });
      if (statusResponse.ok) {
        const statusResult = await statusResponse.json();
        const existingDataset = statusResult?.dataset;
        const batchProgress = statusResult?.recovery?.batches;
        const batchProgressMessage = batchProgress
          ? ` Batch: ${batchProgress.completed}/${batchProgress.total} selesai, ${batchProgress.pending} tertunda, ${batchProgress.processing} aktif, ${batchProgress.failed} gagal.`
          : "";
        if (existingDataset?.status === "PROCESSING") {
          const recovery = statusResult?.recovery;
          if (recovery?.status === "RESUMABLE" && recovery?.retryAllowed === true) {
            setUploadStatusMessage(`Dataset ${existingDataset.id} dapat dilanjutkan.${batchProgressMessage} Sistem memakai ID upload yang sama dan melewati batch yang sudah selesai.`);
          } else {
            setUploadStatusMessage(`Dataset ${existingDataset.id} masih diproses oleh worker aktif.${batchProgressMessage} Tunggu sebelum mencoba lagi.`);
            return;
          }
        }
          if (existingDataset?.status === "UNKNOWN") {
            const observed = statusResult?.recovery?.observed;
            const observedSummary = observed
              ? ` Teramati ${observed.products} Product, ${observed.reviews} Review, dan ${observed.sales} Sales.`
              : "";
            setUploadStatusMessage(`Hasil upload belum dapat dipastikan dan memerlukan pemeriksaan operator. Jangan kirim ulang.${observedSummary}`);
            return;
          }
        if (["PROCESSED", "PARTIAL", "FAILED"].includes(existingDataset?.status)) {
          const summary = `Hasil upload sebelumnya: ${existingDataset.status}. Diterima ${existingDataset.rowsAccepted}; ditolak/dilewati ${existingDataset.rowsRejected}. Dataset ID: ${existingDataset.id}.`;
          if (existingDataset.status === "FAILED") setErrorMessage(summary);
          else setSuccessMessage(summary);
          setCompletedAttemptKey(attemptKey);
          setFile(null);
          setDataThroughDate("");
          return;
        }
        throw new Error("Status Dataset tidak dikenali; upload tidak dikirim ulang.");
      }
      if (statusResponse.status !== 404) {
        throw new Error("Status percobaan upload belum dapat diperiksa. Periksa status sebelum mengunggah ulang.");
      }

      const formData = new FormData();
      formData.append("file", file);
      formData.append("datasetType", datasetType);
      formData.append("uploadId", uploadId);
      if (datasetType === "SALES" && dataThroughDate.trim()) {
        formData.append("dataThroughDate", dataThroughDate.trim());
      }

      const res = await fetch("/api/upload-dataset", {
        method: "POST",
        body: formData,
      });

      const result = await res.json();
      if (!res.ok) {
        if (res.status === 409) setCompletedAttemptKey(attemptKey);
        const duplicateRows = result?.validation?.duplicateSalesRows;
        const duplicateDetail = Array.isArray(duplicateRows) && duplicateRows.length
          ? ` Baris CSV yang terduplikasi: ${duplicateRows.join(", ")}.`
          : "";
        throw new Error(`${result?.error || "Upload gagal"}${duplicateDetail}`);
      }
      if (result?.dataset?.status === "UNKNOWN") {
        setUploadStatusMessage(`Hasil upload belum dapat dipastikan dan memerlukan pemeriksaan operator. Jangan kirim ulang. Dataset ID: ${result.dataset.id}.`);
        return;
      }
      if (result?.dataset?.status === "PROCESSING") {
        const resumable = result?.recovery?.status === "RESUMABLE" && result?.recovery?.retryAllowed === true;
        const batchProgress = result?.batches;
        const batchProgressMessage = batchProgress
          ? ` ${batchProgress.completed}/${batchProgress.total} batch selesai; ${batchProgress.pending} tertunda, ${batchProgress.processing} aktif, ${batchProgress.failed} gagal.`
          : "";
        setUploadStatusMessage(resumable
          ? `Sebagian batch belum selesai.${batchProgressMessage} Kirim ulang file yang sama untuk melanjutkan batch tertunda; batch selesai akan dilewati. Dataset ID: ${result.dataset.id}.`
          : `Status upload belum final dan masih diproses.${batchProgressMessage} Periksa status sebelum mencoba lagi. Dataset ID: ${result.dataset.id}.`);
        return;
      }
      if (result?.dataset?.status === "FAILED") {
        setErrorMessage(`${result.message || "Upload gagal diproses"}. Dataset ID: ${result.dataset.id}.`);
        setCompletedAttemptKey(attemptKey);
        setFile(null);
        setDataThroughDate("");
        return;
      }
      const reviewPersistence = result?.reviewPersistence;
      if (datasetType === "REVIEW" && reviewPersistence) {
        const skippedWithoutPersistenceFailure = Math.max(
          0,
          Number(result.skipped ?? 0) - Number(reviewPersistence.failed ?? 0),
        );
        const reviewSummary = formatReviewUploadNotification(
          file.name,
          {
            created: Number(reviewPersistence.created ?? 0),
            matched: Number(reviewPersistence.matched ?? 0),
            failed: Number(reviewPersistence.failed ?? 0),
          },
          skippedWithoutPersistenceFailure,
        );
        setSuccessMessage(`${result?.dataset?.status === "PARTIAL" ? "Dataset disimpan sebagian. " : ""}${reviewSummary} Dataset ID: ${result?.dataset?.id || "tidak tersedia"}.`);
      } else {
        setSuccessMessage(`${result?.dataset?.status === "PARTIAL" ? "Dataset disimpan sebagian" : "Data dataset berhasil disimpan 🎉"} Dataset ID: ${result?.dataset?.id || "tidak tersedia"}.`);
      }
      const keywordPipeline = result?.keywordPipeline;
      const aiPipeline = result?.aiPipeline;
      const productResults = Array.isArray(aiPipeline?.results) ? aiPipeline.results : [];
      const dailySuccess = productResults.filter((item: { daily?: string }) => item.daily === "success").length;
      const weeklySuccess = productResults.filter((item: { weekly?: string }) => item.weekly === "success").length;
      const insightSuccess = productResults.filter((item: { insight?: string }) => item.insight === "success").length;
      const keywordMessage = keywordPipeline
        ? `Keyword ${keywordPipeline.success}/${keywordPipeline.total} berhasil`
        : "Keyword tidak dilaporkan";
      const aiMessage = aiPipeline
        ? `Forecast harian ${dailySuccess}/${aiPipeline.total}, mingguan ${weeklySuccess}/${aiPipeline.total}, Insight ${insightSuccess}/${aiPipeline.total}`
        : "Forecast dan Insight tidak dilaporkan";
      setUploadStatusMessage(`Status Dataset ${result?.dataset?.status ?? "tidak diketahui"} hanya menunjukkan hasil penyimpanan dataset. ${keywordMessage}; ${aiMessage}.`);
      if (Array.isArray(result?.validation?.duplicateSalesRows) && result.validation.duplicateSalesRows.length) {
        setSuccessMessage((current) => `${current} Baris Sales duplikat yang dilewati: ${result.validation.duplicateSalesRows.join(", ")}.`);
      }
      setCompletedAttemptKey(attemptKey);

      setFile(null);
      setDataThroughDate("");

      // ── KIRIM EVENT KE TOPBAR ──────────────────────────────────────────────
      window.dispatchEvent(new Event("notifications-updated"));

      // Refresh & redirect otomatis ke dashboard kerja
      setTimeout(() => {
        router.push("/dashboard");
        router.refresh();
      }, 1000);
    } catch (cause) {
      setErrorMessage(cause instanceof Error
        ? `${cause.message}. Periksa status percobaan sebelum mengirim ulang.`
        : "Gagal memproses berkas dataset. Periksa status percobaan sebelum mengirim ulang.");
    } finally {
      setLoading(false);
    }
  };

  const startNewUploadAttempt = () => {
    if (!completedAttemptKey) return;
    try { sessionStorage.removeItem(`mf02-upload-attempt:${completedAttemptKey}`); } catch { /* no persisted browser state */ }
    setCompletedAttemptKey("");
    setErrorMessage("");
    setSuccessMessage("");
    setDataThroughDate("");
    setUploadStatusMessage(file
      ? "ID percobaan direset. Klik tombol upload untuk membuat Dataset baru secara sengaja."
      : "Pilih file lagi untuk membuat Dataset baru secara sengaja.");
  };

  return (
    <main className="min-h-screen bg-background font-sans text-foreground antialiased flex flex-col justify-center px-4 py-12 sm:px-6 lg:px-8">
      {/* Batas Kontainer Utama */}
      <div className="mx-auto w-full max-w-xl">
        {/* Navigasi Kembali */}
        <Link
          href="/dashboard"
          className="inline-flex items-center gap-2 text-xs font-bold text-muted hover:text-primary transition mb-6"
        >
          <ArrowLeft size={14} />
          Kembali ke Dasbor
        </Link>

        {/* Judul Utama */}
        <div className="mb-8 text-left">
          <h1 className="text-2xl font-black tracking-tight text-foreground sm:text-3xl">
            Unggah Berkas Dataset
          </h1>
          <p className="mt-1.5 text-xs text-muted leading-relaxed">
            Dataset akan divalidasi dan disimpan sesuai jenisnya. Hasil keyword,
            forecasting, dan Insight ditampilkan terpisah dari status penyimpanan.
          </p>
        </div>

        <label className="mb-4 block text-left text-xs font-semibold text-muted">
          Jenis dataset
          <select
            value={datasetType}
            onChange={(event) => {
              const nextType = event.target.value as "REVIEW" | "SALES";
              setDatasetType(nextType);
              if (nextType === "REVIEW") setDataThroughDate("");
            }}
            className="mt-2 block h-10 w-full rounded-xl border border-border bg-card px-3 text-sm text-foreground"
          >
            <option value="REVIEW">Ulasan pelanggan</option>
            <option value="SALES">Penjualan historis</option>
          </select>
          <span className="mt-1 block font-normal">Unggah satu jenis data per dataset. Hubungan review dan sales dibuat terpisah melalui pemetaan tervalidasi.</span>
        </label>

        {datasetType === "SALES" && (
          <label className="mb-4 block text-left text-xs font-semibold text-muted">
            Data tersedia sampai tanggal
            <input
              type="date"
              aria-label="Data tersedia sampai tanggal"
              value={dataThroughDate}
              max={new Date().toISOString().slice(0, 10)}
              onChange={(event) => setDataThroughDate(event.target.value)}
              className="mt-2 block h-10 w-full rounded-xl border border-border bg-card px-3 text-sm text-foreground"
            />
            <span className="mt-1 block font-normal leading-relaxed">
              Isi tanggal terakhir yang datanya sudah lengkap, termasuk hari tanpa transaksi. Jika tidak yakin, kosongkan agar sistem menggunakan tanggal transaksi terakhir.
            </span>
          </label>
        )}

        {/* Area Kotak Dropzone Interaktif */}
        <div
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const droppedFile = e.dataTransfer.files[0];
            if (droppedFile) handleFileChange(droppedFile);
          }}
          className={`group relative cursor-pointer border-2 border-dashed rounded-2xl p-10 text-center transition-all duration-300 ${
            dragging
              ? "bg-primary/10 border-primary shadow-inner"
              : file
                ? "bg-secondary/10 border-secondary/60 shadow-sm"
                : "glass border-border hover:bg-card hover:border-primary/40"
          }`}
        >
          {/* Sembunyikan elemen input asli */}
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv"
            className="hidden"
            onChange={(e) => {
              const selectedFile = e.target.files?.[0];
              if (selectedFile) handleFileChange(selectedFile);
            }}
          />

          {/* Render Ikon Dinamis */}
          <div className="mx-auto w-12 h-12 rounded-xl flex items-center justify-center border transition-transform duration-300 group-hover:scale-105 mb-4 bg-card border-border">
            {file ? (
              <FileSpreadsheet className="text-secondary" size={22} />
            ) : (
              <UploadCloud
                className="text-muted group-hover:text-primary"
                size={22}
              />
            )}
          </div>

          <div className="space-y-1">
            <p className="text-sm font-bold text-foreground">
              {file ? file.name : "Seret & jatuhkan berkas di sini"}
            </p>
            <p className="text-xs text-muted font-medium">
              {file
                ? `Ukuran kapasitas dokumen: ${(file.size / 1024).toFixed(1)} KB`
                : "Mendukung berkas .CSV (Maksimal 5MB)"}
            </p>
          </div>
        </div>

        {/* Manajemen Banner Pesan Dinamis */}
        <div className="mt-4 min-h-[40px]">
          {errorMessage && (
            <div className="flex items-start gap-2 rounded-xl border border-danger/20 bg-danger/10 px-4 py-3 text-xs font-semibold text-danger animate-fadeIn">
              <AlertCircle size={15} className="mt-0.5 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {successMessage && (
            <div className="flex items-start gap-2 rounded-xl border border-secondary/20 bg-secondary/10 px-4 py-3 text-xs font-semibold text-secondary animate-fadeIn">
              <CheckCircle2 size={15} className="mt-0.5 shrink-0" />
              <span>{successMessage}</span>
            </div>
          )}
          {uploadStatusMessage && (
            <div role="status" className="mt-2 rounded-xl border border-primary/20 bg-primary/10 px-4 py-3 text-xs font-semibold text-foreground animate-fadeIn">
              {uploadStatusMessage}
            </div>
          )}
          {completedAttemptKey && (
            <button type="button" onClick={startNewUploadAttempt} className="mt-2 text-xs font-semibold text-primary underline underline-offset-2">
              Unggah sebagai Dataset baru secara sengaja
            </button>
          )}
        </div>

        {/* Tombol Eksekusi Upload */}
        <Button
          onClick={handleUpload}
          disabled={loading || sessionStatus !== "authenticated" || !userId}
          className="w-full h-11 bg-primary hover:bg-primary/80 text-background font-bold text-xs rounded-xl shadow-lg shadow-primary/20 transition-all focus:outline-none focus:ring-4 focus:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50 mt-2"
        >
          {loading ? (
            <>
              <Loader2 className="animate-spin" size={14} />
              Memproses Analisis AI...
            </>
          ) : (
            "Mulai Analisis Dataset"
          )}
        </Button>

        {/* Petunjuk Tambahan Skema Kolom - Versi Template Eksplisit */}
        <div className="mt-8 pt-6 border-t border-border text-left">
          <div className="mb-4">
            <h4 className="text-[11px] font-bold text-muted uppercase tracking-wider">
              Format Dataset yang Didukung
            </h4>
            <p className="mt-1 text-xs text-muted leading-relaxed font-medium">
              Setiap dataset memuat ulasan atau penjualan. Sistem tidak
              menghubungkan produk berdasarkan nama. Header kolom tidak peka
              huruf besar/kecil. Gunakan external_product_key atau sku untuk
              mengelompokkan baris dalam satu dataset; tanpa kunci, setiap baris
              menjadi Product terpisah dan nama hanya menjadi label.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/* Kartu 1: Data Ulasan */}
            <div className="glass-card border border-border p-4">
              <p className="text-[10px] font-bold uppercase tracking-wider text-primary mb-2">
                📝 Data Ulasan (Review)
              </p>
              <p className="text-[10px] text-muted mb-3">
                Untuk analisis sentimen & distribusi.
              </p>
              <div className="bg-card p-3 rounded-lg border border-border">
                <p className="text-[11px] font-mono text-foreground">
                  <span className="text-primary">review_text</span>, rating,
                  review_date
                </p>
              </div>
              <div className="mt-3 space-y-1.5">
                <p className="text-[10px] text-muted flex items-center gap-1.5">
                  <span className="text-primary">*</span> review_text: Teks
                  ulasan pelanggan (wajib)
                </p>
                <p className="text-[10px] text-muted flex items-center gap-1.5">
                  <span className="text-secondary">•</span> rating: Nilai 1-5
                  (wajib)
                </p>
                <p className="text-[10px] text-muted flex items-center gap-1.5">
                  <span className="text-secondary">•</span> review_date: Tanggal
                  ulasan (wajib)
                </p>
              </div>
            </div>

            {/* Kartu 2: Data Penjualan */}
            <div className="glass-card border border-border p-4">
              <p className="text-[10px] font-bold uppercase tracking-wider text-primary mb-2">
                📊 Data Penjualan (Sales)
              </p>
              <p className="text-[10px] text-muted mb-3">
                Untuk prediksi permintaan & tren.
              </p>
              <div className="bg-card p-3 rounded-lg border border-border">
                <p className="text-[11px] font-mono text-foreground">
                  product, date, <span className="text-primary">quantity</span>,
                  unit_price
                </p>
              </div>
              <div className="mt-3 space-y-1.5">
                <p className="text-[10px] text-muted flex items-center gap-1.5">
                  <span className="text-primary">*</span> quantity: Jumlah
                  barang terjual (wajib)
                </p>
                <p className="text-[10px] text-muted flex items-center gap-1.5">
                  <span className="text-secondary">•</span> product: Nama produk
                  (opsional, jika kosong akan dibuat otomatis)
                </p>
                <p className="text-[10px] text-muted flex items-center gap-1.5">
                  <span className="text-secondary">•</span> date: Tanggal
                  transaksi (wajib)
                </p>
                <p className="text-[10px] text-muted flex items-center gap-1.5">
                  <span className="text-secondary">•</span> unit_price: Harga
                  per unit (opsional)
                </p>
              </div>
            </div>
          </div>

          <div className="mt-4 glass-card border border-border p-3.5">
            <p className="text-[10px] text-muted flex items-center gap-2">
              <Info size={13} className="text-tertiary shrink-0" />
              Unggah ulasan dan penjualan sebagai dua dataset terpisah. Jika
              keduanya perlu dianalisis bersama, buat ProductMapping dan
              validasi hubungan produknya secara eksplisit.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}
