import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

from app.services.forecasting_v2.adaptive_selection.evaluator import run_adaptive_evaluation
from app.services.forecasting_v2.adaptive_selection.validation import calculate_metrics, evaluate_candidates
from app.services.forecasting_v2.forecast_engine import HORIZONS, generate_forecast
from app.services.forecasting_v2.model_registry import ModelSelection
from app.services.forecasting_v2.model_runner import run_forecast_model
from app.services.forecasting_v2.prediction_repository import (
    aggregate_weekly_history,
    build_forecast_dates,
    prepare_daily_history,
    save_predictions,
)


class ForecastingRobustnessTests(unittest.TestCase):
    def test_empty_daily_history_returns_empty_contract(self):
        result = prepare_daily_history(pd.DataFrame(columns=["ds", "y"]))
        self.assertEqual(list(result.columns), ["ds", "y"])
        self.assertTrue(result.empty)

    def test_single_daily_point_is_preserved(self):
        result = prepare_daily_history(pd.DataFrame([("2025-04-10", 7)], columns=["ds", "y"]))
        self.assertEqual(list(result["y"]), [7.0])
        self.assertEqual(result.loc[0, "ds"], pd.Timestamp("2025-04-10"))

    def test_unsorted_duplicate_dates_are_aggregated_and_missing_days_zero_filled(self):
        result = prepare_daily_history(pd.DataFrame(
            [("2025-04-03", 2), ("2025-04-01", 1), ("2025-04-03", 4)],
            columns=["ds", "y"],
        ))
        self.assertEqual(list(result["ds"].dt.strftime("%Y-%m-%d")), [
            "2025-04-01", "2025-04-02", "2025-04-03",
        ])
        self.assertEqual(list(result["y"]), [1.0, 0.0, 6.0])

    def test_invalid_dates_and_quantities_are_dropped(self):
        result = prepare_daily_history(pd.DataFrame(
            [("not-a-date", 10), ("2025-04-01", "invalid"), (None, 3), ("2025-04-02", 5)],
            columns=["ds", "y"],
        ))
        self.assertEqual(list(result["ds"].dt.strftime("%Y-%m-%d")), ["2025-04-02"])
        self.assertEqual(list(result["y"]), [5.0])

    def test_missing_quantity_is_dropped_and_negative_quantity_is_clipped_to_zero(self):
        result = prepare_daily_history(pd.DataFrame(
            [("2025-04-01", None), ("2025-04-02", -4), ("2025-04-03", 2)],
            columns=["ds", "y"],
        ))
        self.assertEqual(list(result["y"]), [0.0, 2.0])

    def test_iso_week_aggregation_handles_sunday_monday_month_year_and_empty_week(self):
        daily = pd.DataFrame(
            [("2024-12-29", 2), ("2024-12-30", 3), ("2025-01-05", 4), ("2025-01-20", 5)],
            columns=["ds", "y"],
        )
        prepared = prepare_daily_history(daily)
        result = aggregate_weekly_history(prepared)
        actual = list(zip(result["ds"].dt.strftime("%Y-%m-%d"), result["y"].astype(int)))
        self.assertEqual(actual, [
            ("2024-12-30", 7),
            ("2025-01-06", 0),
            ("2025-01-13", 0),
        ])
        included = aggregate_weekly_history(prepared, include_partial_weeks=True)
        included_actual = list(zip(
            included["ds"].dt.strftime("%Y-%m-%d"),
            included["y"].astype(int),
        ))
        self.assertEqual(included_actual, [
            ("2024-12-23", 2),
            ("2024-12-30", 7),
            ("2025-01-06", 0),
            ("2025-01-13", 0),
            ("2025-01-20", 5),
        ])
        self.assertTrue(all(pd.Timestamp(day).weekday() == 0 for day, _ in actual))

    def test_daily_and_weekly_forecast_horizons_are_future_and_sequential(self):
        daily = build_forecast_dates(pd.Timestamp("2025-01-31"), "D", HORIZONS["D"])
        weekly = build_forecast_dates(pd.Timestamp("2025-01-20"), "W", HORIZONS["W"])
        self.assertEqual(len(daily), 7)
        self.assertEqual(len(weekly), 4)
        self.assertEqual(daily[0].isoformat(), "2025-02-01")
        self.assertEqual(weekly, [
            pd.Timestamp("2025-01-27").date(),
            pd.Timestamp("2025-02-03").date(),
            pd.Timestamp("2025-02-10").date(),
            pd.Timestamp("2025-02-17").date(),
        ])
        self.assertTrue(all(right > left for left, right in zip(daily, daily[1:])))
        self.assertTrue(all(right > left for left, right in zip(weekly, weekly[1:])))
        self.assertTrue(all(day.weekday() == 0 for day in weekly))
        self.assertGreater(daily[0], pd.Timestamp("2025-01-31").date())
        self.assertGreater(weekly[0], pd.Timestamp("2025-01-20").date())

    def test_model_runner_rejects_wrong_length_empty_nonfinite_and_negative_outputs(self):
        invalid_outputs = [
            np.array([]),
            np.array([1.0] * 6),
            np.array([1.0] * 8),
            np.array([1.0, np.nan] + [1.0] * 5),
            np.array([1.0, np.inf] + [1.0] * 5),
            np.array([1.0, -1.0] + [1.0] * 5),
        ]
        for output in invalid_outputs:
            with self.subTest(output=output), patch(
                "app.services.forecasting_v2.model_runner._get_forecast_function",
                return_value=lambda _values, _horizon, current=output: current,
            ):
                with self.assertRaises(ValueError):
                    run_forecast_model("mock", [1, 2], 7, "D")

    def test_model_exception_is_not_converted_to_a_valid_model_output(self):
        with patch(
            "app.services.forecasting_v2.model_runner._get_forecast_function",
            return_value=lambda _values, _horizon: (_ for _ in ()).throw(RuntimeError("model failed")),
        ):
            with self.assertRaisesRegex(RuntimeError, "model failed"):
                run_forecast_model("mock", [1, 2], 7, "D")

    def test_save_predictions_rejects_invalid_forecast_before_any_database_write(self):
        class NoWriteDb:
            calls = []

            def execute(self, *args, **kwargs):
                self.calls.append((args, kwargs))

        for output in ([1, np.nan], [1, np.inf], [1, -1], []):
            with self.subTest(output=output):
                db = NoWriteDb()
                dates = [pd.Timestamp("2025-04-01").date()] * len(output)
                with self.assertRaises(ValueError):
                    save_predictions(db, "product-1", dates, output, "mock", "D")
                self.assertEqual(db.calls, [])

    def test_metrics_match_mae_rmse_and_wape_definition(self):
        mae, rmse, wape = calculate_metrics([1, 2, 3], [2, 2, 5])
        self.assertEqual(mae, 1.0)
        self.assertAlmostEqual(rmse, np.sqrt(5 / 3))
        self.assertEqual(wape, 50.0)

    def test_metrics_reject_empty_mismatched_and_nonfinite_inputs(self):
        invalid_pairs = [([], []), ([], [1]), ([1], []), ([1, np.nan], [1, 2]), ([1, 2], [1, np.inf])]
        for actual, predicted in invalid_pairs:
            with self.subTest(actual=actual, predicted=predicted):
                with self.assertRaises(ValueError):
                    calculate_metrics(actual, predicted)

    def test_zero_actual_total_makes_wape_undefined_not_a_number(self):
        mae, rmse, wape = calculate_metrics([0, 0], [1, 2])
        self.assertEqual(mae, 1.5)
        self.assertAlmostEqual(rmse, np.sqrt(2.5))
        self.assertIsNone(wape)

    def test_insufficient_history_selects_explicit_naive_fallback(self):
        resolution = run_adaptive_evaluation(np.array([2.0, 3.0]), "W")
        self.assertEqual(resolution.selected_model, "naive")
        self.assertEqual(resolution.evaluation_status, "insufficient_data")
        forecast = generate_forecast(
            "product-1", "W", [2, 3],
            ModelSelection("product-1", "weekly", "naive", resolution.selection_reason, None, None, None, 0),
            strategy="adaptive_selection", fallback_required=True,
            evaluation_status=resolution.evaluation_status,
        )
        self.assertEqual(forecast.model_used, "naive")
        self.assertTrue(forecast.fallback_used)
        self.assertEqual(forecast.evaluation_status, "insufficient_data")
        self.assertEqual(len(forecast.forecast), HORIZONS["W"])

    def test_all_candidate_failures_still_return_explicit_naive_fallback(self):
        history = np.arange(1, 17, dtype=float)
        with patch(
            "app.services.forecasting_v2.adaptive_selection.validation.run_forecast_model",
            side_effect=RuntimeError("candidate failed"),
        ):
            best, results, reason = evaluate_candidates(history, "W")
        self.assertIsNone(best)
        self.assertEqual(results, [])
        self.assertEqual(reason, "all_candidate_models_failed")

        with patch(
            "app.services.forecasting_v2.adaptive_selection.evaluator.evaluate_candidates",
            return_value=(None, [], "all_candidate_models_failed"),
        ):
            resolution = run_adaptive_evaluation(history, "W")
        self.assertEqual(resolution.selected_model, "naive")
        self.assertEqual(resolution.evaluation_status, "failed")
        forecast = generate_forecast(
            "product-1", "W", history,
            ModelSelection("product-1", "weekly", "naive", resolution.selection_reason, None, None, None, 0),
            strategy="adaptive_selection", fallback_required=True,
            evaluation_status=resolution.evaluation_status,
        )
        self.assertEqual(forecast.model_used, "naive")
        self.assertTrue(forecast.fallback_used)
        self.assertEqual(forecast.evaluation_status, "failed")

    def test_runtime_model_failure_uses_valid_naive_fallback_explicitly(self):
        def model_function(name, _frequency):
            if name == "sma":
                return lambda _values, _horizon: (_ for _ in ()).throw(RuntimeError("selected model failed"))
            return lambda _values, horizon: np.full(horizon, 4.0)

        selection = ModelSelection("product-1", "daily", "sma", "selected", 1, 2, 10, 6)
        with patch("app.services.forecasting_v2.model_runner._get_forecast_function", side_effect=model_function):
            forecast = generate_forecast("product-1", "D", [1, 2, 3], selection, "static_registry")
        self.assertEqual(forecast.model_selected, "sma")
        self.assertEqual(forecast.model_used, "naive")
        self.assertTrue(forecast.fallback_used)
        self.assertEqual(forecast.strategy, "runtime_fallback")
        self.assertEqual(len(forecast.forecast), HORIZONS["D"])

    def test_invalid_naive_fallback_raises_instead_of_returning_forecast(self):
        def model_function(name, _frequency):
            if name == "sma":
                return lambda _values, _horizon: (_ for _ in ()).throw(RuntimeError("selected model failed"))
            return lambda _values, horizon: np.full(horizon, -1.0)

        selection = ModelSelection("product-1", "daily", "sma", "selected", 1, 2, 10, 6)
        with patch("app.services.forecasting_v2.model_runner._get_forecast_function", side_effect=model_function):
            with self.assertRaisesRegex(ValueError, "negatif"):
                generate_forecast("product-1", "D", [1, 2, 3], selection, "static_registry")

    def test_invalid_history_is_rejected_before_model_selection(self):
        selection = ModelSelection("product-1", "daily", "naive", "selected", None, None, None, 0)
        for history in ([], [1, np.nan], [1, np.inf], [1, -1]):
            with self.subTest(history=history), self.assertRaises(ValueError):
                generate_forecast("product-1", "D", history, selection)


if __name__ == "__main__":
    unittest.main()
