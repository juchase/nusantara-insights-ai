import unittest
from datetime import datetime, timezone
from unittest.mock import patch

import pandas as pd

from app.services.forecasting_v2.adaptive_selection.evaluator import AdaptiveSelectionResult
from app.services.forecasting_v2.adaptive_selection import selection_service as service
from app.services.forecasting_v2.forecast_engine import ForecastResult
from app.services.forecasting_v2.forecast_service import run_forecast_v2
from app.services.forecasting_v2.model_registry import ModelSelection
from app.services.forecasting_v2.selection_service import resolve_selection as compatibility_resolver
from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    STATIC_REGISTRY_EVALUATION_VERSION,
    datetime_to_iso,
    is_current_selection_version,
)


class FakeResult:
    def __init__(self, first=None):
        self.value = first

    def mappings(self):
        return self

    def first(self):
        return self.value

    def fetchone(self):
        return self.value


class FakeSelectionDb:
    def __init__(self, row=None, fail_writes=False):
        self.row = row
        self.fail_writes = fail_writes
        self.flush_count = 0
        self.committed = False
        self.rolled_back = False
        self.closed = False

    def execute(self, statement, params=None):
        query = str(statement)
        if "INSERT INTO \"ForecastModelSelection\"" in query:
            if self.fail_writes:
                raise RuntimeError("mock persistence failure")
            params = params or {}
            recorded_at = params["evaluated_at"].replace(tzinfo=timezone.utc)
            self.row = {
                "selectedModel": params["selected_model"],
                "selectionReason": params["selection_reason"],
                "validationMae": params["validation_mae"],
                "validationRmse": params["validation_rmse"],
                "validationWape": params["validation_wape"],
                "nPredictions": params["n_predictions"],
                "evaluationStatus": params["evaluation_status"],
                "evaluationVersion": params["evaluation_version"],
                "dataPoints": params["data_points"],
                "dataVersion": params.get("data_version"),
                "evaluatedAt": recorded_at,
                "updatedAt": recorded_at,
                "strategy": params["strategy"],
            }
            return FakeResult()
        if 'SELECT "selectedModel"' in query:
            return FakeResult(self.row)
        return FakeResult(("product-1",))

    def flush(self):
        self.flush_count += 1

    def commit(self):
        self.committed = True

    def rollback(self):
        self.rolled_back = True

    def close(self):
        self.closed = True


def adaptive_result(frequency="W", status="success", selected="wma"):
    return AdaptiveSelectionResult(
        selected_model=selected,
        selection_reason="mock-walk-forward",
        evaluation_status=status,
        validation_mae=2.0 if status == "success" else None,
        validation_rmse=3.0 if status == "success" else None,
        validation_wape=20.0 if status == "success" else None,
        n_predictions=8 if status == "success" else 0,
        folds=2 if status == "success" else 0,
        data_points=20,
        evaluated_at=datetime.now(timezone.utc),
        candidate_results=tuple(),
        candidate_diagnostics=({
            "candidate_name": "wma",
            "evaluation_status": "success",
            "failure_reason": None,
            "pooled_mae": 1.5,
            "pooled_rmse": 2.0,
            "pooled_wape": 12.0,
            "n_predictions": 8,
            "fold_mae": [1.0, 2.0],
            "beats_naive_all_folds": True,
            "rejection_reason": None,
        },),
    )


class SelectionServiceTests(unittest.TestCase):
    def test_legacy_import_path_is_only_a_wrapper_to_the_canonical_resolver(self):
        self.assertIs(compatibility_resolver, service.resolve_selection)

    def test_static_daily_selection_is_persisted_and_reloaded_as_source_of_truth(self):
        db = FakeSelectionDb()
        static = ModelSelection("product-1", "daily", "sma", "registry-choice", 1.0, 2.0, 10.0, 6)
        with patch.object(service, "_get_static_selection", return_value=static):
            resolution = service.resolve_selection(db, "product-1", "D", [1, 2, 3])

        self.assertEqual(db.flush_count, 1)
        self.assertEqual(resolution.strategy, "static_registry")
        self.assertEqual(resolution.diagnostics_status, "not_applicable")
        self.assertEqual(resolution.selection.model_name, "sma")
        self.assertEqual(resolution.evaluation_status, "success")
        self.assertEqual(resolution.evaluation_version, STATIC_REGISTRY_EVALUATION_VERSION)
        self.assertIsNone(resolution.evaluated_at)
        self.assertIsNotNone(resolution.decision_recorded_at)
        self.assertEqual(db.row["selectedModel"], resolution.selection.model_name)

    def test_weekly_static_registry_is_skipped_and_adaptive_result_is_persisted(self):
        db = FakeSelectionDb()
        result = adaptive_result()
        with patch.object(service, "get_weekly_model") as weekly_registry, patch.object(
            service, "run_adaptive_evaluation", return_value=result
        ):
            resolution = service.resolve_selection(db, "product-1", "W", [1] * 20)

        weekly_registry.assert_not_called()
        self.assertEqual(resolution.strategy, "adaptive_selection")
        self.assertEqual(resolution.selection.model_name, "wma")
        self.assertEqual(resolution.evaluation_version, ADAPTIVE_EVALUATION_VERSION)
        self.assertEqual(db.row["evaluationVersion"], ADAPTIVE_EVALUATION_VERSION)
        self.assertEqual(db.row["strategy"], "adaptive_selection")
        self.assertTrue(resolution.diagnostics_available)
        self.assertEqual(resolution.diagnostics_status, "available")
        self.assertEqual(resolution.candidate_diagnostics[0]["candidate_name"], "wma")

    def test_old_weekly_selection_is_recalculated_after_iso_version_change(self):
        old = {
            "selectedModel": "tsb", "selectionReason": "old", "validationMae": 1.0,
            "validationRmse": 2.0, "validationWape": 10.0, "nPredictions": 8,
            "evaluationStatus": "success", "evaluationVersion": "v1", "dataPoints": 20,
            "evaluatedAt": datetime.now(timezone.utc), "updatedAt": datetime.now(timezone.utc),
            "strategy": "adaptive_selection",
        }
        db = FakeSelectionDb(row=old)
        with patch.object(service, "_get_static_selection", return_value=None), patch.object(
            service, "run_adaptive_evaluation", return_value=adaptive_result(selected="sba")
        ) as evaluate:
            resolution = service.resolve_selection(db, "product-1", "W", [1] * 20)

        evaluate.assert_called_once()
        self.assertEqual(resolution.selection.model_name, "sba")
        self.assertEqual(db.row["evaluationVersion"], ADAPTIVE_EVALUATION_VERSION)

    def test_current_adaptive_decision_is_stable_on_repeated_reads(self):
        now = datetime.now(timezone.utc)
        db = FakeSelectionDb(row={
            "selectedModel": "ses", "selectionReason": "saved", "validationMae": 1.0,
            "validationRmse": 2.0, "validationWape": 15.0, "nPredictions": 8,
            "evaluationStatus": "success", "evaluationVersion": ADAPTIVE_EVALUATION_VERSION,
            "dataPoints": 20, "evaluatedAt": now, "updatedAt": now,
            "strategy": "adaptive_selection",
        })
        with patch.object(service, "_get_static_selection", return_value=None), patch.object(
            service, "run_adaptive_evaluation", side_effect=AssertionError("unexpected reevaluation")
        ):
            first = service.resolve_selection(db, "product-1", "W", [1] * 20)
            second = service.resolve_selection(db, "product-1", "W", [1] * 20)

        self.assertEqual(first.selection.model_name, second.selection.model_name)
        self.assertFalse(first.diagnostics_available)
        self.assertEqual(first.diagnostics_status, "not_persisted")
        self.assertEqual(first.candidate_diagnostics, ())
        self.assertEqual(first.decision_recorded_at, second.decision_recorded_at)
        self.assertEqual(db.flush_count, 0)

    def test_changed_history_values_with_same_length_trigger_reevaluation(self):
        now = datetime.now(timezone.utc)
        fingerprint = service._data_fingerprint([1] * 20)
        db = FakeSelectionDb(row={
            "selectedModel": "ses", "selectionReason": "saved", "validationMae": 1.0,
            "validationRmse": 2.0, "validationWape": 15.0, "nPredictions": 8,
            "evaluationStatus": "success", "evaluationVersion": ADAPTIVE_EVALUATION_VERSION,
            "dataPoints": 20, "dataVersion": fingerprint,
            "evaluatedAt": now, "updatedAt": now, "strategy": "adaptive_selection",
        })
        with patch.object(service, "_get_static_selection", return_value=None), patch.object(
            service, "run_adaptive_evaluation", return_value=adaptive_result(selected="tsb")
        ) as evaluate:
            resolution = service.resolve_selection(db, "product-1", "W", [2] * 20)

        evaluate.assert_called_once()
        self.assertEqual(resolution.selection.model_name, "tsb")
        self.assertEqual(
            db.row["dataVersion"],
            service._data_fingerprint([2] * 20),
        )

    def test_unchanged_history_fingerprint_skips_reevaluation(self):
        now = datetime.now(timezone.utc)
        fingerprint = service._data_fingerprint([1] * 20)
        db = FakeSelectionDb(row={
            "selectedModel": "ses", "selectionReason": "saved", "validationMae": 1.0,
            "validationRmse": 2.0, "validationWape": 15.0, "nPredictions": 8,
            "evaluationStatus": "success", "evaluationVersion": ADAPTIVE_EVALUATION_VERSION,
            "dataPoints": 20, "dataVersion": fingerprint,
            "evaluatedAt": now, "updatedAt": now, "strategy": "adaptive_selection",
        })
        with patch.object(service, "_get_static_selection", return_value=None), patch.object(
            service, "run_adaptive_evaluation", side_effect=AssertionError("unexpected reevaluation")
        ):
            resolution = service.resolve_selection(db, "product-1", "W", [1] * 20)

        self.assertEqual(resolution.selection.model_name, "ses")

    def test_insufficient_history_persists_naive_with_non_success_status(self):
        db = FakeSelectionDb()
        with patch.object(service, "_get_static_selection", return_value=None), patch.object(
            service, "run_adaptive_evaluation", return_value=adaptive_result(status="insufficient_data", selected="naive")
        ):
            resolution = service.resolve_selection(db, "product-1", "D", [1, 2])

        self.assertEqual(resolution.selection.model_name, "naive")
        self.assertEqual(resolution.evaluation_status, "insufficient_data")
        self.assertTrue(resolution.fallback_required)
        self.assertEqual(db.row["evaluationStatus"], "insufficient_data")

    def test_persistence_failure_raises_instead_of_returning_unstored_decision(self):
        db = FakeSelectionDb(fail_writes=True)
        static = ModelSelection("product-1", "daily", "sma", "registry-choice", 1.0, 2.0, 10.0, 6)
        with patch.object(service, "_get_static_selection", return_value=static):
            with self.assertRaisesRegex(RuntimeError, "mock persistence failure"):
                service.resolve_selection(db, "product-1", "D", [1, 2, 3])

    def test_currentness_policy_accepts_daily_static_and_adaptive_daily_weekly_only(self):
        self.assertTrue(is_current_selection_version("D", "static_registry", STATIC_REGISTRY_EVALUATION_VERSION))
        self.assertFalse(is_current_selection_version("W", "static_registry", STATIC_REGISTRY_EVALUATION_VERSION))
        self.assertTrue(is_current_selection_version("D", "adaptive_selection", ADAPTIVE_EVALUATION_VERSION))
        self.assertTrue(is_current_selection_version("W", "adaptive_selection", ADAPTIVE_EVALUATION_VERSION))
        self.assertFalse(is_current_selection_version("W", "adaptive_selection", "v1"))

    def test_currentness_policy_marks_mismatched_frequency_strategy_and_version_stale(self):
        stale_combinations = (
            ("W", "static_registry", STATIC_REGISTRY_EVALUATION_VERSION),
            ("D", "static_registry", ADAPTIVE_EVALUATION_VERSION),
            ("D", "adaptive_selection", STATIC_REGISTRY_EVALUATION_VERSION),
            ("W", "adaptive_selection", STATIC_REGISTRY_EVALUATION_VERSION),
            ("M", "adaptive_selection", ADAPTIVE_EVALUATION_VERSION),
            ("D", "other_strategy", ADAPTIVE_EVALUATION_VERSION),
            ("D", "static_registry", None),
        )
        for frequency, strategy, version in stale_combinations:
            with self.subTest(frequency=frequency, strategy=strategy, version=version):
                self.assertFalse(is_current_selection_version(frequency, strategy, version))

    def test_datetime_to_iso_normalizes_non_utc_offsets_and_naive_values_to_utc(self):
        offset_value = datetime.fromisoformat("2026-12-05T14:30:00+07:00")
        naive_value = datetime(2026, 12, 5, 7, 30)

        self.assertEqual(datetime_to_iso(offset_value), "2026-12-05T07:30:00Z")
        self.assertEqual(datetime_to_iso(naive_value), "2026-12-05T07:30:00Z")
        self.assertIsNone(datetime_to_iso(None))

    def test_forecast_response_exposes_same_persisted_selection_metadata(self):
        now = datetime.now(timezone.utc)
        resolution = service.SelectionResolution(
            selection=ModelSelection("product-1", "daily", "sma", "registry-choice", 1.0, 2.0, 10.0, 6),
            strategy="static_registry", fallback_required=False, evaluation_status="success",
            selection_reason="registry-choice", validation_mae=1.0, validation_rmse=2.0,
            validation_wape=10.0, n_predictions=6,
            evaluation_version=STATIC_REGISTRY_EVALUATION_VERSION, evaluated_at=None, decision_recorded_at=now,
        )
        db = FakeSelectionDb()
        forecast = ForecastResult(
            "product-1", "D", "sma", "sma", "static_registry", False, tuple([4.0] * 7),
            "registry-choice", "success", 1.0, 2.0, 10.0, 6,
        )
        history = pd.DataFrame({"ds": [pd.Timestamp("2026-01-01")], "y": [3.0]})
        with patch("app.services.forecasting_v2.forecast_service.SessionLocal", return_value=db), patch(
            "app.services.forecasting_v2.forecast_service.get_daily_sales_history", return_value=history
        ), patch("app.services.forecasting_v2.forecast_service.resolve_selection", return_value=resolution), patch(
            "app.services.forecasting_v2.forecast_service.generate_forecast", return_value=forecast
        ), patch("app.services.forecasting_v2.forecast_service.save_predictions", return_value=7):
            payload = run_forecast_v2("product-1", "D")

        self.assertEqual(payload["strategy"], "static_registry")
        self.assertEqual(payload["model_selected"], "sma")
        self.assertEqual(payload["evaluation_version"], STATIC_REGISTRY_EVALUATION_VERSION)
        self.assertEqual(payload["selection_diagnostics_status"], "not_applicable")
        self.assertEqual(payload["selection_diagnostics"], [])
        self.assertEqual(payload["decision_recorded_at"], now.isoformat().replace("+00:00", "Z"))


if __name__ == "__main__":
    unittest.main()
