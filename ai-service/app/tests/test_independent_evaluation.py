import unittest
from datetime import datetime, timezone
from unittest.mock import patch

import numpy as np
import pandas as pd

from app.services.forecasting_v2.adaptive_selection.evaluator import AdaptiveSelectionResult
from app.services.forecasting_v2.forecast_engine import HORIZONS
from app.services.forecasting_v2.independent_evaluation import (
    INDEPENDENT_EVALUATION_VERSION,
    evaluate_independently,
)
from app.services.forecasting_v2.selection_policy import ADAPTIVE_EVALUATION_VERSION


def successful_selection(model="sma", frequency="D"):
    return AdaptiveSelectionResult(
        selected_model=model,
        selection_reason="walk-forward selection on training prefix",
        evaluation_status="success",
        validation_mae=101.0,
        validation_rmse=102.0,
        validation_wape=103.0,
        n_predictions=14 if frequency == "D" else 8,
        folds=2,
        data_points=35 if frequency == "D" else 16,
        evaluated_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
        candidate_results=tuple(),
    )


class IndependentEvaluationTests(unittest.TestCase):
    def _run_mocked(self, frequency):
        horizon = HORIZONS[frequency]
        minimum_selection = 35 if frequency == "D" else 16
        values = np.arange(minimum_selection + horizon, dtype=float) + 1
        start = "2025-01-01" if frequency == "D" else "2025-01-06"
        dates = pd.date_range(start, periods=len(values), freq="D" if frequency == "D" else "7D")
        seen = {"selection": None, "models": []}

        def select(train, selected_frequency):
            seen["selection"] = np.asarray(train).copy()
            self.assertEqual(selected_frequency, frequency)
            return successful_selection(frequency=frequency)

        def predict(model, train, requested_horizon, requested_frequency):
            seen["models"].append((model, np.asarray(train).copy(), requested_horizon, requested_frequency))
            return np.full(requested_horizon, 40.0 if model == "sma" else train[-1])

        with patch("app.services.forecasting_v2.independent_evaluation.run_adaptive_evaluation", side_effect=select), patch(
            "app.services.forecasting_v2.independent_evaluation.run_forecast_model", side_effect=predict
        ):
            result = evaluate_independently(values, dates, frequency)
        return result, values, dates, seen

    def test_daily_selection_and_independent_evaluation_use_disjoint_periods(self):
        result, values, dates, seen = self._run_mocked("D")
        horizon = HORIZONS["D"]
        train = values[:-horizon]
        actual = values[-horizon:]

        self.assertEqual(result["status"], "valid")
        self.assertEqual(result["selection"]["metrics"]["mae"], 101.0)
        self.assertEqual(result["selection"]["model_version"], "forecasting_v2:D:sma")
        self.assertEqual(result["selected_model_evaluation"]["model_version"], "forecasting_v2:D:sma")
        self.assertEqual(result["naive_baseline"]["model_version"], "forecasting_v2:D:naive")
        self.assertNotEqual(result["selection"]["metrics"]["mae"], result["selected_model_evaluation"]["metrics"]["mae"])
        self.assertEqual(result["selection"]["training_points"], len(train))
        self.assertEqual(result["training_points"], len(train))
        self.assertEqual(result["testing_points"], horizon)
        self.assertEqual(seen["selection"].tolist(), train.tolist())
        self.assertEqual(result["training_period"]["end"], dates[-horizon - 1].date().isoformat())
        self.assertEqual(result["evaluation_period"]["start"], dates[-horizon].date().isoformat())
        self.assertEqual(result["evaluation_period"]["end"], dates[-1].date().isoformat())
        self.assertLess(result["training_period"]["end"], result["evaluation_period"]["start"])
        for _model, model_train, requested_horizon, requested_frequency in seen["models"]:
            self.assertEqual(model_train.tolist(), train.tolist())
            self.assertEqual(requested_horizon, horizon)
            self.assertEqual(requested_frequency, "D")
        self.assertEqual(result["evaluation_version"], INDEPENDENT_EVALUATION_VERSION)
        self.assertEqual(result["selection_version"], ADAPTIVE_EVALUATION_VERSION)

    def test_weekly_evaluation_uses_same_four_monday_labeled_periods_for_both_models(self):
        result, values, dates, seen = self._run_mocked("W")
        horizon = HORIZONS["W"]
        self.assertEqual(result["status"], "valid")
        self.assertEqual(result["testing_points"], 4)
        self.assertEqual(result["evaluation_period"]["start"], dates[-4].date().isoformat())
        self.assertTrue(all(day.weekday() == 0 for day in dates))
        self.assertEqual([item[0] for item in seen["models"]], ["sma", "naive"])
        self.assertEqual(seen["selection"].tolist(), values[:-4].tolist())
        self.assertTrue(all(item[2] == 4 and item[3] == "W" for item in seen["models"]))

    def test_histories_below_selection_plus_holdout_requirement_are_not_evaluated(self):
        for frequency, needed, start in (("D", 42, "2025-01-01"), ("W", 20, "2025-01-06")):
            with self.subTest(frequency=frequency):
                dates = pd.date_range(start, periods=needed - 1, freq="D" if frequency == "D" else "7D")
                with patch("app.services.forecasting_v2.independent_evaluation.run_adaptive_evaluation") as select, patch(
                    "app.services.forecasting_v2.independent_evaluation.run_forecast_model"
                ) as predict:
                    result = evaluate_independently(np.ones(needed - 1), dates, frequency)
                self.assertEqual(result["status"], "insufficient_history")
                self.assertEqual(result["required_history_points"], needed)
                self.assertIsNone(result["evaluation_period"])
                select.assert_not_called()
                predict.assert_not_called()

    def test_zero_actuals_keep_mae_rmse_but_mark_wape_undefined(self):
        horizon = HORIZONS["D"]
        count = 42
        dates = pd.date_range("2025-01-01", periods=count, freq="D")
        values = np.concatenate([np.ones(count - horizon), np.zeros(horizon)])
        with patch("app.services.forecasting_v2.independent_evaluation.run_adaptive_evaluation", return_value=successful_selection()), patch(
            "app.services.forecasting_v2.independent_evaluation.run_forecast_model", side_effect=lambda _model, _train, h, _freq: np.ones(h)
        ):
            result = evaluate_independently(values, dates, "D")
        self.assertEqual(result["status"], "valid")
        self.assertIsNone(result["selected_model_evaluation"]["metrics"]["wape"])
        self.assertEqual(result["selected_model_evaluation"]["wape_status"], "undefined_zero_actual_total")
        self.assertEqual(result["naive_baseline"]["wape_status"], "undefined_zero_actual_total")

    def test_failed_selection_is_not_reported_as_success_and_baseline_is_labeled_separately(self):
        failed = AdaptiveSelectionResult(
            selected_model="naive", selection_reason="all_candidate_models_failed",
            evaluation_status="failed", validation_mae=None, validation_rmse=None,
            validation_wape=None, n_predictions=0, folds=0, data_points=35,
            evaluated_at=datetime.now(timezone.utc), candidate_results=tuple(),
        )
        dates = pd.date_range("2025-01-01", periods=42, freq="D")
        with patch("app.services.forecasting_v2.independent_evaluation.run_adaptive_evaluation", return_value=failed), patch(
            "app.services.forecasting_v2.independent_evaluation.run_forecast_model", return_value=np.ones(7)
        ):
            result = evaluate_independently(np.ones(42), dates, "D")
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["selection"]["status"], "failed")
        self.assertIsNone(result["selection"]["metrics"])
        self.assertEqual(result["selected_model_evaluation"]["status"], "not_run")
        self.assertEqual(result["naive_baseline"]["status"], "valid")

    def test_invalid_prediction_length_or_nonfinite_output_fails_evaluation(self):
        dates = pd.date_range("2025-01-01", periods=42, freq="D")
        for invalid in (np.ones(6), np.array([1, 2, 3, 4, 5, 6, np.nan])):
            with self.subTest(invalid=invalid), patch(
                "app.services.forecasting_v2.independent_evaluation.run_adaptive_evaluation", return_value=successful_selection()
            ), patch(
                "app.services.forecasting_v2.independent_evaluation.run_forecast_model",
                side_effect=[invalid, np.ones(7)],
            ):
                result = evaluate_independently(np.ones(42), dates, "D")
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["selected_model_evaluation"]["status"], "failed")
            self.assertIsNone(result["selected_model_evaluation"]["metrics"])
            self.assertEqual(result["naive_baseline"]["status"], "valid")

    def test_invalid_or_nonchronological_dates_are_rejected(self):
        values = np.ones(42)
        dates = list(pd.date_range("2025-01-01", periods=42, freq="D"))
        for invalid_dates in (dates[:-1], [*dates[:-1], dates[-2]]):
            with self.subTest(invalid_dates=invalid_dates[-2:]), self.assertRaises(ValueError):
                evaluate_independently(values, invalid_dates, "D")

        gap_dates = list(pd.date_range("2025-01-01", periods=42, freq="D"))
        gap_dates[10:] = [day + pd.Timedelta(days=1) for day in gap_dates[10:]]
        with self.assertRaisesRegex(ValueError, "lengkap"):
            evaluate_independently(values, gap_dates, "D")

        weekly_dates = pd.date_range("2025-01-06", periods=20, freq="7D")
        non_monday = weekly_dates.copy().to_list()
        non_monday[0] += pd.Timedelta(days=1)
        with self.assertRaisesRegex(ValueError, "hari Senin"):
            evaluate_independently(np.ones(20), non_monday, "W")


if __name__ == "__main__":
    unittest.main()
