import contextlib
import io
import unittest
from unittest.mock import patch

import pandas as pd

from app.services.demand_service import (
    _forecast_weekly_fallback,
    _save_forecast,
    predict_and_save,
)


class FakeResult:
    def __init__(self, rows=None):
        self.rows = rows or []

    def fetchall(self):
        return self.rows


class RecordingDb:
    def __init__(self, query_rows=None):
        self.query_rows = query_rows or []
        self.calls = []
        self.commits = 0
        self.rollbacks = 0
        self.closed = False

    def execute(self, statement, parameters=None):
        sql = str(statement)
        self.calls.append((sql, parameters))
        if "FROM \"Sales\"" in sql:
            return FakeResult(self.query_rows)
        return FakeResult()

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1

    def close(self):
        self.closed = True

    def insert_params(self):
        return [
            params
            for sql, params in self.calls
            if sql.lstrip().upper().startswith("INSERT INTO \"PREDICTION\"")
        ]


class FakeModel:
    def make_future_dataframe(self, periods, freq):
        return pd.DataFrame({
            "ds": pd.date_range(start=pd.Timestamp("2026-02-02"), periods=periods, freq=freq),
        })

    def predict(self, future):
        count = len(future)
        return pd.DataFrame({
            "ds": future["ds"],
            "yhat": [0.392857] * count,
            "yhat_lower": [0.292857] * count,
            "yhat_upper": [0.492857] * count,
        })


class DemandDecimalPersistenceTests(unittest.TestCase):
    def setUp(self):
        self.stdout = contextlib.redirect_stdout(io.StringIO())
        self.stdout.__enter__()
        self.addCleanup(self.stdout.__exit__, None, None, None)

    def test_save_forecast_preserves_decimals_for_daily_and_weekly(self):
        forecast_future = pd.DataFrame({
            "ds": pd.to_datetime(["2026-01-05"]),
            "yhat": [0.392857],
            "yhat_lower": [0.292857],
            "yhat_upper": [0.492857],
        })

        for frequency in ("D", "W"):
            with self.subTest(frequency=frequency):
                db = RecordingDb()
                result = _save_forecast(
                    forecast_future,
                    db,
                    "product-1",
                    "moving_average",
                    growth=0.0,
                    confidence=35.0,
                    freq=frequency,
                )

                self.assertEqual(result["totalInserted"], 1)
                self.assertEqual(db.commits, 1)
                params = db.insert_params()
                self.assertEqual(len(params), 1)
                self.assertEqual(params[0]["frequency"], frequency)
                self.assertEqual(params[0]["pred_value"], 0.392857)
                self.assertEqual(params[0]["pred_upper"], 0.492857)
                self.assertEqual(params[0]["pred_lower"], 0.292857)
                self.assertNotEqual(params[0]["pred_value"], 0)

    def test_predict_and_save_daily_prophet_preserves_decimals(self):
        dates = pd.date_range("2026-01-01", periods=10, freq="D")
        sales_rows = [
            (day.date(), 5, 0)
            for day in dates
        ]
        db = RecordingDb(query_rows=sales_rows)

        with patch("app.services.demand_service.SessionLocal", return_value=db), patch(
            "app.services.demand_service.acquire_prediction_generation_locks"
        ), patch(
            "app.services.demand_service._load_review_daily_for_sales_product",
            return_value=[],
        ), patch(
            "app.services.demand_service.build_prophet_model",
            return_value=FakeModel(),
        ), patch(
            "app.services.demand_service.calculate_confidence",
            return_value=(75.0, {"label": "test"}),
        ):
            result = predict_and_save("product-1")

        self.assertEqual(result["status"], "success")
        self.assertTrue(db.closed)
        params = db.insert_params()
        self.assertEqual(len(params), 7)
        for item in params:
            self.assertEqual(item["frequency"], "D")
            self.assertEqual(item["pred_value"], 0.392857)
            self.assertEqual(item["pred_upper"], 0.492857)
            self.assertEqual(item["pred_lower"], 0.292857)
            self.assertNotEqual(item["pred_value"], 0)

    def test_forecast_weekly_fallback_preserves_decimals(self):
        daily = pd.DataFrame({
            "ds": pd.date_range("2026-01-05", periods=42, freq="D"),
            "y": [1.0] * 42,
            "promo": [0] * 42,
            "total_reviews": [0] * 42,
        })
        db = RecordingDb()

        with patch(
            "app.services.demand_service.build_prophet_model",
            return_value=FakeModel(),
        ), patch(
            "app.services.demand_service.calculate_confidence",
            return_value=(50.0, {"label": "test"}),
        ):
            result = _forecast_weekly_fallback(db, "product-1", daily)

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["totalInserted"], 4)
        params = db.insert_params()
        self.assertEqual(len(params), 4)
        for item in params:
            self.assertEqual(item["frequency"], "W")
            self.assertEqual(item["pred_value"], 0.392857)
            self.assertEqual(item["pred_upper"], 0.492857)
            self.assertEqual(item["pred_lower"], 0.292857)
            self.assertNotEqual(item["pred_value"], 0)


if __name__ == "__main__":
    unittest.main()
