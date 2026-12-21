
from datetime import timedelta

import numpy as np
import pandas as pd
from sqlalchemy import text
from uuid import uuid4


def get_daily_sales_history(
    db,
    product_id: str,
    data_through_date=None,
) -> pd.DataFrame:
    """
    Mengambil histori penjualan dan mengagregasikannya per tanggal.

    Tanggal tanpa transaksi akan diisi nol sampai data_through_date bila
    watermark coverage tersedia.
    """

    if not product_id or not product_id.strip():
        raise ValueError("product_id tidak boleh kosong.")

    query = text("""
        SELECT
            DATE("date") AS ds,
            SUM(quantity) AS y
        FROM "Sales"
        WHERE "productId" = :product_id
        GROUP BY DATE("date")
        ORDER BY DATE("date")
    """)

    rows = db.execute(
        query,
        {"product_id": product_id},
    ).fetchall()

    if not rows:
        return pd.DataFrame(columns=["ds", "y"])

    df = pd.DataFrame(rows, columns=["ds", "y"])

    return prepare_daily_history(df, data_through_date=data_through_date)


def _normalize_date_series(series: pd.Series) -> pd.Series:
    """Normalize timestamps to timezone-naive UTC calendar dates."""
    return (
        pd.to_datetime(series, errors="coerce", utc=True)
        .dt.tz_convert(None)
        .dt.normalize()
    )


def _normalize_date_value(value):
    if value is None:
        return None
    timestamp = pd.to_datetime(value, errors="coerce", utc=True)
    if pd.isna(timestamp):
        raise ValueError("dataThroughDate harus berupa tanggal yang valid.")
    return timestamp.tz_convert(None).normalize()


def prepare_daily_history(
    df: pd.DataFrame,
    data_through_date=None,
) -> pd.DataFrame:
    """
    Membersihkan histori dan membuat kalender harian lengkap.

    Aturan:
    - tanggal dinormalisasi ke tanggal UTC (timezone-naive)
    - baris dengan tanggal/quantity tidak valid dibuang
    - quantity negatif dianggap bukan demand dan di-clip ke 0
    - tanggal duplikat dijumlahkan, bukan diduplikasi
    - hari tanpa transaksi diisi 0 dan tidak menyatakan ketersediaan stok
    - data_through_date (watermark coverage) memperpanjang akhir kalender
      hingga tanggal tersebut; jika lebih awal dari transaksi terakhir,
      data dianggap tidak konsisten
    - jika tidak ada transaksi valid, watermark tidak membuat seri all-zero
    """

    required_columns = {"ds", "y"}

    if not required_columns.issubset(df.columns):
        raise ValueError("Data harus memiliki kolom ds dan y.")

    coverage_end = _normalize_date_value(data_through_date)

    if df.empty:
        return pd.DataFrame(columns=["ds", "y"])

    data = df.copy()

    data["ds"] = _normalize_date_series(data["ds"])

    data["y"] = pd.to_numeric(
        data["y"],
        errors="coerce",
    )

    data = data.dropna(subset=["ds", "y"])

    if data.empty:
        return pd.DataFrame(columns=["ds", "y"])

    data["y"] = data["y"].clip(lower=0)

    daily = (
        data.groupby("ds")["y"]
        .sum()
        .sort_index()
    )

    last_transaction_date = daily.index.max()
    if coverage_end is not None:
        if coverage_end < last_transaction_date:
            raise ValueError(
                "dataThroughDate tidak boleh lebih awal dari tanggal transaksi terakhir."
            )
        calendar_end = coverage_end
    else:
        calendar_end = last_transaction_date

    calendar = pd.date_range(
        start=daily.index.min(),
        end=calendar_end,
        freq="D",
    )

    daily = daily.reindex(calendar, fill_value=0)

    result = daily.rename_axis("ds").reset_index()

    result["y"] = result["y"].astype(float)

    return result


def aggregate_weekly_history(
    daily_history: pd.DataFrame,
    include_partial_weeks: bool = False,
) -> pd.DataFrame:
    """
    Mengubah histori harian menjadi mingguan ISO (Senin sampai Minggu).

    Aturan eksplisit:
    - ds selalu label hari Senin awal ISO week
    - minggu tanpa data di dalam rentang diisi nol
    - secara default minggu parsial di awal/akhir rentang dibuang agar
      tidak dianggap sebagai minggu penuh dan bias ke model
    - include_partial_weeks=True mempertahankan minggu parsial hanya
      dengan quantity observasi yang tersedia (tidak ada imputasi di luar
      rentang data)
    """

    if not {"ds", "y"}.issubset(daily_history.columns):
        raise ValueError("Data harian harus memiliki kolom ds dan y.")

    if daily_history.empty:
        return pd.DataFrame(columns=["ds", "y"])

    data = daily_history.copy()

    data["ds"] = _normalize_date_series(data["ds"])
    data["y"] = pd.to_numeric(data["y"], errors="coerce")

    data = data.dropna(subset=["ds", "y"])

    if data.empty:
        return pd.DataFrame(columns=["ds", "y"])

    data["y"] = data["y"].clip(lower=0)
    daily = data.groupby("ds")["y"].sum().sort_index()
    min_date = daily.index.min()
    max_date = daily.index.max()
    first_week = min_date - pd.Timedelta(days=min_date.weekday())
    last_week = max_date - pd.Timedelta(days=max_date.weekday())
    week_starts = pd.date_range(first_week, last_week, freq="7D")

    if not include_partial_weeks:
        if min_date.weekday() != 0:
            week_starts = week_starts[week_starts != first_week]
        if max_date.weekday() != 6:
            week_starts = week_starts[week_starts != last_week]

    if len(week_starts) == 0:
        return pd.DataFrame(columns=["ds", "y"])

    week_start_for_day = daily.index - pd.to_timedelta(daily.index.weekday, unit="D")
    weekly = (
        daily.groupby(week_start_for_day).sum()
        .reindex(week_starts, fill_value=0)
        .rename_axis("ds")
        .reset_index()
    )

    return weekly


def build_forecast_dates(
    last_history_date,
    frequency: str,
    horizon: int,
) -> list:
    """
    Membuat tanggal untuk periode forecast berikutnya.
    """

    if frequency not in {"D", "W"}:
        raise ValueError(f"Frequency tidak didukung: {frequency}")

    if horizon < 1:
        raise ValueError("Horizon minimal 1.")

    last_date = pd.Timestamp(last_history_date).normalize()

    if pd.isna(last_date):
        raise ValueError("Tanggal histori terakhir tidak valid.")

    if frequency == "D":
        start_date = last_date + timedelta(days=1)
        freq = "D"
    else:
        if last_date.weekday() != 0:
            raise ValueError("Tanggal histori weekly harus hari Senin.")
        # Weekly prediction dates label the start (Monday) of each ISO week.
        start_date = last_date + timedelta(weeks=1)
        freq = "7D"

    dates = pd.date_range(
        start=start_date,
        periods=horizon,
        freq=freq,
    )

    return [date.date() for date in dates]



def save_predictions(
    db,
    product_id: str,
    forecast_dates: list,
    forecast_values,
    model_version: str,
    frequency: str,
    upper_bounds=None,
    lower_bounds=None,
    provenance=None,
) -> int:
    """
    Mengganti prediksi sebelumnya berdasarkan product dan frequency.

    Transaction commit/rollback dikelola oleh pemanggil.
    """

    # 1. Validasi input
    if not isinstance(product_id, str) or not product_id.strip():
        raise ValueError("product_id tidak boleh kosong.")

    if not isinstance(model_version, str) or not model_version.strip():
        raise ValueError("model_version tidak boleh kosong.")

    if frequency not in {"D", "W"}:
        raise ValueError("Frequency harus D atau W.")

    if provenance is not None:
        required_provenance = (
            "forecast_generation_id",
            "forecast_stage_id",
            "forecast_input_fingerprint",
            "successful_attempt_id",
        )
        if any(not isinstance(provenance.get(key), str) or not provenance[key].strip()
               for key in required_provenance):
            raise ValueError("Forecast provenance harus lengkap atau seluruhnya NULL.")

    values = np.asarray(forecast_values, dtype=float)

    if values.ndim != 1 or len(values) == 0:
        raise ValueError("Forecast harus berupa array satu dimensi.")

    if not np.isfinite(values).all():
        raise ValueError("Forecast mengandung NaN atau infinity.")

    if (values < 0).any():
        raise ValueError("Forecast tidak boleh negatif.")

    if len(forecast_dates) != len(values):
        raise ValueError("Jumlah tanggal dan forecast tidak sama.")

    # 2. Validasi prediction bounds (nullable; tanpa bounds = NULL, bukan
    # point forecast yang dipalsukan sebagai interval prediksi)
    upper = None if upper_bounds is None else np.asarray(upper_bounds, dtype=float)
    lower = None if lower_bounds is None else np.asarray(lower_bounds, dtype=float)

    for bound, name in ((upper, "upper"), (lower, "lower")):
        if bound is None:
            continue
        if bound.ndim != 1:
            raise ValueError("Prediction bounds harus satu dimensi.")
        if len(bound) != len(values):
            raise ValueError("Jumlah prediction bounds tidak sesuai.")
        if not np.isfinite(bound).all():
            raise ValueError("Prediction bounds mengandung nilai tidak valid.")
        if (bound < 0).any():
            raise ValueError("Prediction bounds tidak boleh negatif.")

    if lower is not None and (lower > values).any():
        raise ValueError("Prediction bounds tidak mencakup forecast.")
    if upper is not None and (upper < values).any():
        raise ValueError("Prediction bounds tidak mencakup forecast.")

    # 3. Siapkan records untuk INSERT
    records = []

    for index, (forecast_date, value) in enumerate(zip(forecast_dates, values)):
        records.append({
            "id": str(uuid4()),
            "product_id": product_id,
            "pred_date": forecast_date,
            "pred_value": float(value),
            "pred_upper": float(upper[index]) if upper is not None else None,
            "pred_lower": float(lower[index]) if lower is not None else None,
            "model_version": model_version,
            "frequency": frequency,
            "forecast_generation_id": provenance.get("forecast_generation_id") if provenance else None,
            "forecast_stage_id": provenance.get("forecast_stage_id") if provenance else None,
            "forecast_input_fingerprint": provenance.get("forecast_input_fingerprint") if provenance else None,
            "successful_attempt_id": provenance.get("successful_attempt_id") if provenance else None,
        })

    # 4. Hapus prediksi lama hanya untuk frequency yang sama
    db.execute(
        text("""
            DELETE FROM "Prediction"
            WHERE "productId" = :product_id
              AND "freq" = CAST(:frequency AS "ForecastFrequency")
        """),
        {
            "product_id": product_id,
            "frequency": frequency,
        },
    )

    # 5. Simpan prediksi baru
    db.execute(
        text("""
            INSERT INTO "Prediction" (
                "id",
                "productId",
                "predictionDate",
                "predictedSales",
                "upperBound",
                "lowerBound",
                "createdAt",
                "modelVersion",
                "freq",
                "forecastGenerationId",
                "forecastStageId",
                "forecastInputFingerprint",
                "successfulAttemptId"
            )
            VALUES (
                :id,
                :product_id,
                :pred_date,
                :pred_value,
                :pred_upper,
                :pred_lower,
                NOW(),
                :model_version,
                CAST(:frequency AS "ForecastFrequency"),
                :forecast_generation_id,
                :forecast_stage_id,
                :forecast_input_fingerprint,
                :successful_attempt_id
            )
        """),
        records,
    )

    return len(records)
