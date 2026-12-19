# MF-04.2 — Data Coverage Watermark Implementation Report

## 1. Ringkasan dan Tujuan

MF-04.2 menambahkan watermark cakupan data (`Dataset.dataThroughDate`) agar sistem dapat membedakan **tanggal transaksi terakhir** dari **tanggal data lengkap terakhir**. Sebelum perubahan ini, histori harian berakhir pada transaksi terakhir sehingga hari-hari setelah transaksi terakhir yang sebenarnya sudah tercakup dataset tidak dapat dibedakan dari hari yang datanya belum tersedia.

Ruang lingkup yang diimplementasikan:

- Kolom opsional `Dataset.dataThroughDate` bertipe `DATE` dan nullable.
- Input opsional watermark pada upload CSV `SALES` beserta validasi, otorisasi historical import, provenance, dan retry idempotency.
- Integrasi watermark ke histori forecasting harian/mingguan, saved forecast context, adaptive selection fingerprint, dan dukungan opsional preprocessing backtesting.
- Metadata API aditif untuk membedakan `lastTransactionDate` dan `dataThroughDate` tanpa mengubah arti `lastActualDate`.
- Tampilan upload, dashboard, dan halaman forecast untuk input/penampilan status coverage.
- Regression test Node/Python dan verifikasi migrasi pada PostgreSQL disposable.

Di luar lingkup dan tidak dimulai: MF-04.3–MF-04.6, perubahan data produksi/main DB, serta perubahan artefak Phase 36 atau dataset.

## 2. Keputusan yang Diimplementasikan

- **Lokasi penyimpanan:** `Dataset.dataThroughDate`, bukan level `Product` atau `Sales`, karena setiap Product dimiliki satu Dataset, satu upload membuat satu Dataset/upload run, re-upload membuat Dataset baru, dan coverage melekat pada dataset pengguna.
- **Sumber nilai:** input opsional pengguna pada upload CSV `SALES`. Field multipart opsional `dataThroughDate` dengan format ketat `YYYY-MM-DD`; nilai kosong/tidak dikirim disimpan `NULL`.
- **Kompatibilitas legacy:** Dataset lama tetap `NULL`, tanpa default dan tanpa backfill. Forecasting memakai tanggal transaksi terakhir bila watermark `NULL`.
- **Tanggal operasional:** upload operasional menolak watermark yang melebihi tanggal UTC hari ini.
- **Historical import:** watermark melebihi tanggal UTC hari ini hanya diterima dengan otorisasi internal yang sudah ada melalui header `x-internal-api-secret` yang dibandingkan constant-time dengan `INTERNAL_API_SECRET`. Tidak ada role baru dan user biasa tidak dapat mengaktifkannya hanya melalui parameter request.
- **Provenance:** watermark non-null menyimpan `sourceMetadata.dataThroughDateProvenance` bernilai `operational_upload` atau `historical_import`.
- **Retry idempotency:** retry dengan `uploadId` yang sama wajib memiliki watermark identik. Perbedaan nilai, termasuk `NULL` vs non-`NULL`, ditolak HTTP `409` dengan kode `UPLOAD_PLAN_WATERMARK_MISMATCH`. `uploadId` baru membuat Dataset baru.
- **Tipe dataset:** watermark hanya berlaku untuk `SALES`; upload `REVIEW` tidak terpengaruh dan tidak menyimpan watermark.
- **Kalender harian:** histori dimulai dari tanggal transaksi valid pertama, berakhir pada `dataThroughDate` bila ada atau tanggal transaksi terakhir bila `NULL`, dan zero-fill hanya di dalam rentang coverage tersebut.
- **Kalender mingguan:** tetap ISO Senin–Minggu dan secara default membuang minggu parsial di tepi. Watermark hari Minggu menutup minggu terakhir sebagai minggu penuh; watermark hari tengah minggu membuat minggu parsial terakhir dibuang.
- **Kontrak API:** field aditif `lastTransactionDate` dan `dataThroughDate`; `lastActualDate` dipertahankan dengan arti tanggal aktual/transaksi terakhir.

## 3. Perubahan Skema dan Migrasi

- `prisma/schema.prisma`: menambahkan `dataThroughDate DateTime? @db.Date` pada model `Dataset`.
- `prisma/migrations/20261219000000_add_dataset_data_through_date/migration.sql`:

```sql
BEGIN;

ALTER TABLE "Dataset"
  ADD COLUMN "dataThroughDate" DATE;

COMMIT;
```

Migrasi bersifat aditif, nullable, tanpa default, tanpa backfill, dan tidak mengubah baris yang sudah ada. Prisma Client telah diregenerasi agar mengenali field tersebut.

## 4. Upload API dan Aturan Validasi

Perubahan utama pada `app/api/upload-dataset/route.ts` dan helper murni `lib/sales-upload-validation.mjs`:

- Helper baru: `parseDataThroughDate`, `formatUtcDateOnly`, `validateDataThroughDate`, `dataThroughDateMatches`.
- Format tanggal harus `YYYY-MM-DD` valid; format ambigu seperti `2026/12/19`, tanggal tidak valid, atau nilai non-string ditolak `400` dengan kode `DATA_THROUGH_DATE_INVALID`.
- Batas bawah adalah tanggal transaksi valid terakhir yang diterima dari CSV. Watermark lebih awal ditolak `400` dengan kode `DATA_THROUGH_DATE_BEFORE_LATEST_TRANSACTION`.
- Watermark lebih besar dari tanggal UTC hari ini tanpa otorisasi ditolak `403` dengan kode `HISTORICAL_IMPORT_UNAUTHORIZED`; dengan secret internal yang cocok diterima dan dicatat sebagai `historical_import`.
- Saat Dataset dibuat, nilai `dataThroughDate` dan provenance disimpan; bila watermark kosong, perilaku lama tidak berubah.
- Query recovery upload run menyertakan `dataThroughDate`; retry dengan watermark berbeda ditolak `409` `UPLOAD_PLAN_WATERMARK_MISMATCH` sebelum melanjutkan batch.
- Response upload menyertakan `dataset.dataThroughDate` secara aditif pada jalur selesai dan retry selesai.
- Upload `REVIEW` mengabaikan field watermark dan tidak menyimpannya.

## 5. UI Upload, Dashboard, dan Forecast

- `app/dashboard/upload/page.tsx`:
  - Input tanggal opsional `Data tersedia sampai tanggal` hanya dirender untuk `SALES`.
  - Tipe input `date`, batas `max` tanggal UTC hari ini, validasi client untuk format dan future date.
  - Nilai dikirim sebagai field multipart `dataThroughDate` hanya bila `SALES` dan terisi.
  - `attemptKey` retry menyertakan watermark sehingga retry file yang sama dengan watermark sama memakai `uploadId` yang sama, sedangkan perubahan watermark menjadi percobaan upload baru.
  - State watermark direset saat ganti tipe ke REVIEW, selesai upload, dan reset percobaan.
- `app/dashboard/forecast/page.tsx` dan `app/dashboard/page.tsx`:
  - Mengonsumsi field aditif `lastTransactionDate` dan `dataThroughDate`.
  - Menampilkan `Transaksi terakhir` dan `Data tersedia sampai`; bila watermark `NULL` ditampilkan `Belum ditentukan`.
  - `lastActualDate` tetap digunakan untuk tampilan umur/transaksi terakhir.

## 6. Integrasi Forecasting Harian dan Mingguan

Perubahan pada `ai-service/app/services/forecasting_v2/`:

- `prediction_repository.py`:
  - `get_daily_sales_history(db, product_id, data_through_date=None)` menerima watermark opsional.
  - `prepare_daily_history(df, data_through_date=None)` menormalisasi watermark ke tanggal UTC date-only, memvalidasi watermark tidak lebih awal dari transaksi terakhir, memperpanjang kalender sampai watermark, dan tetap mengembalikan DataFrame kosong bila tidak ada transaksi valid.
  - `aggregate_weekly_history` memakai kalender harian hasil watermark; aturan default membuang minggu parsial awal/akhir, dengan dukungan opt-in partial weeks untuk kompatibilitas.
- `forecast_service.py`:
  - Query Product+Dataset memilih `d."dataThroughDate"` dan meneruskannya ke `get_daily_sales_history`.
  - Origin forecast dan tanggal forecast mengikuti tanggal terakhir histori hasil coverage.
  - `resolve_selection` menerima `dates=history["ds"]`.
- `saved_forecast_context.py`:
  - Query prediksi menyertakan `Dataset.dataThroughDate` melalui join Product/Dataset, lalu memakai watermark yang sama untuk histori baseline growth.
  - Akses field memakai `.get` aman untuk menjaga kompatibilitas fake/legacy row.
- `adaptive_selection/selection_service.py`:
  - `_data_fingerprint(history, dates=None)` memasukkan tanggal observasi sehingga penambahan hari zero-fill akibat watermark mengubah fingerprint.
  - `resolve_selection(..., dates=None)` menyimpan/menggunakan fingerprint pada `dataVersion`; baris legacy dengan `dataVersion = NULL` tetap mengikuti logika evaluasi lama.
- `backtesting/preprocessing.py`:
  - `prepare_daily_data` menerima watermark opsional (single value atau mapping per product) dan tetap kompatibel dengan pemanggilan tanpa watermark.

## 7. Metadata API Aditif

- `app/api/predictions/[productId]/route.ts`:
  - Query produk menyertakan `dataset.dataThroughDate`.
  - Response mempertahankan `lastActualDate` dan menambahkan `lastTransactionDate` serta `dataThroughDate` (`YYYY-MM-DD` atau `null`).
- `app/api/datasets/[datasetId]/route.ts`:
  - Select dan response dataset menyertakan `dataThroughDate` (`YYYY-MM-DD` atau `null`) tanpa menghapus field lama.
- Response upload juga menyertakan `dataset.dataThroughDate` secara aditif.

## 8. Penanganan Error dan Provenance

Kode error baru/terkait:

| Kondisi | HTTP | Kode |
| --- | --- | --- |
| Format watermark tidak valid / tipe salah | 400 | `DATA_THROUGH_DATE_INVALID` |
| Watermark lebih awal dari transaksi valid terakhir | 400 | `DATA_THROUGH_DATE_BEFORE_LATEST_TRANSACTION` |
| Watermark future tanpa secret internal yang cocok | 403 | `HISTORICAL_IMPORT_UNAUTHORIZED` |
| Retry `uploadId` dengan watermark berbeda (termasuk NULL vs non-NULL) | 409 | `UPLOAD_PLAN_WATERMARK_MISMATCH` |
| Watermark lebih awal saat membangun histori Python | ValueError validasi | pesan validasi `dataThroughDate` |

Provenance disimpan pada `Dataset.sourceMetadata.dataThroughDateProvenance`:

- `operational_upload`: watermark valid dan tidak melebihi tanggal UTC hari ini.
- `historical_import`: watermark future yang diotorisasi dengan secret internal.

## 9. Perubahan File

File yang terkait langsung dengan MF-04.2:

- `prisma/schema.prisma`
- `prisma/migrations/20261219000000_add_dataset_data_through_date/migration.sql`
- `lib/sales-upload-validation.mjs`
- `app/api/upload-dataset/route.ts`
- `app/dashboard/upload/page.tsx`
- `ai-service/app/services/forecasting_v2/prediction_repository.py`
- `ai-service/app/services/forecasting_v2/forecast_service.py`
- `ai-service/app/services/forecasting_v2/saved_forecast_context.py`
- `ai-service/app/services/forecasting_v2/adaptive_selection/selection_service.py`
- `ai-service/app/services/backtesting/preprocessing.py`
- `app/api/predictions/[productId]/route.ts`
- `app/api/datasets/[datasetId]/route.ts`
- `app/dashboard/forecast/page.tsx`
- `app/dashboard/page.tsx`
- `script/tests/sales-upload-validation.test.mjs`
- `script/tests/review-upload-route-p0.test.mjs`
- `script/tests/mf04-data-coverage-watermark.test.mjs` (baru)
- `ai-service/app/tests/test_data_coverage_watermark.py` (baru)
- `ai-service/app/tests/test_prediction_writer_compatibility.py` (penyesuaian substring pencarian call signature)
- `docs/mf04-2-data-coverage-watermark.md` (laporan ini)

Catatan: working branch juga memuat perubahan MF-04 P0–P3 yang sudah ada sebelumnya pada working tree dan tidak di-reset/diubah di luar kebutuhan MF-04.2. File untracked audit lain di working tree tidak disentuh.

## 10. Regression Test yang Ditambahkan

### Node

- Helper validation:
  - `dataThroughDate` opsional (`null`, `""`), format ketat, tanggal invalid, tanggal hari ini operasional, sebelum transaksi terakhir, future memerlukan otorisasi, perbandingan retry `NULL` vs non-`NULL`.
- Upload route:
  - SALES menyimpan watermark valid + provenance operasional.
  - SALES menolak format invalid dan watermark sebelum transaksi terakhir tanpa membuat Dataset.
  - SALES future ditolak tanpa secret, ditolak dengan secret salah, diterima dengan secret benar + provenance `historical_import`.
  - Retry uploadId sama dengan watermark sama sukses; watermark beda/omitted/non-null vs null ditolak `409`.
  - uploadId baru membuat Dataset baru dengan watermark masing-masing.
  - REVIEW dengan watermark (termasuk future) tetap sukses dan tidak menyimpan watermark.
- Metadata/UI/migrasi:
  - Predictions API membedakan `lastActualDate`, `lastTransactionDate`, `dataThroughDate`, dan tetap kompatibel saat `NULL`.
  - Dataset status API mengembalikan `dataThroughDate` atau `null` tanpa menghapus field lama.
  - UI upload hanya menampilkan/mengirim watermark untuk SALES.
  - Dashboard/forecast menampilkan transaksi terakhir dan coverage termasuk status `Belum ditentukan`.
  - Migrasi bersifat aditif nullable DATE tanpa backfill dan sesuai schema Prisma.

### Python

`ai-service/app/tests/test_data_coverage_watermark.py` mencakup:

- Watermark setelah transaksi terakhir melakukan zero-fill sampai coverage.
- Watermark sama dengan transaksi terakhir identik dengan fallback NULL.
- Watermark sebelum transaksi terakhir memunculkan error validasi.
- Watermark NULL mempertahankan perilaku legacy.
- Normalisasi timezone ke tanggal UTC date-only.
- Watermark hari Minggu menutup minggu ISO terakhir.
- Watermark hari Rabu membuang minggu parsial terakhir.
- Tidak ada transaksi valid → tidak membuat seri all-zero dari watermark.
- `get_daily_sales_history` menerapkan watermark.
- Saved forecast context memakai watermark yang sama untuk growth harian dan mingguan.
- Origin forecast mengikuti tanggal coverage.
- Fingerprint selection berubah ketika tanggal observasi/zero-fill berubah.
- `forecast_service` meneruskan `dataThroughDate` Dataset ke history dan selection.
- Preprocessing backtesting menerima watermark opsional.

## 11. Verifikasi yang Dijalankan

### Node tests

Perintah:

```powershell
node --test script/tests/mf04-data-coverage-watermark.test.mjs script/tests/sales-upload-validation.test.mjs script/tests/review-upload-route-p0.test.mjs script/tests/review-upload-regression.test.mjs script/tests/review-upload-input-validation.test.mjs script/tests/review-upload-persistence.test.mjs script/tests/dataset-upload-lifecycle.test.mjs script/tests/upload-batch-ledger.test.mjs script/tests/upload-batch-advancement.test.mjs script/tests/upload-ai-pipeline.test.mjs script/tests/forecast-selection-view.test.mjs script/tests/mf02-mf04-migration-column-ownership.test.mjs script/tests/upload-batch-sentiment-schema.test.mjs
```

Hasil: **109 passed, 0 failed**.

Preflight tambahan terkait privileges/keamanan:

```powershell
node --test script/tests/database-preflight-privileges-mf02-worker.test.mjs script/tests/database-preflight-privileges.test.mjs script/tests/mf02-test-safety.test.mjs script/tests/mf04-prediction-frequency-migration.test.mjs
```

Hasil: **178 passed, 1 failed**. Satu-satunya kegagalan berasal dari `script/tests/database-preflight-privileges.test.mjs` yang mengimpor `script/e2e/database-preflight.mjs`; file tersebut tidak ada di worktree baseline dan tidak terkait MF-04.2. Seluruh test worker privilege, `mf02-test-safety`, dan migrasi MF-04 pada grup tersebut lulus.

### Python tests

Perintah:

```powershell
$env:PYTHONPATH='.'
$env:AI_DATABASE_URL='postgresql://test:test@127.0.0.1:5432/nusantarainsight_ai_test'
python -m pytest -q app/tests/test_data_coverage_watermark.py app/tests/test_prediction_writer_compatibility.py app/tests/test_weekly_periods.py app/tests/test_saved_forecast_context.py app/tests/test_selection_service.py app/tests/test_forecasting_robustness.py app/tests/test_forecast_confidence.py app/tests/test_demand_decimal_persistence.py app/tests/test_adaptive_validation.py app/tests/test_independent_evaluation.py tests/forecasting_v2/test_prediction_repository.py tests/forecasting_v2/test_forecast_service.py tests/forecasting_v2/test_forecast_engine.py tests/forecasting_v2/test_policy.py tests/forecasting_v2/test_selection_service_registry.py tests/forecasting_v2/test_model_runner.py tests/backtesting/test_validation_selection.py tests/backtesting/test_backtest_engine.py tests/backtesting/test_holdout_backtest_engine.py tests/backtesting/test_metrics_regression.py tests/backtesting/test_model_formula_regression.py tests/backtesting/test_temporal_split.py
```

Hasil: **184 passed, 36 subtests passed, 6 warnings, 0 failed**. Warning berasal dari pandas/statsmodels yang sudah ada dan bukan kegagalan.

### Lint, TypeScript, dan Prisma

```powershell
npx --no-install eslint app/api/upload-dataset/route.ts app/dashboard/upload/page.tsx app/api/predictions/[productId]/route.ts app/api/datasets/[datasetId]/route.ts app/dashboard/forecast/page.tsx app/dashboard/page.tsx lib/sales-upload-validation.mjs script/tests/mf04-data-coverage-watermark.test.mjs script/tests/review-upload-route-p0.test.mjs script/tests/sales-upload-validation.test.mjs
npx --no-install tsc --noEmit
npx --no-install prisma validate
```

Hasil:

- ESLint: **0 error**, 1 warning yang sudah ada pada `app/dashboard/page.tsx` (`react-hooks/exhaustive-deps` untuk `selectedContext`).
- `tsc --noEmit`: **exit code 0**.
- `prisma validate`: **schema valid**.
- `prisma generate`: berhasil dijalankan sebelumnya pada branch ini.

### Verifikasi Migrasi PostgreSQL Disposable

Dijalankan hanya pada cluster PostgreSQL disposable baru di `127.0.0.1:5433` (bukan port/main DB `5432`), lalu cluster dihentikan dan dihapus kembali:

1. `initdb` cluster sementara dan start pada port `5433`.
2. Membuat role disposable `nusantara_mf04_pgtest` dan database `nusantarainsight_ai_mf04_pgtest_mf042mig`.
3. `npx --no-install prisma migrate deploy`: **50 migration berhasil diterapkan**, termasuk `20261219000000_add_dataset_data_through_date`.
4. Query katalog: `Dataset.dataThroughDate` bertipe `date`, `is_nullable = YES`, tanpa default; record `_prisma_migrations` untuk migrasi baru tercatat `finished = t`, `active = t`.
5. Prisma Client terhadap DB disposable berhasil membuat Dataset tanpa watermark (`null`) dan dengan watermark `2026-12-18` + `sourceMetadata.dataThroughDateProvenance = operational_upload`, lalu membacanya kembali.
6. Simulasi baris lama: dua baris Dataset yang sudah ada tetap dipertahankan setelah kolom di-drop dan `migration.sql` diterapkan ulang; keduanya memperoleh `dataThroughDate = NULL` tanpa kehilangan baris.
7. Cluster disposable dihentikan (`fast stop`), direktori dan file sementara dihapus; tidak ada listener port `5433` tersisa. Database utama/produksi pada port `5432` tidak disentuh.

## 12. Risiko Sisa dan Acceptance Checklist

### Risiko sisa / catatan operasional

- Migrasi belum diterapkan ke main/production DB; rollout tetap merupakan langkah operasional terkontrol.
- UI normal membatasi watermark hingga tanggal UTC hari ini. Import future yang diotorisasi hanya melalui jalur API dengan secret internal; manajemen/rotasi secret tidak berubah pada task ini.
- Retry mismatch watermark divalidasi di alur upload run/ledger aplikasi; tidak ada constraint database tambahan di luar kolom `dataThroughDate` (sesuai keputusan menghindari perubahan skema berlebih).
- Script backtesting/CLI lama tidak diubah untuk otomatis membaca watermark Dataset; preprocessing sudah menerima parameter opsional bila caller menyediakannya.
- Satu test preflight legacy tidak dapat dijalankan karena modul `script/e2e/database-preflight.mjs` tidak tersedia di baseline worktree; tidak terkait perubahan MF-04.2.

### Acceptance checklist

- [x] `Dataset.dataThroughDate` nullable `DATE` ditambahkan secara aditif tanpa default/backfill.
- [x] Upload SALES menerima watermark opsional, memvalidasi format, batas transaksi terakhir, dan future date.
- [x] Future watermark hanya diterima dengan otorisasi internal dan provenance `historical_import` dicatat; operasional dicatat `operational_upload`.
- [x] Retry `uploadId` sama mewajibkan watermark identik; mismatch (termasuk NULL vs non-NULL) menghasilkan `409` `UPLOAD_PLAN_WATERMARK_MISMATCH`.
- [x] `uploadId` baru membuat Dataset baru; dataset legacy tetap `NULL`.
- [x] Upload `REVIEW` tidak terpengaruh watermark.
- [x] Histori harian forecasting memakai batas awal transaksi pertama dan akhir watermark/fallback, zero-fill hanya dalam coverage.
- [x] Watermark lebih awal dari transaksi terakhir ditolak dengan validasi.
- [x] Mingguan tetap ISO Senin–Minggu; partial edge weeks dibuang default; Minggu menutup minggu akhir, tengah minggu membuang partial final week.
- [x] Saved forecast context dan adaptive selection konsisten memakai watermark; fingerprint berubah saat tanggal zero-fill berubah; legacy `dataVersion = NULL` tetap kompatibel.
- [x] API predictions/datasets menambahkan metadata aditif dan UI membedakan transaksi terakhir vs coverage termasuk status belum ditentukan.
- [x] Regression tests Node/Python, ESLint, TypeScript, `prisma validate`, dan migrasi PostgreSQL disposable terverifikasi.
- [x] MF-04.3–MF-04.6 tidak dimulai.
