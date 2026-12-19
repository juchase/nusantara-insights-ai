from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import pandas as pd

from app.services.backtesting.preprocessing import prepare_daily_data
from app.services.forecasting_v2.adaptive_selection.selection_service import _data_fingerprint
from app.services.forecasting_v2.forecast_service import run_forecast_v2
from app.services.forecasting_v2.prediction_repository import (
    aggregate_weekly_history,
    build_forecast_dates,
    get_daily_sales_history,
    prepare_daily_history,
)
from app.services.forecasting_v2.saved_forecast_context import load_saved_forecast_context


class FakeResult:
    def __init__(self, rows=None, first=None):
        self._rows = rows or []
        self._first = first

    def mappings(self):
        return self

    def all(self):
        return self._rows

    def first(self):
        return self._first

    def fetchone(self):
        return self._first

    def fetchall(self):
        return self._rows


class FakeSavedContextDb:
    def __init__(self, predictions, selection, history):
        self.results = [
            FakeResult(rows=predictions),
            FakeResult(first=selection),
            FakeResult(rows=history),
        ]
        self.queries = []

    def execute(self, statement, *_args, **_kwargs):
        self.queries.append(str(statement))
        return self.results.pop(0)


class FakeHistoryDb:
    def __init__(self, rows):
        self.rows = rows

    def execute(self, _statement, _params=None):
        return FakeResult(rows=self.rows)


class FakeForecastDb:
    def __init__(self, sales_product):
        self.sales_product = sales_product
        self.executed = []

    def execute(self, statement, params=None):
        self.executed.append((str(statement), params))
        return FakeResult(first=self.sales_product)

    def commit(self):
        pass

    def rollback(self):
        pass

    def close(self):
        pass


class DataCoverageWatermarkTests(unittest.TestCase):
    def test_watermark_after_last_transaction_zero_fills_until_coverage(self):
        df = pd.DataFrame({"ds": ["2025-01-01", "2025-01-03"], "y": [1, 2]})
        result = prepare_daily_history(df, data_through_date="2025-01-05")
        self.assertEqual(
            list(result["ds"].dt.strftime("%Y-%m-%d")),
            ["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04", "2025-01-05"],
        )
        self.assertEqual(result["y"].tolist(), [1.0, 0.0, 2.0, 0.0, 0.0])

    def test_watermark_equal_to_last_transaction_matches_fallback(self):
        df = pd.DataFrame({"ds": ["2025-01-01", "2025-01-03"], "y": [1, 2]})
        without = prepare_daily_history(df)
        with_same = prepare_daily_history(df, data_through_date="2025-01-03")
        pd.testing.assert_frame_equal(without, with_same)

    def test_watermark_before_last_transaction_raises_validation_error(self):
        df = pd.DataFrame({"ds": ["2025-01-01", "2025-01-03"], "y": [1, 2]})
        with self.assertRaisesRegex(ValueError, "lebih awal"):
            prepare_daily_history(df, data_through_date="2025-01-02")

    def test_watermark_null_keeps_legacy_behavior(self):
        df = pd.DataFrame({"ds": ["2025-01-01", "2025-01-03"], "y": [1, 2]})
        result = prepare_daily_history(df, data_through_date=None)
        self.assertEqual(
            list(result["ds"].dt.strftime("%Y-%m-%d")),
            ["2025-01-01", "2025-01-02", "2025-01-03"],
        )

    def test_watermark_timezone_is_normalized_to_utc_date_only(self):
        df = pd.DataFrame({"ds": ["2025-01-01", "2025-01-02"], "y": [1, 2]})
        aware = datetime(2025, 1, 6, 1, 0, tzinfo=timezone(timedelta(hours=7)))
        result = prepare_daily_history(df, data_through_date=aware)
        self.assertEqual(result["ds"].iloc[-1], pd.Timestamp("2025-01-05"))

    def test_watermark_sunday_allows_complete_weekly_period(self):
        df = pd.DataFrame({"ds": ["2025-01-06"], "y": [10]})
        daily = prepare_daily_history(df, data_through_date="2025-01-12")
        weekly = aggregate_weekly_history(daily)
        self.assertEqual(len(weekly), 1)
        self.assertEqual(
            list(weekly["ds"].dt.strftime("%Y-%m-%d")),
            ["2025-01-06"],
        )

    def test_watermark_wednesday_drops_partial_last_week(self):
        df = pd.DataFrame({"ds": ["2025-01-06"], "y": [10]})
        daily = prepare_daily_history(df, data_through_date="2025-01-15")
        weekly = aggregate_weekly_history(daily)
        self.assertEqual(
            list(weekly["ds"].dt.strftime("%Y-%m-%d")),
            ["2025-01-06"],
        )
        self.assertEqual(weekly["y"].tolist(), [10.0])

    def test_no_valid_transaction_does_not_create_all_zero_history_from_watermark(self):
        df = pd.DataFrame({"ds": ["invalid"], "y": [10]})
        result = prepare_daily_history(df, data_through_date="2025-01-05")
        self.assertTrue(result.empty)
        self.assertEqual(list(result.columns), ["ds", "y"])

    def test_get_daily_sales_history_applies_optional_watermark(self):
        db = FakeHistoryDb([(date(2025, 1, 1), 1), (date(2025, 1, 3), 2)])
        result = get_daily_sales_history(
            db,
            "product-1",
            data_through_date=date(2025, 1, 5),
        )
        self.assertEqual(
            list(result["ds"].dt.strftime("%Y-%m-%d")),
            ["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04", "2025-01-05"],
        )
        self.assertEqual(result["y"].tolist(), [1.0, 0.0, 2.0, 0.0, 0.0])

    def test_saved_forecast_context_uses_same_watermark(self):
        db = FakeSavedContextDb(
            predictions=[{
                "predictionDate": date(2026, 12, 6),
                "predictedSales": 5,
                "modelVersion": "forecasting_v2:D:sma",
                "dataThroughDate": date(2026, 12, 5),
            }],
            selection=None,
            history=[(date(2026, 12, 1), 10)],
        )
        result = load_saved_forecast_context(db, "product-1", "D")
        # Calendar Dec 1..Dec 5 => [10, 0, 0, 0, 0], baseline=2, forecast=5 => +150%
        self.assertEqual(result["growth"], 150.0)

    def test_saved_forecast_context_uses_same_watermark_for_weekly(self):
        db = FakeSavedContextDb(
            predictions=[{
                "predictionDate": date(2026, 12, 14),
                "predictedSales": 15,
                "modelVersion": "forecasting_v2:W:sma",
                "dataThroughDate": date(2026, 12, 13),
            }],
            selection=None,
            history=[(date(2026, 12, 7), 10)],
        )
        result = load_saved_forecast_context(db, "product-1", "W")
        # Sunday watermark closes ISO week 2026-12-07..13; baseline 10 vs forecast 15.
        self.assertEqual(result["growth"], 50.0)

    def test_forecast_origin_follows_coverage_date(self):
        df = pd.DataFrame({"ds": ["2025-01-01", "2025-01-03"], "y": [1, 2]})
        daily = prepare_daily_history(df, data_through_date="2025-01-05")
        dates = build_forecast_dates(daily["ds"].iloc[-1], "D", 2)
        self.assertEqual([str(item) for item in dates], ["2025-01-06", "2025-01-07"])

    def test_selection_fingerprint_changes_when_watermark_adds_zero_days(self):
        values = [1.0, 2.0, 0.0, 0.0]
        first = _data_fingerprint(
            values,
            dates=["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04"],
        )
        second = _data_fingerprint(
            values,
            dates=["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-05"],
        )
        self.assertNotEqual(first, second)

    def test_forecast_service_passes_dataset_watermark_to_history(self):
        db = FakeForecastDb(("product-1", date(2025, 1, 5)))
        history = pd.DataFrame({
            "ds": pd.date_range("2025-01-01", periods=5, freq="D"),
            "y": [1.0, 0.0, 2.0, 0.0, 0.0],
        })
        resolution = SimpleNamespace(
            selection=SimpleNamespace(),
            strategy="static_registry",
            fallback_required=False,
            evaluation_status="success",
            evaluation_version="static-registry-v1",
            evaluated_at=None,
            decision_recorded_at=None,
        )
        forecast = SimpleNamespace(
            selected_model="naive",
            model_selected="naive",
            model_used="naive",
            strategy="static_registry",
            fallback_used=False,
            selection_reason="test",
            evaluation_status="success",
            validation_mae=1.0,
            validation_rmse=1.0,
            validation_wape=10.0,
            n_predictions=4,
            forecast=(1.0,) * 7,
        )
        with patch(
            "app.services.forecasting_v2.forecast_service.SessionLocal",
            return_value=db,
        ), patch(
            "app.services.forecasting_v2.forecast_service.acquire_prediction_generation_locks"
        ), patch(
            "app.services.forecasting_v2.forecast_service.get_daily_sales_history",
            return_value=history,
        ) as get_history, patch(
            "app.services.forecasting_v2.forecast_service.resolve_selection",
            return_value=resolution,
        ) as resolve, patch(
            "app.services.forecasting_v2.forecast_service.generate_forecast",
            return_value=forecast,
        ), patch(
            "app.services.forecasting_v2.forecast_service.build_forecast_dates",
            return_value=[date(2025, 1, 6) for _ in range(7)],
        ) as build_dates, patch(
            "app.services.forecasting_v2.forecast_service.save_predictions",
            return_value=7,
        ):
            payload = run_forecast_v2("product-1", "D")

        self.assertEqual(payload["status"], "success")
        get_history.assert_called_once_with(
            db,
            "product-1",
            data_through_date=date(2025, 1, 5),
        )
        self.assertEqual(resolve.call_args.kwargs["dates"].tolist(), list(history["ds"]))
        self.assertEqual(pd.Timestamp(build_dates.call_args.args[0]).date(), date(2025, 1, 5))

    def test_backtesting_preprocessing_accepts_optional_watermark(self):
        raw = pd.DataFrame({
            "product_id": ["p1"],
            "ds": ["2025-01-01"],
            "y": [4],
        })
        result = prepare_daily_data(raw, data_through_date="2025-01-03")
        self.assertEqual(
            list(result["ds"].dt.strftime("%Y-%m-%d")),
            ["2025-01-01", "2025-01-02", "2025-01-03"],
        )
        self.assertEqual(result["y"].tolist(), [4.0, 0.0, 0.0])


if __name__ == "__main__":
    unittest.main()
