from datetime import date, datetime, timedelta
from decimal import Decimal
from math import isfinite
from sqlalchemy import text
import pandas as pd
import numpy as np

CANONICAL_SENTIMENTS = frozenset({"positive", "negative", "neutral"})
VALID_FREQUENCIES = frozenset({"D", "W"})
MIN_TREND_REVIEWS = 10
MIN_PERIOD_REVIEWS = 2


def _valid_finite_number(value) -> float | None:
    """Return a finite float preserving genuine zero, or None when invalid."""
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return None
    numeric = float(value)
    return numeric if isfinite(numeric) else None


def _normalize_frequency(frequency: str | None) -> str:
    if frequency is None:
        return "D"
    normalized = str(frequency).strip().upper()
    if normalized not in VALID_FREQUENCIES:
        raise ValueError("Frequency harus D atau W.")
    return normalized


def _derive_forecast_trend(growth_pct: float | None) -> str:
    if growth_pct is None:
        return "unavailable"
    if growth_pct > 5:
        return "up"
    if growth_pct < -5:
        return "down"
    return "stable"


def _normalize_review_date(value) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value.strip():
        try:
            return date.fromisoformat(value.strip()[:10])
        except ValueError:
            return None
    return None


def _sentiment_trend_unavailable(reason: str, message: str) -> dict:
    return {
        "status": "unavailable",
        "reason": reason,
        "first_period_positive": None,
        "second_period_positive": None,
        "delta": None,
        "trend": "unavailable",
        "label": "Analisis sentiment belum tersedia",
        "message": message,
    }


def _sentiment_trend_insufficient(
    reason: str,
    message: str,
    *,
    first_period_count: int = 0,
    second_period_count: int = 0,
) -> dict:
    return {
        "status": "insufficient_data",
        "reason": reason,
        "first_period_positive": None,
        "second_period_positive": None,
        "delta": None,
        "trend": "insufficient_data",
        "label": "Data belum cukup",
        "message": message,
        "first_period_count": first_period_count,
        "second_period_count": second_period_count,
    }


def aggregate_product_metrics(
    product_id,
    db,
    *,
    scope: str = "SALES_ONLY",
    review_product_id: str | None = None,
    frequency: str | None = None,
    forecast_context: dict | None = None,
):
    if scope not in {"SALES_ONLY", "MAPPED_COMBINED"}:
        raise ValueError("Scope Insight tidak didukung.")
    mapped = scope == "MAPPED_COMBINED" and bool(review_product_id)
    if scope == "MAPPED_COMBINED" and not mapped:
        raise ValueError("MAPPED_COMBINED memerlukan Review Product dari mapping tervalidasi.")

    context_freq = None
    if isinstance(forecast_context, dict) and forecast_context.get("freq") is not None:
        context_freq = _normalize_frequency(forecast_context.get("freq"))
    if frequency is not None:
        effective_freq = _normalize_frequency(frequency)
        if context_freq is not None and effective_freq != context_freq:
            raise ValueError("Frequency tidak konsisten dengan saved forecast context.")
    else:
        effective_freq = context_freq or "D"

    positive = negative = neutral = total = None
    pos_pct = neg_pct = neu_pct = None
    top_category = top_keyword = None
    if mapped:
        positive = db.execute(text("""
            SELECT COUNT(*) FROM "Review"
            WHERE sentiment = 'positive' AND "productId" = :pid
        """), {"pid": review_product_id}).scalar() or 0
        negative = db.execute(text("""
            SELECT COUNT(*) FROM "Review"
            WHERE sentiment = 'negative' AND "productId" = :pid
        """), {"pid": review_product_id}).scalar() or 0
        neutral = db.execute(text("""
            SELECT COUNT(*) FROM "Review"
            WHERE sentiment = 'neutral' AND "productId" = :pid
        """), {"pid": review_product_id}).scalar() or 0

        cat_row = db.execute(text("""
            SELECT category, SUM(count) as total_count
            FROM "KeywordSummary"
            WHERE "productId" = :pid
            GROUP BY category
            ORDER BY total_count DESC, category ASC
            LIMIT 1
        """), {"pid": review_product_id}).fetchone()
        if cat_row and isinstance(cat_row[0], str) and cat_row[0].strip():
            top_category = cat_row[0].strip()

        kw_row = db.execute(text("""
            SELECT word, count
            FROM "KeywordSummary"
            WHERE "productId" = :pid
              AND word IS NOT NULL
              AND TRIM(word) <> ''
              AND count > 0
            ORDER BY count DESC, word ASC
            LIMIT 1
        """), {"pid": review_product_id}).fetchone()
        if kw_row and isinstance(kw_row[0], str) and kw_row[0].strip():
            top_keyword = kw_row[0].strip()

        total = positive + negative + neutral
        if total > 0:
            pos_pct = round((positive / total) * 100, 1)
            neg_pct = round((negative / total) * 100, 1)
            neu_pct = round((neutral / total) * 100, 1)

    if forecast_context is not None:
        growth_pct = (
            _valid_finite_number(forecast_context.get("growth"))
            if isinstance(forecast_context, dict)
            else None
        )
    else:
        last_sale = db.execute(text("""
            SELECT quantity FROM "Sales"
            WHERE "productId" = :pid
            ORDER BY date DESC LIMIT 1
        """), {"pid": product_id}).scalar()

        avg_prediction = db.execute(text("""
            SELECT AVG("predictedSales") FROM "Prediction"
            WHERE "productId" = :pid
              AND "freq" = CAST(:freq AS "ForecastFrequency")
        """), {"pid": product_id, "freq": effective_freq}).scalar()

        growth_pct = None
        last_sale_value = _valid_finite_number(last_sale)
        average_prediction_value = _valid_finite_number(avg_prediction)
        if (
            last_sale_value is not None
            and average_prediction_value is not None
            and last_sale_value > 0
        ):
            growth_pct = round(
                ((average_prediction_value - last_sale_value) / last_sale_value) * 100,
                1,
            )

    trend = _derive_forecast_trend(growth_pct)

    return {
        "scope": scope,
        "frequency": effective_freq,
        "sentiment_available": bool(mapped and total),
        "positive_percentage": pos_pct,
        "negative_percentage": neg_pct,
        "neutral_percentage":  neu_pct,
        "total_reviews":       total,
        "growth_percentage":   growth_pct,
        "top_keyword":         top_keyword,
        "top_category":        top_category,
        "forecast_trend":      trend,
    }


def calculate_sentiment_trend(product_id: str, db, review_product_id: str | None = None) -> dict:
    """
    Bandingkan sentimen 30 hari kalender terakhir vs 30 hari kalender sebelumnya
    (dua jendela waktu setara panjang, non-overlapping), relatif ke tanggal ulasan
    TERBARU yang memiliki label sentiment kanonik. Tidak melakukan fallback split
    jumlah ulasan apabila salah satu periode tidak memiliki data yang cukup.
    """
    if not review_product_id:
        return _sentiment_trend_unavailable(
            "no_mapping",
            "Belum ada ProductMapping Review–Sales yang tervalidasi.",
        )

    rows = db.execute(text("""
        SELECT
            CASE WHEN sentiment IN ('positive', 'negative', 'neutral') THEN sentiment ELSE NULL END AS canonical_sentiment,
            "reviewDate"
        FROM "Review"
        WHERE "productId" = :pid
        ORDER BY "reviewDate" DESC
    """), {"pid": review_product_id}).fetchall()

    if not rows:
        return _sentiment_trend_unavailable(
            "no_reviews",
            "Belum ada ulasan pada mapping ini.",
        )

    canonical_rows: list[tuple[str, date]] = []
    for row in rows:
        if not row or len(row) < 2:
            continue
        sentiment_label = row[0]
        review_day = _normalize_review_date(row[1])
        if sentiment_label in CANONICAL_SENTIMENTS and review_day is not None:
            canonical_rows.append((sentiment_label, review_day))

    if not canonical_rows:
        return _sentiment_trend_unavailable(
            "unanalyzed_reviews",
            "Belum ada ulasan dengan label sentiment valid pada mapping ini.",
        )

    if len(canonical_rows) < MIN_TREND_REVIEWS:
        return _sentiment_trend_insufficient(
            "insufficient_total_reviews",
            f"Minimal {MIN_TREND_REVIEWS} ulasan teranalisis diperlukan untuk analisis tren",
        )

    latest_date = max(review_day for _, review_day in canonical_rows)
    second_start = latest_date - timedelta(days=29)
    first_start = second_start - timedelta(days=30)

    second_period = [r for r in canonical_rows if second_start <= r[1] <= latest_date]
    first_period = [r for r in canonical_rows if first_start <= r[1] < second_start]

    if len(first_period) < MIN_PERIOD_REVIEWS or len(second_period) < MIN_PERIOD_REVIEWS:
        return _sentiment_trend_insufficient(
            "insufficient_period_reviews",
            "Data pada salah satu periode 30 hari belum mencukupi untuk perbandingan tren",
            first_period_count=len(first_period),
            second_period_count=len(second_period),
        )

    def pos_pct(data: list[tuple[str, date]]) -> float:
        pos = sum(1 for r in data if r[0] == "positive")
        return round(pos / len(data) * 100, 1)

    first_pos = pos_pct(first_period)
    second_pos = pos_pct(second_period)
    delta = round(second_pos - first_pos, 1)

    first_sorted = sorted(first_period, key=lambda r: r[1])
    second_sorted = sorted(second_period, key=lambda r: r[1])

    first_start_str = first_sorted[0][1].isoformat()
    first_end_str = first_sorted[-1][1].isoformat()
    second_start_str = second_sorted[0][1].isoformat()
    second_end_str = second_sorted[-1][1].isoformat()

    if delta > 5:
        trend = "improving"
        label = "Membaik"
        message = f"Sentimen positif naik {delta:.1f}% pada periode akhir"
    elif delta < -5:
        trend = "declining"
        label = "Menurun"
        message = f"Sentimen positif turun {abs(delta):.1f}% pada periode akhir"
    else:
        trend = "stable"
        label = "Stabil"
        message = "Sentimen pelanggan relatif konsisten antar periode"

    return {
        "status":                 "ok",
        "first_period_positive":  first_pos,
        "second_period_positive": second_pos,
        "delta":                  delta,
        "trend":                  trend,
        "label":                  label,
        "message":                message,
        "first_period_range":     f"{first_start_str} — {first_end_str}",
        "second_period_range":    f"{second_start_str} — {second_end_str}",
        "first_period_count":     len(first_period),
        "second_period_count":    len(second_period),
    }


def get_weekly_forecast_data(
    product_id: str,
    db,
    *,
    scope: str = "SALES_ONLY",
    review_product_id: str | None = None,
):
    """
    Menyiapkan data penjualan mingguan + regressor stok (berdasarkan ulasan tervalidasi)
    untuk dimasukkan ke dalam model Prophet. Tidak pernah mengakses Review memakai
    Sales product_id.
    """
    if scope not in {"SALES_ONLY", "MAPPED_COMBINED"}:
        raise ValueError("Scope tidak didukung.")
    mapped = scope == "MAPPED_COMBINED" and bool(review_product_id)
    if scope == "MAPPED_COMBINED" and not mapped:
        raise ValueError("MAPPED_COMBINED memerlukan Review Product dari mapping tervalidasi.")

    # 1. Ambil data sales
    sales_rows = db.execute(text("""
        SELECT date, quantity FROM "Sales" WHERE "productId" = :pid ORDER BY date
    """), {"pid": product_id}).fetchall()
    df_sales = pd.DataFrame(sales_rows, columns=['date', 'sales'])
    df_sales['date'] = pd.to_datetime(df_sales['date'])
    df_sales.set_index('date', inplace=True)

    # 2. Ambil data ulasan & sentimen hanya melalui review_product_id tervalidasi
    if mapped:
        review_rows = db.execute(text("""
            SELECT "reviewDate", sentiment FROM "Review"
            WHERE "productId" = :pid
              AND sentiment IN ('positive', 'negative', 'neutral')
        """), {"pid": review_product_id}).fetchall()
        df_reviews = pd.DataFrame(review_rows, columns=['date', 'sentiment'])
        df_reviews['date'] = pd.to_datetime(df_reviews['date'])
        df_reviews['positive'] = (df_reviews['sentiment'] == 'positive').astype(int)
        df_reviews['negative'] = (df_reviews['sentiment'] == 'negative').astype(int)
        df_sent = df_reviews.groupby('date')[['positive', 'negative']].sum()
    else:
        df_sent = pd.DataFrame(columns=['positive', 'negative'], index=pd.DatetimeIndex([], name='date'))

    # 3. Gabungkan ke ISO week Senin-Minggu; label periode adalah hari Senin.
    df = df_sales.join(df_sent, how='outer').fillna(0)
    df_weekly = df.resample('W-SUN').sum()
    df_weekly.index = df_weekly.index - pd.Timedelta(days=6)

    # 4. Tandai Stok Habis (Logika Cerdas Anda)
    df_weekly['total_reviews'] = df_weekly['positive'] + df_weekly['negative']
    df_weekly['stok_tersedia'] = np.where(
        (df_weekly['sales'] == 0) & (df_weekly['total_reviews'] == 0),
        0, 1
    )

    # 5. Smoothing / Imputasi untuk minggu stok habis
    rolling_sales = df_weekly['sales'].rolling(window=3, min_periods=1).mean()
    df_weekly['sales_clean'] = np.where(
        df_weekly['stok_tersedia'] == 0,
        rolling_sales,
        df_weekly['sales']
    )

    # 6. Fitur Lag untuk Sentimen (sentimen minggu lalu → penjualan minggu ini)
    df_weekly['pos_lag1'] = df_weekly['positive'].shift(1).fillna(0)
    df_weekly['neg_lag1'] = df_weekly['negative'].shift(1).fillna(0)

    # 7. Format untuk Prophet (ds, y, dan regressor)
    df_prophet = df_weekly.reset_index().rename(columns={'date': 'ds', 'sales_clean': 'y'})
    df_prophet = df_prophet.fillna(0)

    return df_prophet, df_weekly
