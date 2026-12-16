# Frontend demo integration patch

Patch ini menghubungkan halaman Forecast Next.js ke Forecasting V2 FastAPI tanpa mengubah endpoint forecasting legacy.

## File yang diganti / ditambahkan

1. `app/api/forecast/v2/[productId]/route.ts` — endpoint Next.js yang memvalidasi sesi dan kepemilikan produk sebelum meneruskan request ke FastAPI `/forecast/v2/{product_id}?frequency=D|W`.
2. `app/dashboard/forecast/page.tsx` — halaman Forecast menggunakan endpoint V2, menyediakan pilihan Daily/Weekly, menampilkan strategi/model/fallback, dan membaca prediksi tersimpan sesuai frequency.
3. `app/api/predictions/[productId]/route.ts` — menambahkan filter opsional `?freq=D|W`. Request lama tanpa parameter tetap mengembalikan perilaku sebelumnya.\n4. `app/dashboard/page.tsx` — dashboard utama mengambil Daily saja agar data Daily dan Weekly tidak tercampur dalam satu grafik.

## Penerapan

Ekstrak isi ZIP ini ke root repository Next.js dan izinkan file dengan path yang sama ditimpa. Tidak ada perubahan Prisma schema.

Pastikan environment server Next.js memiliki:
- `AI_SERVICE_URL=http://localhost:8000` (direkomendasikan, server-side)
- atau gunakan `NEXT_PUBLIC_API_BASE_URL` yang sudah ada di proyek.

Restart Next.js setelah mengubah environment.

## Validasi manual

1. Login dengan akun demo.
2. Buka `/dashboard/forecast`.
3. Pilih produk `06edb72f1e0c64b14c5b79353f7abea3`.
4. Pilih Daily, klik Generate Daily. Model yang diharapkan untuk produk uji: `sma`.
5. Pilih Weekly, klik Generate Weekly. Model yang diharapkan untuk produk uji: `tsb`.
6. Periksa kedua frequency masih tersimpan di tabel `Prediction`.

## Batasan yang diketahui

- Forecast V2 menyimpan `predictedSales` sebagai integer sesuai Prisma schema saat ini. Nilai desimal model dibulatkan pada penyimpanan.
- Grafik Weekly mengagregasikan histori sales ke label akhir minggu Senin agar sesuai dengan `resample("W-MON")` di FastAPI.
- Halaman dashboard utama masih menggunakan data Insight/KeywordSummary yang terpisah. Dataset import hanya mengisi Product, Sales, dan Review; sentiment pada review belum otomatis dianalisis oleh patch ini. Jalur analisis sentiment/insight perlu dijalankan sebagai langkah terpisah.
- ZIP frontend yang diberikan tidak menyertakan `package.json` maupun konfigurasi lockfile, sehingga build/lint tidak dapat dijalankan dari arsip ini. Jalankan build pada working copy proyek lokal.

## Phase 1B — Durable SALES Downstream Stage Worker

Upload SALES yang berhasil finalisasi sekarang membuat tiga `DatasetProcessingStage` durable secara atomik di transaksi finalization yang sama: `FORECAST` frequency `D`, `FORECAST` frequency `W`, dan `INSIGHT` frequency `D`. Upload route tidak lagi menunggu request Forecast/Insight; response melaporkan `aiPipeline.status = "queued"` dan field `downstreamStages` sampai worker menyelesaikan stage.

Insight Daily hanya dapat di-claim setelah Forecast Daily berstatus `COMPLETED`. Stage Insight dibuat dengan `nextAttemptAt = NULL`, lalu dilepas secara atomik di transaksi completion Forecast Daily yang sama; query claim juga memeriksa keberadaan Forecast Daily `COMPLETED`. Forecast Weekly tetap independen dari Forecast Daily.

### Menjalankan worker

Persistent stage worker yang sudah ada sekarang memproses `KEYWORD_SUMMARY`, `FORECAST`, dan `INSIGHT`:

```powershell
# lokal, bersama Next.js (dev-local menjalankan worker + Next.js)
npm run dev

# worker saja (misalnya proses terpisah di deployment)
npm run dev:worker

# atau langsung
node --env-file=.env script/keyword-summary-stage-worker.mjs
```

Environment yang dibutuhkan worker (sama dengan keyword worker sebelumnya):

- `DATABASE_URL` — PostgreSQL yang berisi tabel stage/attempt/outbox.
- `INTERNAL_API_SECRET` — secret header internal untuk FastAPI.
- `AI_SERVICE_URL` (opsional) atau `NEXT_PUBLIC_API_BASE_URL` (opsional); fallback `http://127.0.0.1:8000` (loopback/HTTPS sesuai validator internal).
- `KEYWORD_STAGE_POLL_INTERVAL_MS` (opsional, default 1000 ms).
- `KEYWORD_WORKER_DRAIN_TIMEOUT_MS` (opsional, default 75000 ms).

Worker memakai lease 5 menit, heartbeat 30 detik per request stage, retry otomatis attempt 1/2/3 dengan delay 60/300/900 detik, terminal `FAILED` pada attempt ke-4, recovery lease expired setelah restart, dan fencing token/attempt sehingga worker lama tidak dapat menulis ulang attempt baru. FastAPI harus berjalan terpisah dan melayani endpoint internal `/update-keyword-summary/{productId}`, `/forecast/v2/{productId}?frequency=D|W`, dan `/generate-insight/{productId}`.

### Status dan retry

- `Dataset.status` / `UploadRun.status` tetap hanya menunjukkan hasil persistensi upload (`PROCESSED`/`PARTIAL`), bukan status AI.
- `downstreamStages` pada response upload menunjukkan `stageId`, `stageType`, `frequency`, `productId`, dan `status` durable (`PENDING`/`PROCESSING`/`COMPLETED`/`FAILED`).
- Stage `FAILED` dapat di-retry manual melalui `POST /api/dataset-processing-stages/{stageId}/retry` dengan header `Idempotency-Key` UUID. Retry membuat `retryCycle` baru tanpa menghapus attempt historis.
- Timeout HTTP pada Forecast/Insight aman di-retry karena Forecast V2 mengganti prediction per frequency dengan advisory lock, dan Insight memakai `generationKey` serta `NotificationOutbox` idempoten.

Tidak ada migration database yang diperlukan untuk Phase 1B ini; semua state memakai model `DatasetProcessingStage`, `DatasetProcessingStageAttempt`, `DatasetProcessingStageRetryRequest`, dan enum yang sudah ada.
