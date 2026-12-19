"""MF-04.4 Phase 0 golden regression tests for the current production
(``legacy_production``) forecasting selection behavior.

These tests use deterministic histories and fake persistence only. They do not
modify production selection, static registries, formulas, or configuration.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import numpy as np
import pandas as pd
import pytest

from app.services.forecasting_v2 import forecast_engine
from app.services.forecasting_v2 import model_registry
from app.services.forecasting_v2.adaptive_selection import evaluator
from app.services.forecasting_v2.adaptive_selection import selection_service
from app.services.forecasting_v2.adaptive_selection import validation as adaptive_validation
from app.services.forecasting_v2.adaptive_selection.validation import (
    ModelEvaluation,
    evaluate_candidates,
    evaluate_model,
    get_candidate_models,
)
from app.services.forecasting_v2.forecast_engine import HORIZONS, generate_forecast
from app.services.forecasting_v2.model_registry import ModelSelection
from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    STATIC_REGISTRY_EVALUATION_VERSION,
    is_current_selection_version,
)

BASE_ADAPTIVE = ["naive", "sma", "wma", "ses", "holt", "croston", "sba", "tsb"]
DAILY_EXTENDED = ["holt_winters_7", "sarima_7"]
WEEKLY_WITH_ARIMA = BASE_ADAPTIVE + ["arima"]


class FakeResult:
    def __init__(self, first=None):
        self.value = first

    def mappings(self):
        return self

    def first(self):
        return self.value


class FakeSelectionDb:
    def __init__(self, row=None, fail_writes=False):
        self.row = row
        self.fail_writes = fail_writes
        self.flush_count = 0
        self.insert_params = []

    def execute(self, statement, params=None):
        query = str(statement)
        if 'INSERT INTO "ForecastModelSelection"' in query:
            if self.fail_writes:
                raise RuntimeError("mock persistence failure")
            params = params or {}
            self.insert_params.append(dict(params))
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


def adaptive_result(
    *,
    selected="wma",
    status="success",
    data_points=20,
    evaluated_at=None,
):
    return evaluator.AdaptiveSelectionResult(
        selected_model=selected,
        selection_reason="mock-walk-forward-wape",
        evaluation_status=status,
        validation_mae=2.0 if status == "success" else None,
        validation_rmse=3.0 if status == "success" else None,
        validation_wape=20.0 if status == "success" else None,
        n_predictions=8 if status == "success" else 0,
        folds=2 if status == "success" else 0,
        data_points=data_points,
        evaluated_at=evaluated_at or datetime.now(timezone.utc),
        candidate_results=tuple(),
    )


def test_production_candidate_registry_thresholds_and_no_prophet():
    assert get_candidate_models("D", 34) == BASE_ADAPTIVE
    assert get_candidate_models("D", 35) == BASE_ADAPTIVE + DAILY_EXTENDED
    assert get_candidate_models("D", 49) == BASE_ADAPTIVE + DAILY_EXTENDED
    assert get_candidate_models("D", 50) == BASE_ADAPTIVE + DAILY_EXTENDED + ["arima"]

    assert get_candidate_models("W", 49) == BASE_ADAPTIVE
    assert get_candidate_models("W", 50) == WEEKLY_WITH_ARIMA
    for frequency in ("D", "W"):
        for n_points in (1, 8, 34, 35, 49, 50, 100):
            candidates = get_candidate_models(frequency, n_points)
            assert "prophet" not in candidates
            assert len(candidates) == len(set(candidates))
    for n_points in (1, 34, 35, 49, 50, 100):
        assert "holt_winters_7" not in get_candidate_models("W", n_points)
        assert "sarima_7" not in get_candidate_models("W", n_points)
    assert HORIZONS == {"D": 7, "W": 4}


def test_production_wape_first_ordering_with_finite_wape(monkeypatch):
    values = np.ones(35, dtype=float)
    metrics = {
        "alpha": ModelEvaluation("alpha", 3.0, 10.0, 10.0, 14, 2),
        "beta": ModelEvaluation("beta", 2.0, 9.0, 10.0, 14, 2),
        "zeta": ModelEvaluation("zeta", 2.0, 9.0, 10.0, 14, 2),
        "naive": ModelEvaluation("naive", 5.0, 5.0, 20.0, 14, 2),
    }
    monkeypatch.setattr(
        adaptive_validation,
        "get_candidate_models",
        lambda _frequency, _n_points: ["alpha", "beta", "zeta", "naive"],
    )
    monkeypatch.setattr(
        adaptive_validation,
        "evaluate_model",
        lambda model_name, _values, _frequency: metrics[model_name],
    )

    best, results, reason = evaluate_candidates(values, "D")

    assert reason == "lowest_walk_forward_wape_then_mae_rmse"
    assert [item.model_name for item in results] == ["beta", "zeta", "alpha", "naive"]
    assert best.model_name == "beta"


def test_production_wape_undefined_selects_by_mae_then_rmse(monkeypatch):
    values = np.ones(35, dtype=float)
    metrics = {
        "alpha": ModelEvaluation("alpha", 1.0, 3.0, None, 14, 2),
        "beta": ModelEvaluation("beta", 2.0, 1.0, None, 14, 2),
        "naive": ModelEvaluation("naive", 1.0, 5.0, None, 14, 2),
    }
    monkeypatch.setattr(
        adaptive_validation,
        "get_candidate_models",
        lambda _frequency, _n_points: ["alpha", "beta", "naive"],
    )
    monkeypatch.setattr(
        adaptive_validation,
        "evaluate_model",
        lambda model_name, _values, _frequency: metrics[model_name],
    )

    best, results, reason = evaluate_candidates(values, "D")

    assert reason == "wape_undefined_selected_by_mae_then_rmse"
    assert [item.model_name for item in results] == ["alpha", "naive", "beta"]
    assert best.model_name == "alpha"


def test_production_zero_actual_total_yields_undefined_wape(monkeypatch):
    values = np.zeros(35, dtype=float)
    calls = []

    def fake_runner(model_name, y_train, horizon, frequency="D"):
        calls.append((model_name, len(y_train), horizon, frequency))
        return np.zeros(horizon) if model_name == "naive" else np.ones(horizon)

    monkeypatch.setattr(
        adaptive_validation,
        "get_candidate_models",
        lambda _frequency, _n_points: ["naive", "sma"],
    )
    monkeypatch.setattr(adaptive_validation, "run_forecast_model", fake_runner)

    best, results, reason = evaluate_candidates(values, "D")

    assert reason == "wape_undefined_selected_by_mae_then_rmse"
    assert best is not None and best.model_name == "naive"
    assert best.wape is None
    assert {item.wape for item in results} == {None}
    assert calls == [("naive", 21, 7, "D"), ("naive", 28, 7, "D"), ("sma", 21, 7, "D"), ("sma", 28, 7, "D")]


@pytest.mark.parametrize(
    ("frequency", "history_values", "expected_lengths", "horizon"),
    [
        ("D", np.arange(1, 36, dtype=float), [21, 28], 7),
        ("W", np.arange(1, 17, dtype=float), [8, 12], 4),
    ],
)
def test_production_evaluate_model_uses_last_two_complete_horizons(
    monkeypatch,
    frequency,
    history_values,
    expected_lengths,
    horizon,
):
    calls = []

    def fake_runner(model_name, y_train, horizon, frequency):
        calls.append((model_name, len(y_train), horizon, frequency))
        return np.full(horizon, float(y_train[-1]))

    monkeypatch.setattr(adaptive_validation, "run_forecast_model", fake_runner)

    result = evaluate_model("sma", history_values, frequency)

    assert calls == [
        ("sma", expected_lengths[0], horizon, frequency),
        ("sma", expected_lengths[1], horizon, frequency),
    ]
    assert result.model_name == "sma"
    assert result.folds == 2
    assert result.n_predictions == 2 * horizon
    assert result.mae >= 0.0
    assert result.rmse >= 0.0


@pytest.mark.parametrize(
    ("frequency", "length", "reason_prefix"),
    [("D", 34, "insufficient_history:34<35"), ("W", 15, "insufficient_history:15<16")],
)
def test_production_insufficient_history_selects_explicit_naive_fallback(
    frequency,
    length,
    reason_prefix,
):
    resolution = evaluator.run_adaptive_evaluation(np.ones(length), frequency)
    assert resolution.selected_model == "naive"
    assert resolution.evaluation_status == "insufficient_data"
    assert resolution.selection_reason.startswith(reason_prefix)
    assert resolution.validation_mae is None
    assert resolution.validation_rmse is None
    assert resolution.validation_wape is None
    assert resolution.n_predictions == 0
    assert resolution.folds == 0


def test_production_all_candidate_failure_selects_naive_failed_status(monkeypatch):
    monkeypatch.setattr(
        adaptive_validation,
        "run_forecast_model",
        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("candidate failed")),
    )
    resolution = evaluator.run_adaptive_evaluation(np.arange(1, 17, dtype=float), "W")
    assert resolution.selected_model == "naive"
    assert resolution.evaluation_status == "failed"
    assert resolution.selection_reason == "all_candidate_models_failed"
    assert resolution.validation_mae is None
    assert resolution.n_predictions == 0
    assert resolution.folds == 0


def test_production_runtime_model_failure_uses_naive_fallback(monkeypatch):
    def fake_runner(model_name, _values, horizon, frequency="D"):
        if model_name == "sma":
            raise RuntimeError("selected model failed")
        if model_name == "naive":
            return np.full(horizon, 4.0)
        raise AssertionError(model_name)

    monkeypatch.setattr(forecast_engine, "run_forecast_model", fake_runner)
    selection = ModelSelection(
        "product-1", "daily", "sma", "selected", 1.0, 2.0, 10.0, 6
    )
    result = generate_forecast(
        "product-1", "D", [1.0, 2.0, 3.0], selection, strategy="adaptive_selection"
    )
    assert result.model_selected == "sma"
    assert result.model_used == "naive"
    assert result.fallback_used is True
    assert result.strategy == "runtime_fallback"
    assert result.forecast == tuple([4.0] * 7)
    assert result.selection_reason == "selected"
    assert result.validation_mae == 1.0
    assert result.validation_rmse == 2.0
    assert result.validation_wape == 10.0
    assert result.n_predictions == 6


def test_production_daily_static_registry_and_weekly_disabled():
    selection = model_registry.get_daily_model("06edb72f1e0c64b14c5b79353f7abea3")
    assert selection is not None
    assert selection.product_id == "06edb72f1e0c64b14c5b79353f7abea3"
    assert selection.frequency == "daily"
    assert selection.model_name == "sma"
    assert selection.selection_reason == "best_validation_mae"
    assert selection.n_predictions == 112
    assert selection.validation_mae == pytest.approx(0.6811224489795918)
    assert selection.validation_rmse == pytest.approx(0.8481672919312798)
    assert selection.validation_wape == pytest.approx(123.0414746543779)
    assert model_registry.get_daily_model("unknown-product") is None
    assert model_registry.WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE is False

    with patch.object(
        selection_service,
        "get_weekly_model",
        side_effect=AssertionError("weekly static registry must stay disabled"),
    ):
        assert selection_service._get_static_selection("06edb72f1e0c64b14c5b79353f7abea3", "W") is None


def test_production_static_daily_resolution_persists_legacy_static_metadata():
    db = FakeSelectionDb()
    history = [1.0, 2.0, 3.0]
    resolution = selection_service.resolve_selection(
        db,
        "06edb72f1e0c64b14c5b79353f7abea3",
        "D",
        history,
    )
    assert resolution.selection.model_name == "sma"
    assert resolution.strategy == "static_registry"
    assert resolution.fallback_required is False
    assert resolution.evaluation_status == "success"
    assert resolution.evaluation_version == STATIC_REGISTRY_EVALUATION_VERSION
    assert resolution.evaluated_at is None
    assert resolution.decision_recorded_at is not None
    assert db.flush_count == 1
    assert db.row["strategy"] == "static_registry"
    assert db.row["evaluationVersion"] == STATIC_REGISTRY_EVALUATION_VERSION
    assert db.row["selectedModel"] == "sma"
    assert db.row["dataVersion"] == selection_service._data_fingerprint(history)


def test_production_weekly_disabled_static_uses_adaptive_and_persists(monkeypatch):
    db = FakeSelectionDb()
    result = adaptive_result(selected="wma")
    history = [1.0] * 20
    with patch.object(
        selection_service,
        "get_weekly_model",
        side_effect=AssertionError("weekly static registry must stay disabled"),
    ), patch.object(
        selection_service,
        "run_adaptive_evaluation",
        return_value=result,
    ) as evaluate:
        resolution = selection_service.resolve_selection(db, "product-1", "W", history)

    evaluate.assert_called_once()
    assert resolution.selection.model_name == "wma"
    assert resolution.strategy == "adaptive_selection"
    assert resolution.fallback_required is False
    assert resolution.evaluation_version == ADAPTIVE_EVALUATION_VERSION
    assert resolution.decision_recorded_at is not None
    assert db.flush_count == 1
    assert db.row["strategy"] == "adaptive_selection"
    assert db.row["evaluationVersion"] == ADAPTIVE_EVALUATION_VERSION
    assert db.row["dataVersion"] == selection_service._data_fingerprint(history)
    assert db.row["dataPoints"] == len(history)


def test_production_version_constants_and_currentness_policy():
    assert ADAPTIVE_EVALUATION_VERSION == "adaptive-iso-week-v2"
    assert STATIC_REGISTRY_EVALUATION_VERSION == "static-registry-v1"

    assert is_current_selection_version("D", "static_registry", STATIC_REGISTRY_EVALUATION_VERSION)
    assert not is_current_selection_version("W", "static_registry", STATIC_REGISTRY_EVALUATION_VERSION)
    assert is_current_selection_version("D", "adaptive_selection", ADAPTIVE_EVALUATION_VERSION)
    assert is_current_selection_version("W", "adaptive_selection", ADAPTIVE_EVALUATION_VERSION)
    assert not is_current_selection_version("W", "adaptive_selection", "v1")
    assert not is_current_selection_version("D", "other_strategy", ADAPTIVE_EVALUATION_VERSION)


def test_production_fingerprint_age_growth_and_legacy_none_reevaluation():
    history = [1.0, 2.0, 3.0]
    fp = selection_service._data_fingerprint(
        history, dates=["2024-01-01", "2024-01-02", "2024-01-03"]
    )
    assert fp == selection_service._data_fingerprint(
        history, dates=["2024-01-01", "2024-01-02", "2024-01-03"]
    )
    assert fp != selection_service._data_fingerprint(
        history, dates=["2024-01-01", "2024-01-02", "2024-01-04"]
    )
    assert fp != selection_service._data_fingerprint([1.0, 2.0, 4.0], dates=["2024-01-01", "2024-01-02", "2024-01-03"])

    now = datetime.now(timezone.utc)
    saved = {
        "strategy": "adaptive_selection",
        "evaluationVersion": ADAPTIVE_EVALUATION_VERSION,
        "dataVersion": fp,
        "dataPoints": 20,
        "evaluatedAt": now - timedelta(days=1),
    }
    assert selection_service._should_reevaluate(saved, 20, fp) is False
    assert selection_service._should_reevaluate(saved, 27, fp) is False
    assert selection_service._should_reevaluate(saved, 28, fp) is True
    assert selection_service._should_reevaluate({**saved, "evaluatedAt": now - timedelta(days=30)}, 20, fp) is True
    assert selection_service._should_reevaluate(saved, 20, "different-fingerprint") is True
    assert selection_service._should_reevaluate({**saved, "dataVersion": None}, 20, "different-fingerprint") is False
    assert selection_service._should_reevaluate({**saved, "strategy": "static_registry"}, 20, fp) is True
    assert selection_service._should_reevaluate({**saved, "evaluationVersion": "v1"}, 20, fp) is True


def test_production_persistence_reload_and_fingerprint_reevaluation(monkeypatch):
    db = FakeSelectionDb()
    first_result = adaptive_result(selected="wma", data_points=3)
    history = [1.0, 2.0, 3.0]
    with patch.object(selection_service, "_get_static_selection", return_value=None), patch.object(
        selection_service,
        "run_adaptive_evaluation",
        return_value=first_result,
    ) as evaluate:
        first = selection_service.resolve_selection(db, "product-1", "W", history)

    evaluate.assert_called_once()
    assert first.selection.model_name == "wma"
    assert first.strategy == "adaptive_selection"
    assert first.evaluation_version == ADAPTIVE_EVALUATION_VERSION
    assert db.flush_count == 1
    assert db.row["selectedModel"] == "wma"
    assert db.row["dataPoints"] == 3
    assert db.row["dataVersion"] == selection_service._data_fingerprint(history)

    with patch.object(selection_service, "_get_static_selection", return_value=None), patch.object(
        selection_service,
        "run_adaptive_evaluation",
        side_effect=AssertionError("fresh matching selection must not reevaluate"),
    ):
        second = selection_service.resolve_selection(db, "product-1", "W", history)
    assert second.selection.model_name == "wma"
    assert db.flush_count == 1

    updated_result = adaptive_result(selected="tsb", data_points=3)
    new_history = [1.0, 2.0, 4.0]
    with patch.object(selection_service, "_get_static_selection", return_value=None), patch.object(
        selection_service,
        "run_adaptive_evaluation",
        return_value=updated_result,
    ) as reevaluate:
        third = selection_service.resolve_selection(db, "product-1", "W", new_history)

    reevaluate.assert_called_once()
    assert third.selection.model_name == "tsb"
    assert db.flush_count == 2
    assert db.row["selectedModel"] == "tsb"
    assert db.row["dataVersion"] == selection_service._data_fingerprint(new_history)


def test_production_persistence_failure_is_not_hidden():
    db = FakeSelectionDb(fail_writes=True)
    with patch.object(selection_service, "_get_static_selection", return_value=None), patch.object(
        selection_service,
        "run_adaptive_evaluation",
        return_value=adaptive_result(selected="wma"),
    ):
        with pytest.raises(RuntimeError, match="mock persistence failure"):
            selection_service.resolve_selection(db, "product-1", "W", [1.0] * 20)
    assert db.row is None
