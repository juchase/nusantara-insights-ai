# MF04.7.3.6 — Dynamic Insight Generation Button Label

## Tujuan

Bedakan pembuatan Insight untuk konteks yang belum tersimpan dari regenerasi konteks yang sudah ada.

- Konteks aktif belum tersedia untuk kombinasi produk + frequency + scope + mapping: tombol menampilkan **Generate Insight**.
- Konteks yang sama sudah tersimpan: tombol menampilkan **Generate Ulang**.
- Saat request berlangsung: tombol menampilkan **Memproses...**.

Pemeriksaan menggunakan `getInsightContextKey`, sehingga identitas produk, frequency, scope, dan ProductMapping harus cocok. Tidak ada perubahan API, database, atau kontrak generation.

## Penerapan

Extract ZIP ke root repository dan overwrite file sesuai strukturnya. Jalankan:

```powershell
node --test script/tests/insight-generation-request.test.mjs script/tests/dashboard-insight-context.test.mjs
```

Lalu jalankan `npx tsc --noEmit`, restart Next.js, dan verifikasi tombol pada konteks baru serta konteks tersimpan.
