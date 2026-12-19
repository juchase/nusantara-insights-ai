"""MF-04.4 Phase 1 pure canonical selector, registry, fold, and parity tests."""

from __future__ import annotations

import ast
from pathlib import Path

import numpy as np
import pytest

from app.services.backtesting import validation_selection as phase36_adapter
from app.services.forecasting_v2 import selection_policy
from app.services.forecasting_v2.adaptive_selection import selection_core as core
from app.services.forecasting_v2.adaptive_selection import validation as production_adapter

CORE_PATH = Path(core.__file__)
FORBIDDEN_IMPORTS = {
    "prisma",
    "sqlalchemy",
    "fastapi",
    "psycopg2",
    "forecast_service",
    "prediction_repository",
    "selection_service",
    "app.api",
    "app.services.forecasting_v2.forecast_service",
    "app.services.forecasting_v2.prediction_repository",
    "app.services.forecasting_v2.adaptive_selection.selection_service",
}


def test_policy_modes_and_versions_are_explicit_and_production_default_is_preserved():
    assert core.POLICY_MODE_LEGACY_PHASE36 == "legacy_phase36"
    assert core.POLICY_MODE_LEGACY_PRODUCTION == "legacy_production"
    assert core.POLICY_MODE_ROBUST_V2 == "robust_v2"
    assert core.PRODUCTION_DEFAULT_POLICY_MODE == "legacy_production"

    phase36 = core.resolve_policy_metadata("legacy_phase36")
    production = core.resolve_policy_metadata("legacy_production")
    robust = core.resolve_policy_metadata("robust_v2")
    assert phase36.production_default is False
    assert phase36.evaluation_version == "legacy_phase36"
    assert production.production_default is True
    assert production.evaluation_version == selection_policy.ADAPTIVE_EVALUATION_VERSION
    assert robust.production_default is False
    assert robust.evaluation_version == selection_policy.ROBUST_V2_EVALUATION_VERSION
    assert selection_policy.ROBUST_V2_EVALUATION_VERSION == "robust-v2"
    assert selection_policy.ADAPTIVE_EVALUATION_VERSION == "adaptive-iso-week-v2"
    assert selection_policy.STATIC_REGISTRY_EVALUATION_VERSION == "static-registry-v1"

    with pytest.raises(ValueError, match="Policy mode"):
        core.resolve_policy_metadata("unknown_mode")
    with pytest.raises(ValueError, match="Policy mode"):
        core.validate_policy_mode("unknown_mode")
    assert core.validate_policy_mode("robust_v2") == "robust_v2"


def test_canonical_candidate_registry_matches_legacy_modes_and_thresholds():
    expected_phase36_daily = [
        "naive", "sma", "wma", "ses", "holt", "holt_winters_7",
        "prophet", "sarima_7", "croston", "sba", "tsb",
    ]
    expected_phase36_weekly = [
        "naive", "sma", "wma", "ses", "holt", "prophet",
        "arima", "croston", "sba", "tsb",
    ]
    assert core.phase36_candidates("daily") == expected_phase36_daily
    assert core.phase36_candidates("D") == expected_phase36_daily
    assert core.phase36_candidates("weekly") == expected_phase36_weekly
    assert core.phase36_candidates("W") == expected_phase36_weekly
    with pytest.raises(ValueError):
        core.phase36_candidates("monthly")

    for frequency in ("D", "W"):
        for n_points in (1, 8, 34, 35, 49, 50, 100):
            candidates = core.production_candidates(frequency, n_points)
            assert candidates == production_adapter.get_candidate_models(frequency, n_points)
            assert "prophet" not in candidates
            assert candidates == list(dict.fromkeys(candidates))

    assert core.production_candidates("D", 34) == list(core.BASE_PRODUCTION_CANDIDATES)
    assert core.production_candidates("D", 35) == list(core.BASE_PRODUCTION_CANDIDATES) + [
        "holt_winters_7", "sarima_7",
    ]
    assert core.production_candidates("D", 50) == list(core.BASE_PRODUCTION_CANDIDATES) + [
        "holt_winters_7", "sarima_7", "arima",
    ]
    assert core.production_candidates("W", 49) == list(core.BASE_PRODUCTION_CANDIDATES)
    assert core.production_candidates("W", 50) == list(core.BASE_PRODUCTION_CANDIDATES) + [
        "arima",
    ]
    with pytest.raises(ValueError, match="Frequency"):
        core.production_candidates("M", 50)
    assert core.CANDIDATE_SPECS["prophet"].production_adaptive is False
    assert core.CANDIDATE_SPECS["holt_winters_7"].frequencies == ("D",)
    assert core.CANDIDATE_SPECS["arima"].minimum_points == 50


def test_shared_fold_specification_matches_last_two_complete_horizons():
    daily = core.build_last_complete_horizon_folds(
        35, horizon=7, folds=2, min_train_points=21
    )
    assert [(fold.fold_index, fold.train_end, fold.test_start, fold.test_end) for fold in daily] == [
        (0, 21, 21, 28),
        (1, 28, 28, 35),
    ]
    weekly = core.build_last_complete_horizon_folds(
        16, horizon=4, folds=2, min_train_points=8
    )
    assert [(fold.train_end, fold.test_start, fold.test_end) for fold in weekly] == [
        (8, 8, 12),
        (12, 12, 16),
    ]
    with pytest.raises(ValueError, match="belum mencukupi"):
        core.build_last_complete_horizon_folds(
            34, horizon=7, folds=2, min_train_points=21
        )
    with pytest.raises(ValueError, match="horizon"):
        core.build_last_complete_horizon_folds(
            35, horizon=0, folds=2, min_train_points=21
        )
    with pytest.raises(ValueError, match="folds"):
        core.build_last_complete_horizon_folds(
            35, horizon=7, folds=0, min_train_points=21
        )


def test_pure_metrics_and_production_ranking_contracts():
    mae, rmse, wape = core.calculate_metrics([1, 2, 3], [2, 2, 5])
    assert mae == pytest.approx(1.0)
    assert rmse == pytest.approx(np.sqrt(5 / 3))
    assert wape == pytest.approx(50.0)
    assert core.calculate_metrics([0, 0], [1, 2])[2] is None
    assert production_adapter.calculate_metrics is core.calculate_metrics
    with pytest.raises(ValueError):
        core.calculate_metrics([], [])

    evaluations = [
        core.ModelEvaluation("naive", 5.0, 5.0, 20.0, 14, 2),
        core.ModelEvaluation("alpha", 3.0, 10.0, 10.0, 14, 2),
        core.ModelEvaluation("zeta", 2.0, 9.0, 10.0, 14, 2),
        core.ModelEvaluation("beta", 2.0, 9.0, 10.0, 14, 2),
    ]
    ranked, reason = core.rank_production_evaluations(evaluations)
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"
    assert [item.model_name for item in ranked] == ["beta", "zeta", "alpha", "naive"]

    undefined = [
        core.ModelEvaluation("naive", 1.0, 5.0, None, 14, 2),
        core.ModelEvaluation("alpha", 1.0, 3.0, None, 14, 2),
        core.ModelEvaluation("beta", 2.0, 1.0, None, 14, 2),
    ]
    ranked, reason = core.rank_production_evaluations(undefined)
    assert reason == "wape_undefined_selected_by_mae_then_rmse"
    assert [item.model_name for item in ranked] == ["alpha", "naive", "beta"]
    assert core.select_production_candidate([]) == (None, "all_candidate_models_failed")
    best, reason = core.select_production_candidate(evaluations)
    assert best.model_name == "beta"
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"


def test_phase36_pure_selection_matches_adapter_behavior_and_edge_cases():
    rows = [
        {"model": "alpha", "mae": 1.0, "rmse": 1.0, "wape": 5.0, "n_predictions": 4},
        {"model": "beta", "mae": 1.0, "rmse": 1.0, "wape": 5.0, "n_predictions": 4},
        {"model": "naive", "mae": 5.0, "rmse": 5.0, "wape": 20.0, "n_predictions": 4},
    ]
    decision = core.select_phase36_candidate(rows)
    assert decision.model_name == "alpha"
    assert decision.selection_reason == "best_validation_mae"
    assert decision.fallback_applied is False

    fallback_rows = [
        {"model": "alpha", "mae": 1.0, "rmse": 1.0, "wape": 5.0, "n_predictions": 4},
        {"model": "naive", "mae": 1.0, "rmse": 1.0, "wape": 5.0, "n_predictions": 4},
    ]
    fallback = core.select_phase36_candidate(fallback_rows)
    assert fallback.model_name == "naive"
    assert fallback.selection_reason == "naive_baseline_fallback"
    assert fallback.fallback_applied is True

    unavailable = core.select_phase36_candidate(
        [{"model": "alpha", "mae": 1.0, "rmse": 1.0, "wape": 5.0, "n_predictions": 4}]
    )
    assert unavailable.model_name is None
    assert unavailable.selection_reason == "naive_unavailable"
    assert unavailable.selected_metrics is None

    nan_wape_rows = [
        {"model": "alpha", "mae": 2.0, "rmse": 1.0, "wape": float("nan"), "n_predictions": 4},
        {"model": "beta", "mae": 1.0, "rmse": 3.0, "wape": float("nan"), "n_predictions": 4},
        {"model": "naive", "mae": 4.0, "rmse": 4.0, "wape": float("nan"), "n_predictions": 4},
    ]
    nan_decision = core.select_phase36_candidate(nan_wape_rows)
    assert nan_decision.model_name == "beta"
    assert nan_decision.selection_reason == "best_validation_mae"
    assert phase36_adapter.POLICY_MODE == "legacy_phase36"
    assert production_adapter.POLICY_MODE == "legacy_production"


def test_explicit_policy_dispatch_keeps_robust_v2_shadow_only():
    evaluations = [core.ModelEvaluation("naive", 1.0, 1.0, 5.0, 14, 2)]
    best, reason = core.select_candidate("legacy_production", evaluations)
    assert best.model_name == "naive"
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"

    with pytest.raises(ValueError, match="robust_v2 requires"):
        core.select_candidate("robust_v2", evaluations)

    stub = lambda items: (items[0], "robust_v2_fixture_selector")
    best, reason = core.select_candidate(
        "robust_v2",
        evaluations,
        robust_v2_selector=stub,
    )
    assert best.model_name == "naive"
    assert reason == "robust_v2_fixture_selector"

    with pytest.raises(ValueError, match="legacy_phase36"):
        core.select_candidate("legacy_phase36", evaluations)
    with pytest.raises(ValueError, match="Policy mode"):
        core.select_candidate("unknown", evaluations)


def test_selection_core_has_no_runtime_infrastructure_imports():
    tree = ast.parse(CORE_PATH.read_text(encoding="utf-8"))
    imported_modules = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported_modules.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported_modules.append(node.module)
    assert imported_modules
    for module_name in imported_modules:
        for forbidden in FORBIDDEN_IMPORTS:
            assert forbidden not in module_name
    allowed = {
        "__future__",
        "math",
        "dataclasses",
        "typing",
        "numpy",
        "app.services.forecasting_v2.selection_policy",
    }
    assert set(imported_modules).issubset(allowed), imported_modules
    assert production_adapter.get_candidate_models("D", 35) == core.production_candidates("D", 35)
    assert production_adapter.ModelEvaluation is core.ModelEvaluation
