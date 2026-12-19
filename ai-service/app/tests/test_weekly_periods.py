import json
from pathlib import Path
import unittest

import pandas as pd

from app.services.forecasting_v2.prediction_repository import (
    aggregate_weekly_history,
    build_forecast_dates,
    prepare_daily_history,
)
from app.services.forecasting_v2.saved_forecast_context import load_saved_forecast_context
from app.services.backtesting.preprocessing import prepare_daily_data, prepare_weekly_data


class FakeResult:
    def __init__(self, rows=None, first=None):
        self.rows = rows or []
        self.first_row = first

    def mappings(self):
        return self

    def all(self):
        return self.rows

    def first(self):
        return self.first_row

    def fetchall(self):
        return self.rows


class FakeInsightDb:
    def __init__(self, predictions, selection, sales):
        self.results = [FakeResult(rows=predictions), FakeResult(first=selection), FakeResult(rows=sales)]

    def execute(self, *_args, **_kwargs):
        return self.results.pop(0)


class WeeklyPeriodTests(unittest.TestCase):
    def test_partial_first_and_last_iso_weeks_are_explicitly_handled(self):
        daily = pd.DataFrame(
            [("2024-01-07", 3), ("2024-01-08", 5), ("2024-01-10", 2)],
            columns=["ds", "y"],
        )

        default_result = aggregate_weekly_history(daily)
        self.assertTrue(default_result.empty)
        self.assertEqual(list(default_result.columns), ["ds", "y"])

        included = aggregate_weekly_history(daily, include_partial_weeks=True)
        actual = list(zip(included["ds"].dt.strftime("%Y-%m-%d"), included["y"].astype(int)))
        self.assertEqual(actual, [("2024-01-01", 3), ("2024-01-08", 7)])

        complete = aggregate_weekly_history(
            pd.DataFrame([
                ("2024-01-01", 1), ("2024-01-02", 2), ("2024-01-03", 3),
                ("2024-01-04", 4), ("2024-01-05", 5), ("2024-01-06", 6),
                ("2024-01-07", 7), ("2024-01-08", 8),
            ], columns=["ds", "y"])
        )
        complete_actual = list(zip(complete["ds"].dt.strftime("%Y-%m-%d"), complete["y"].astype(int)))
        self.assertEqual(complete_actual, [("2024-01-01", 28)])

    def test_daily_history_normalizes_timezone_and_rejects_all_invalid_rows(self):
        tz_aware = prepare_daily_history(pd.DataFrame({
            "ds": ["2024-01-01T00:00:00+07:00", "2024-01-01T20:00:00Z"],
            "y": [2, 3],
        }))
        self.assertEqual(
            list(zip(tz_aware["ds"].dt.strftime("%Y-%m-%d"), tz_aware["y"]))
            ,
            [("2023-12-31", 2.0), ("2024-01-01", 3.0)],
        )
        invalid = prepare_daily_history(pd.DataFrame({"ds": ["invalid"], "y": [1]}))
        self.assertTrue(invalid.empty)
        self.assertEqual(list(invalid.columns), ["ds", "y"])

    def test_empty_weekly_history_returns_empty_contract(self):
        result = aggregate_weekly_history(pd.DataFrame(columns=["ds", "y"]))

        self.assertEqual(list(result.columns), ["ds", "y"])
        self.assertTrue(result.empty)

    def test_iso_week_aggregation_uses_monday_start_across_sunday_monday_month_year(self):
        fixture_path = Path(__file__).resolve().parents[3] / "script" / "tests" / "fixtures" / "iso-week-sales.json"
        fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
        daily = pd.DataFrame([(item["date"], item["quantity"]) for item in fixture["sales"]], columns=["ds", "y"])

        result = aggregate_weekly_history(daily, include_partial_weeks=True)
        actual = [
            {"date": date, "quantity": int(quantity)}
            for date, quantity in zip(result["ds"].dt.strftime("%Y-%m-%d"), result["y"])
        ]
        self.assertEqual(actual, fixture["weekly"])

        complete_result = aggregate_weekly_history(daily)
        complete_actual = [
            {"date": date, "quantity": int(quantity)}
            for date, quantity in zip(
                complete_result["ds"].dt.strftime("%Y-%m-%d"),
                complete_result["y"],
            )
        ]
        self.assertEqual(complete_actual, fixture["weekly"][1:])

    def test_backtesting_preprocessor_uses_the_same_monday_start_periods(self):
        fixture_path = Path(__file__).resolve().parents[3] / "script" / "tests" / "fixtures" / "iso-week-sales.json"
        fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
        daily = pd.DataFrame(
            [("product-1", item["date"], item["quantity"]) for item in fixture["sales"]],
            columns=["product_id", "ds", "y"],
        )

        result = prepare_weekly_data(
            prepare_daily_data(daily),
            include_partial_weeks=True,
        )
        actual = [
            {"date": date, "quantity": int(quantity)}
            for date, quantity in zip(result["ds"].dt.strftime("%Y-%m-%d"), result["y"])
        ]
        self.assertEqual(actual, fixture["weekly"])

        complete = prepare_weekly_data(prepare_daily_data(daily))
        complete_actual = [
            {"date": date, "quantity": int(quantity)}
            for date, quantity in zip(
                complete["ds"].dt.strftime("%Y-%m-%d"),
                complete["y"],
            )
        ]
        self.assertEqual(complete_actual, fixture["weekly"][1:])

    def test_missing_daily_dates_are_zero_and_empty_iso_week_is_retained(self):
        daily = prepare_daily_history(
            pd.DataFrame(
                [("2025-01-06", 3), ("2025-01-08", 2), ("2025-01-20", 4), ("2025-01-26", 1)],
                columns=["ds", "y"],
            )
        )
        self.assertEqual(float(daily.loc[daily["ds"] == pd.Timestamp("2025-01-07"), "y"].iloc[0]), 0.0)

        weekly = aggregate_weekly_history(daily)
        actual = list(zip(weekly["ds"].dt.strftime("%Y-%m-%d"), weekly["y"].astype(int)))
        self.assertEqual(actual, [("2025-01-06", 5), ("2025-01-13", 0), ("2025-01-20", 5)])

    def test_weekly_forecast_horizon_is_four_monday_start_periods(self):
        dates = build_forecast_dates(pd.Timestamp("2025-01-20"), "W", 4)
        self.assertEqual(
            dates,
            [
                pd.Timestamp("2025-01-27").date(),
                pd.Timestamp("2025-02-03").date(),
                pd.Timestamp("2025-02-10").date(),
                pd.Timestamp("2025-02-17").date(),
            ],
        )

    def test_saved_insight_context_uses_zero_filled_iso_weeks_for_growth(self):
        db = FakeInsightDb(
            predictions=[
                {"predictionDate": pd.Timestamp("2025-02-03").date(), "predictedSales": 16, "modelVersion": "forecasting_v2:W:naive"},
            ],
            selection=None,
            sales=[
                (pd.Timestamp("2025-01-06").date(), 3),
                (pd.Timestamp("2025-01-08").date(), 2),
                (pd.Timestamp("2025-01-26").date(), 11),
            ],
        )

        result = load_saved_forecast_context(db, "product-without-static-selection", "W")

        # Weekly baseline is (5 + 0 + 11) / 3, including the empty ISO week.
        self.assertEqual(result["growth"], 200.0)


if __name__ == "__main__":
    unittest.main()
