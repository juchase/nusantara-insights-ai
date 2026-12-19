"""MF-04.4 Phase 3 versioned offline validation runner.

Compares legacy_phase36, legacy_production, and explicit robust_v2 evaluation
using validation-only fixtures. It never loads the Olist dataset, the final
Phase 36 test split, database persistence, or historical Phase 36 artifacts.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = AI_SERVICE_ROOT.parent
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

import numpy as np
import pandas as pd

from app.services.backtesting.holdout_backtest_engine import (
    run_holdout_rolling_origin_backtest,
)
from app.services.forecasting_v2.adaptive_selection import selection_core as core
from app.services.forecasting_v2.forecast_engine import HORIZONS
from app.services.forecasting_v2.model_runner import run_forecast_model
from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    ROBUST_V2_EVALUATION_VERSION,
    STATIC_REGISTRY_EVALUATION_VERSION,
)
from scripts import mf04_4_phase0_validation_harness as phase0

DEFAULT_FIXTURE = phase0.DEFAULT_FIXTURE
DEFAULT_OUTPUT_DIR = (
    AI_SERVICE_ROOT
    / "backtesting_results"
    / "mf04_4_phase3_validation_v1"
)
ARTIFACT_NAME = "validation_results.json"
PHASE36_DIR = AI_SERVICE_ROOT / "backtesting_results" / "phase36"
PHASE0_BASELINE_DIR = (
    AI_SERVICE_ROOT
    / "backtesting_results"
    / "mf04_4_phase0_baseline_v1"
)
PROTECTED_DIRS = (PHASE36_DIR, PHASE0_BASELINE_DIR)
POLICY_MODES = ("legacy_phase36", "legacy_production", "robust_v2")
PHASE3_SOURCE_PATHS = (
    "ai-service/app/services/forecasting_v2/adaptive_selection/selection_core.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/validation.py",
    "ai-service/app/services/backtesting/validation_selection.py",
    "ai-service/app/services/forecasting_v2/selection_policy.py",
    "ai-service/app/services/forecasting_v2/model_runner.py",
    "ai-service/app/services/forecasting_v2/model_registry.py",
    "ai-service/app/services/forecasting_v2/forecast_engine.py",
    "ai-service/scripts/run_phase36_validation.py",
    "ai-service/scripts/run_phase36_test.py",
    "ai-service/scripts/mf04_4_phase0_validation_harness.py",
    "ai-service/scripts/mf04_4_phase3_validation_runner.py",
)


class ArtifactExistsError(FileExistsError):
    """Raised when a Phase 3 artifact exists and --force was not supplied."""


def sha256_file(path: Path) -> str:
    return phase0.sha256_file(path)


def collect_source_hashes() -> dict[str, dict[str, str | None]]:
    hashes: dict[str, dict[str, str | None]] = {}
    for relative_path in PHASE3_SOURCE_PATHS:
        path = REPO_ROOT / relative_path
        if not path.is_file():
            hashes[relative_path] = {"sha256": None, "status": "missing"}
        else:
            hashes[relative_path] = {
                "sha256": sha256_file(path),
                "status": "present",
            }
    return hashes


def assert_safe_output_dir(output_dir: Path) -> Path:
    resolved = output_dir.resolve()
    for protected in PROTECTED_DIRS:
        protected_resolved = protected.resolve()
        if resolved == protected_resolved or resolved.is_relative_to(protected_resolved):
            raise ValueError(
                f"Phase 3 runner output must not be written inside {protected_resolved}."
            )
    if resolved.exists() and not resolved.is_dir():
        raise ValueError(f"Output path is not a directory: {resolved}")
    return resolved


def write_artifact_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    temporary_path = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, path)
    except Exception:
        try:
            temporary_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _git_metadata() -> dict[str, Any]:
    metadata: dict[str, Any] = {"commit_sha": None, "branch": None, "dirty": None}
    try:
        metadata["commit_sha"] = subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        metadata["branch"] = subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "--abbrev-ref", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        status = subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "status", "--porcelain"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        metadata["dirty"] = bool(status.strip())
    except Exception:
        pass
    return metadata


def _package_versions() -> dict[str, str | None]:
    return phase0.package_versions()


def _round(value: Any, digits: int = 10) -> Any:
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return round(value, digits)
    if isinstance(value, dict):
        return {str(key): _round(item, digits) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_round(item, digits) for item in value]
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        numeric = float(value)
        return None if not math.isfinite(numeric) else round(numeric, digits)
    if isinstance(value, (np.bool_,)):
        return bool(value)
    if value is pd.NA or value is pd.NaT:
        return None
    if isinstance(value, (pd.Timestamp, datetime,)):
        return value.isoformat()
    if isinstance(value, (str, int, bool)) or value is None:
        return value
    return str(value)


def _bias_dict(diagnostics: core.BiasDiagnostics) -> dict[str, Any]:
    return {
        "convention": "bias = mean(predicted - actual)",
        "mean_bias": diagnostics.mean_bias,
        "absolute_bias": diagnostics.absolute_bias,
        "demand_scale": diagnostics.demand_scale,
        "bias_relative_to_scale": diagnostics.bias_relative_to_scale,
        "n_observations": diagnostics.n_observations,
        "n_folds": diagnostics.n_folds,
        "bias_by_fold": [
            {"fold_index": index, "bias": value}
            for index, value in diagnostics.bias_by_fold
        ],
        "observations_by_fold": [
            {"fold_index": index, "n_observations": count}
            for index, count in diagnostics.observations_by_fold
        ],
        "bias_by_horizon_step": [
            {"horizon_step": step, "bias": value}
            for step, value in diagnostics.bias_by_horizon_step
        ],
        "observations_by_horizon_step": [
            {"horizon_step": step, "n_observations": count}
            for step, count in diagnostics.observations_by_horizon_step
        ],
    }


def _fold_dict(fold: core.FoldMetrics) -> dict[str, Any]:
    return {
        "fold_index": fold.fold_index,
        "mae": fold.mae,
        "rmse": fold.rmse,
        "wape": fold.wape,
        "bias": fold.bias,
        "n_predictions": fold.n_predictions,
    }


def _pooled_metrics_dict(evaluation: core.RobustCandidateEvaluation) -> dict[str, Any]:
    return {
        "mae": evaluation.mae,
        "rmse": evaluation.rmse,
        "wape": evaluation.wape,
        "bias": evaluation.bias.mean_bias,
        "n_predictions": evaluation.n_predictions,
        "n_folds": evaluation.n_folds,
    }


def _stability_diagnostic_dict(
    candidate: core.RobustCandidateEvaluation | None,
    naive: core.RobustCandidateEvaluation | None,
) -> dict[str, Any] | None:
    if candidate is None or naive is None:
        return None
    try:
        candidate_folds = {fold.fold_index: fold for fold in candidate.folds}
        naive_folds = {fold.fold_index: fold for fold in naive.folds}
    except Exception:
        return {"status": "insufficient_evidence", "reasons": ["fold_diagnostics_invalid"]}
    common = sorted(set(candidate_folds) & set(naive_folds))
    if not common or set(candidate_folds) != set(naive_folds):
        return {"status": "insufficient_evidence", "reasons": ["fold_diagnostics_missing"]}
    improved = tied = worse = 0
    relative = []
    for fold_index in common:
        candidate_mae = candidate_folds[fold_index].mae
        naive_mae = naive_folds[fold_index].mae
        if candidate_mae < naive_mae:
            improved += 1
        elif candidate_mae == naive_mae:
            tied += 1
        else:
            worse += 1
        if naive_mae > 0:
            relative.append((naive_mae - candidate_mae) / naive_mae)
        elif candidate_mae == 0:
            relative.append(0.0)
        else:
            relative.append(-math.inf)
    return {
        "status": "diagnostic_only",
        "folds_compared": len(common),
        "improved_folds": improved,
        "tied_folds": tied,
        "worse_folds": worse,
        "improvement_fraction": improved / len(common),
        "mean_relative_improvement": float(np.mean(relative)),
    }


def _validate_forecast_values(values, horizon: int, model_name: str) -> list[float]:
    array = np.asarray(values, dtype=float)
    if array.ndim != 1 or len(array) != horizon:
        raise ValueError(f"Forecast {model_name} panjang/horizon tidak valid.")
    if not np.isfinite(array).all():
        raise ValueError(f"Forecast {model_name} mengandung NaN/infinity.")
    if (array < 0).any():
        raise ValueError(f"Forecast {model_name} mengandung nilai negatif.")
    return [float(value) for value in array]


def _forecast_once(
    forecast_runner: Callable,
    model_name: str,
    train_values: Sequence[float],
    horizon: int,
    code: str,
) -> list[float]:
    predicted = forecast_runner(model_name, np.asarray(train_values, dtype=float), horizon, code)
    return _validate_forecast_values(predicted, horizon, model_name)


def _predictions_to_observations(
    predictions: pd.DataFrame,
) -> list[core.ForecastObservation]:
    observations = []
    for fold_id, group in predictions.groupby("fold", sort=True):
        ordered = group.sort_values("ds")
        for step, row in enumerate(ordered.itertuples(index=False), start=1):
            observations.append(
                core.ForecastObservation(
                    actual=float(row.y_true),
                    predicted=float(row.y_pred),
                    fold_index=int(fold_id),
                    horizon_step=step,
                )
            )
    return observations


def _fold_metric_rows(fold_metrics: pd.DataFrame) -> list[dict[str, Any]]:
    records = []
    for row in fold_metrics.sort_values(["fold", "status"]).itertuples(index=False):
        records.append(
            {
                "fold_index": int(row.fold),
                "status": str(row.status),
                "error": None if pd.isna(row.error) else str(row.error),
                "mae": None if pd.isna(row.mae) else float(row.mae),
                "rmse": None if pd.isna(row.rmse) else float(row.rmse),
                "wape": None if pd.isna(row.wape) else float(row.wape),
                "bias": None if pd.isna(row.bias) else float(row.bias),
            }
        )
    return records


def _candidate_record(
    *,
    model_name: str,
    eligible: bool,
    status: str,
    reasons: Sequence[str] = (),
    evaluation: core.RobustCandidateEvaluation | None = None,
    folds: Sequence[dict[str, Any]] = (),
    selected: bool = False,
    stability_vs_naive: Mapping[str, Any] | None = None,
    eligibility: core.EligibilityDecision | None = None,
    stability: core.StabilityAssessment | None = None,
    bias_risk: core.BiasRiskAssessment | None = None,
    rejection_reasons: Sequence[str] = (),
) -> dict[str, Any]:
    return {
        "model_name": model_name,
        "eligible": eligible,
        "status": status,
        "reasons": list(reasons),
        "selected": selected,
        "pooled_metrics": _pooled_metrics_dict(evaluation) if evaluation else None,
        "folds": list(folds) if folds else ([_fold_dict(fold) for fold in evaluation.folds] if evaluation else []),
        "bias_diagnostics": _bias_dict(evaluation.bias) if evaluation else None,
        "stability_vs_naive": stability_vs_naive,
        "eligibility": (
            {
                "eligible": eligibility.eligible,
                "status": eligibility.status,
                "reasons": list(eligibility.reasons),
            }
            if eligibility
            else None
        ),
        "stability": (
            {
                "status": stability.status,
                "folds_compared": stability.folds_compared,
                "improved_folds": stability.improved_folds,
                "tied_folds": stability.tied_folds,
                "worse_folds": stability.worse_folds,
                "improvement_fraction": stability.improvement_fraction,
                "mean_relative_improvement": stability.mean_relative_improvement,
                "reasons": list(stability.reasons),
            }
            if stability
            else None
        ),
        "bias_risk": (
            {
                "status": bias_risk.status,
                "persistent_positive_bias": bias_risk.persistent_positive_bias,
                "candidate_mean_bias": bias_risk.candidate_mean_bias,
                "naive_mean_bias": bias_risk.naive_mean_bias,
                "bias_excess_vs_naive": bias_risk.bias_excess_vs_naive,
                "candidate_bias_relative_to_scale": bias_risk.candidate_bias_relative_to_scale,
                "naive_bias_relative_to_scale": bias_risk.naive_bias_relative_to_scale,
                "relative_bias_excess_vs_naive": bias_risk.relative_bias_excess_vs_naive,
                "n_observations": bias_risk.n_observations,
                "n_folds": bias_risk.n_folds,
                "reasons": list(bias_risk.reasons),
            }
            if bias_risk
            else None
        ),
        "rejection_reasons": list(rejection_reasons),
    }


def _evaluate_phase36_product(
    product_id: str,
    product: dict[str, Any],
    code: str,
    forecast_runner: Callable,
) -> tuple[dict[str, Any], list[core.ForecastObservation]]:
    frequency_label = "daily" if code == "D" else "weekly"
    horizon = HORIZONS[code]
    min_train = 28 if code == "D" else 12
    train, validation = phase0.fixture_frames(product)
    candidate_names = core.phase36_candidates(frequency_label)
    models = {
        name: (
            lambda train_values, forecast_horizon, model_name=name: _forecast_once(
                forecast_runner,
                model_name,
                train_values,
                forecast_horizon,
                code,
            )
        )
        for name in candidate_names
    }
    predictions, fold_metrics = run_holdout_rolling_origin_backtest(
        history_df=train[["ds", "y"]],
        evaluation_df=validation[["ds", "y"]],
        models=models,
        horizon=horizon,
        min_train_size=min_train,
        step_size=horizon,
    )
    expected_folds = len(validation) // horizon
    expected_observations = expected_folds * horizon
    evaluations: dict[str, core.RobustCandidateEvaluation] = {}
    observations_by_name: dict[str, list[core.ForecastObservation]] = {}
    candidate_records: dict[str, dict[str, Any]] = {}
    for name in candidate_names:
        model_folds = fold_metrics[fold_metrics["model"] == name] if not fold_metrics.empty else pd.DataFrame()
        model_predictions = predictions[predictions["model"] == name] if not predictions.empty else pd.DataFrame()
        successful_folds = int(model_folds["status"].eq("success").sum()) if not model_folds.empty else 0
        complete = (
            successful_folds == expected_folds
            and len(model_predictions) == expected_observations
            and model_predictions["ds"].nunique() == expected_observations
        )
        if complete:
            observations = _predictions_to_observations(model_predictions)
            evaluation = core.build_candidate_robust_evaluation(name, observations)
            evaluations[name] = evaluation
            observations_by_name[name] = observations
            candidate_records[name] = _candidate_record(
                model_name=name,
                eligible=True,
                status="eligible",
                evaluation=evaluation,
            )
        else:
            reasons = [f"incomplete_fold_coverage:{successful_folds}/{expected_folds}"]
            failed_rows = model_folds[model_folds["status"] == "failed"] if not model_folds.empty else pd.DataFrame()
            if not failed_rows.empty and failed_rows["error"].notna().any():
                reasons.append(f"fold_failed:{str(failed_rows['error'].dropna().iloc[0])[:160]}")
            candidate_records[name] = _candidate_record(
                model_name=name,
                eligible=False,
                status="ineligible",
                reasons=reasons,
                folds=_fold_metric_rows(model_folds),
            )
    if evaluations:
        rows = [
            {
                "model": name,
                "mae": evaluation.mae,
                "rmse": evaluation.rmse,
                "wape": evaluation.wape,
                "n_predictions": evaluation.n_predictions,
            }
            for name, evaluation in evaluations.items()
        ]
        decision = core.select_phase36_candidate(rows, naive_model="naive")
        selected_model = decision.model_name
        selection_reason = decision.selection_reason
        fallback_applied = decision.fallback_applied
        fallback_reason = decision.selection_reason if fallback_applied else None
        selection_status = "selected" if selected_model is not None else "insufficient_evidence"
    else:
        selected_model = None
        selection_reason = "no_complete_model"
        fallback_applied = False
        fallback_reason = "no_complete_model"
        selection_status = "insufficient_evidence"
    naive_evaluation = evaluations.get("naive")
    for name, record in candidate_records.items():
        record["selected"] = selected_model == name
        if name in evaluations:
            record["stability_vs_naive"] = _stability_diagnostic_dict(
                evaluations[name], naive_evaluation
            )
    selected_observations = (
        observations_by_name.get(selected_model, [])
        if selected_model is not None
        else []
    )
    product_result = {
        "product_id": product_id,
        "frequency": code,
        "horizon": horizon,
        "n_folds": expected_folds,
        "n_validation_observations": int(len(validation)),
        "selection_status": selection_status,
        "selected_model": selected_model,
        "selection_reason": selection_reason,
        "fallback_applied": fallback_applied,
        "fallback_reason": fallback_reason,
        "candidate_count": len(candidate_names),
        "candidates": [
            candidate_records[name] for name in candidate_names
        ],
    }
    return product_result, selected_observations


def _evaluate_production_product(
    product_id: str,
    product: dict[str, Any],
    code: str,
    forecast_runner: Callable,
) -> tuple[dict[str, Any], list[core.ForecastObservation]]:
    horizon = HORIZONS[code]
    min_train = core.MIN_TRAIN_POINTS[code]
    folds_count = core.MIN_VALIDATION_FOLDS
    train, validation = phase0.fixture_frames(product)
    combined = (
        pd.concat([train[["ds", "y"]], validation[["ds", "y"]]], ignore_index=True)
        .sort_values("ds")
        .reset_index(drop=True)
    )
    values = combined["y"].to_numpy(dtype=float)
    required_points = min_train + folds_count * horizon
    candidate_names = core.production_candidates(code, len(values))
    if len(values) < required_points:
        reason = f"insufficient_history:{len(values)}<{required_points}"
        candidate_records = [
            _candidate_record(
                model_name=name,
                eligible=False,
                status="ineligible",
                reasons=(reason,),
            )
            for name in candidate_names
        ]
        return (
            {
                "product_id": product_id,
                "frequency": code,
                "horizon": horizon,
                "n_folds": 0,
                "n_history_observations": int(len(values)),
                "selection_status": "insufficient_evidence",
                "selected_model": "naive",
                "selection_reason": reason,
                "fallback_applied": True,
                "fallback_reason": reason,
                "candidate_count": len(candidate_names),
                "candidates": candidate_records,
            },
            [],
        )
    fold_specs = core.build_last_complete_horizon_folds(
        len(values),
        horizon=horizon,
        folds=folds_count,
        min_train_points=min_train,
    )
    evaluations: dict[str, core.RobustCandidateEvaluation] = {}
    observations_by_name: dict[str, list[core.ForecastObservation]] = {}
    candidate_records: dict[str, dict[str, Any]] = {}
    for name in candidate_names:
        observations = []
        fold_statuses = []
        try:
            for fold in fold_specs:
                predicted = _forecast_once(
                    forecast_runner,
                    name,
                    values[:fold.train_end],
                    horizon,
                    code,
                )
                actual = values[fold.test_start:fold.test_end]
                for step, (actual_value, predicted_value) in enumerate(
                    zip(actual, predicted), start=1
                ):
                    observations.append(
                        core.ForecastObservation(
                            actual=float(actual_value),
                            predicted=predicted_value,
                            fold_index=fold.fold_index,
                            horizon_step=step,
                        )
                    )
                fold_statuses.append(
                    {
                        "fold_index": fold.fold_index,
                        "status": "success",
                        "n_predictions": len(predicted),
                    }
                )
        except Exception as exc:
            fold_statuses.append(
                {
                    "fold_index": fold_specs[len(fold_statuses)].fold_index
                    if len(fold_statuses) < len(fold_specs)
                    else -1,
                    "status": "failed",
                    "error": f"{type(exc).__name__}: {str(exc)[:160]}",
                }
            )
            candidate_records[name] = _candidate_record(
                model_name=name,
                eligible=False,
                status="failed",
                reasons=(f"candidate_failed:{type(exc).__name__}:{str(exc)[:160]}",),
                folds=fold_statuses,
            )
            continue
        evaluation = core.build_candidate_robust_evaluation(name, observations)
        evaluations[name] = evaluation
        observations_by_name[name] = observations
        candidate_records[name] = _candidate_record(
            model_name=name,
            eligible=True,
            status="eligible",
            evaluation=evaluation,
        )
    if evaluations:
        model_evaluations = [
            core.ModelEvaluation(
                model_name=name,
                mae=evaluation.mae,
                rmse=evaluation.rmse,
                wape=evaluation.wape,
                n_predictions=evaluation.n_predictions,
                folds=evaluation.n_folds,
            )
            for name, evaluation in evaluations.items()
        ]
        ranked, reason = core.rank_production_evaluations(model_evaluations)
        selected_evaluation = ranked[0]
        selected_model = selected_evaluation.model_name
        selection_reason = reason
        fallback_applied = False
        fallback_reason = None
        selection_status = "selected"
    else:
        selected_model = "naive"
        selection_reason = "all_candidate_models_failed"
        fallback_applied = True
        fallback_reason = selection_reason
        selection_status = "failed"
    naive_evaluation = evaluations.get("naive")
    for name, record in candidate_records.items():
        record["selected"] = selected_model == name
        if name in evaluations:
            record["stability_vs_naive"] = _stability_diagnostic_dict(
                evaluations[name], naive_evaluation
            )
    selected_observations = observations_by_name.get(selected_model, [])
    return (
        {
            "product_id": product_id,
            "frequency": code,
            "horizon": horizon,
            "n_folds": folds_count,
            "n_history_observations": int(len(values)),
            "selection_status": selection_status,
            "selected_model": selected_model,
            "selection_reason": selection_reason,
            "fallback_applied": fallback_applied,
            "fallback_reason": fallback_reason,
            "candidate_count": len(candidate_names),
            "candidates": [candidate_records[name] for name in candidate_names],
        },
        selected_observations,
    )


def _evaluate_robust_v2_product(
    product_id: str,
    product: dict[str, Any],
    code: str,
    forecast_runner: Callable,
    config: core.RobustV2PolicyConfig,
) -> tuple[dict[str, Any], list[core.ForecastObservation]]:
    horizon = HORIZONS[code]
    train, validation = phase0.fixture_frames(product)
    candidate_names = core.production_candidates(
        code, len(train) + len(validation)
    )
    min_train = len(train)
    models = {
        name: (
            lambda train_values, forecast_horizon, model_name=name: _forecast_once(
                forecast_runner,
                model_name,
                train_values,
                forecast_horizon,
                code,
            )
        )
        for name in candidate_names
    }
    predictions, fold_metrics = run_holdout_rolling_origin_backtest(
        history_df=train[["ds", "y"]],
        evaluation_df=validation[["ds", "y"]],
        models=models,
        horizon=horizon,
        min_train_size=min_train,
        step_size=horizon,
    )
    expected_folds = len(validation) // horizon
    expected_observations = expected_folds * horizon
    evaluations: dict[str, core.RobustCandidateEvaluation] = {}
    observations_by_name: dict[str, list[core.ForecastObservation]] = {}
    complete_flags: dict[str, bool] = {}
    incomplete_reasons: dict[str, list[str]] = {}
    incomplete_folds: dict[str, list[dict[str, Any]]] = {}
    for name in candidate_names:
        model_folds = fold_metrics[fold_metrics["model"] == name] if not fold_metrics.empty else pd.DataFrame()
        model_predictions = predictions[predictions["model"] == name] if not predictions.empty else pd.DataFrame()
        successful_folds = int(model_folds["status"].eq("success").sum()) if not model_folds.empty else 0
        complete = (
            successful_folds == expected_folds
            and len(model_predictions) == expected_observations
            and model_predictions["ds"].nunique() == expected_observations
        )
        complete_flags[name] = complete
        if complete:
            observations = _predictions_to_observations(model_predictions)
            evaluation = core.build_candidate_robust_evaluation(name, observations)
            evaluations[name] = evaluation
            observations_by_name[name] = observations
        else:
            reasons = [f"incomplete_fold_coverage:{successful_folds}/{expected_folds}"]
            failed_rows = model_folds[model_folds["status"] == "failed"] if not model_folds.empty else pd.DataFrame()
            if not failed_rows.empty and failed_rows["error"].notna().any():
                reasons.append(f"fold_failed:{str(failed_rows['error'].dropna().iloc[0])[:160]}")
            incomplete_reasons[name] = reasons
            incomplete_folds[name] = _fold_metric_rows(model_folds)
    diagnostics = core.compute_training_history_diagnostics(train["y"].to_numpy(dtype=float))
    selection = core.select_robust_v2_candidate(
        list(evaluations.values()),
        training_diagnostics=diagnostics,
        config=config,
        naive_model="naive",
    )
    assessments_by_name = {
        assessment.model_name: assessment
        for assessment in selection.assessments
    }
    candidate_records: list[dict[str, Any]] = []
    for name in candidate_names:
        if not complete_flags[name]:
            candidate_records.append(
                _candidate_record(
                    model_name=name,
                    eligible=False,
                    status="ineligible",
                    reasons=incomplete_reasons[name],
                    folds=incomplete_folds[name],
                    selected=selection.selected_model == name,
                )
            )
            continue
        evaluation = evaluations[name]
        assessment = assessments_by_name.get(name)
        if assessment is not None:
            candidate_records.append(
                _candidate_record(
                    model_name=name,
                    eligible=assessment.eligibility.eligible,
                    status=assessment.eligibility.status,
                    reasons=assessment.eligibility.reasons,
                    evaluation=evaluation,
                    selected=selection.selected_model == name,
                    eligibility=assessment.eligibility,
                    stability=assessment.stability,
                    bias_risk=assessment.bias_risk,
                    rejection_reasons=assessment.rejection_reasons,
                )
            )
        else:
            candidate_records.append(
                _candidate_record(
                    model_name=name,
                    eligible=True,
                    status="baseline",
                    reasons=(),
                    evaluation=evaluation,
                    selected=selection.selected_model == name,
                )
            )
    if selection.fallback_applied:
        assessment_statuses = [
            assessment.eligibility.status
            for assessment in selection.assessments
        ] + [
            assessment.stability.status
            for assessment in selection.assessments
        ] + [
            assessment.bias_risk.status
            for assessment in selection.assessments
        ]
        fallback_reason = selection.fallback_reason or ""
        insufficient_tokens = (
            "insufficient_evidence",
            "threshold_missing",
            "threshold_evidence_missing",
            "training_diagnostics_missing",
            "bias_diagnostics_missing",
            "fold_diagnostics_missing",
            "naive_candidate_missing",
            "no_candidate_evaluations",
        )
        if (
            "insufficient_evidence" in assessment_statuses
            or any(token in fallback_reason for token in insufficient_tokens)
        ):
            selection_status = "insufficient_evidence"
        else:
            selection_status = "safeguards_rejected"
    else:
        selection_status = "selected"
    return (
        {
            "product_id": product_id,
            "frequency": code,
            "horizon": horizon,
            "n_folds": expected_folds,
            "n_validation_observations": int(len(validation)),
            "selection_status": selection_status,
            "selected_model": selection.selected_model,
            "selection_reason": selection.selection_reason,
            "fallback_applied": selection.fallback_applied,
            "fallback_reason": selection.fallback_reason,
            "policy_mode": selection.policy_mode,
            "policy_version": selection.policy_version,
            "training_diagnostics": {
                "n_observations": diagnostics.n_observations,
                "positive_demand_events": diagnostics.positive_demand_events,
                "zero_demand_periods": diagnostics.zero_demand_periods,
                "adi": diagnostics.adi,
                "cv2": diagnostics.cv2,
                "demand_pattern": diagnostics.demand_pattern,
            },
            "candidate_count": len(candidate_names),
            "candidates": candidate_records,
        },
        observations_by_name.get(selection.selected_model, []),
    )


def _aggregate_frequency(
    product_results: Sequence[dict[str, Any]],
    selected_observations: Sequence[core.ForecastObservation],
) -> dict[str, Any]:
    candidate_records = [
        candidate
        for product in product_results
        for candidate in product.get("candidates", [])
    ]
    status_counts = Counter(product["selection_status"] for product in product_results)
    model_counts = Counter(product["selected_model"] for product in product_results)
    product_metrics = []
    for product in product_results:
        selected_model = product["selected_model"]
        for candidate in product["candidates"]:
            if candidate["model_name"] == selected_model and candidate["pooled_metrics"]:
                product_metrics.append(candidate["pooled_metrics"])
                break
    if selected_observations:
        actual = np.asarray([item.actual for item in selected_observations], dtype=float)
        predicted = np.asarray([item.predicted for item in selected_observations], dtype=float)
        mae, rmse, wape = core.calculate_metrics(actual, predicted)
        pooled_selected = {
            "mae": mae,
            "rmse": rmse,
            "wape": wape,
            "bias": float(np.mean(predicted - actual)),
            "n_observations": len(selected_observations),
        }
    else:
        pooled_selected = None
    return {
        "product_count": len(product_results),
        "selection_status_counts": dict(sorted(status_counts.items())),
        "selected_model_counts": {
            str(key): int(value) for key, value in sorted(model_counts.items(), key=lambda item: str(item[0]))
        },
        "fallback_count": sum(1 for product in product_results if product["fallback_applied"]),
        "candidate_count": len(candidate_records),
        "eligible_candidate_count": sum(1 for candidate in candidate_records if candidate["eligible"]),
        "ineligible_candidate_count": sum(1 for candidate in candidate_records if not candidate["eligible"]),
        "insufficient_evidence_candidate_count": sum(
            1
            for candidate in candidate_records
            if candidate["status"] == "insufficient_evidence"
        ),
        "selected_pooled_metrics": pooled_selected,
        "mean_product_selected_mae": (
            float(np.mean([metric["mae"] for metric in product_metrics]))
            if product_metrics
            else None
        ),
        "limitations": [
            "Synthetic validation-only fixture; final Phase 36 test set is not accessed.",
            "No database, API, persistence, or historical Phase 36 artifact is accessed.",
            "robust_v2 uses only explicitly supplied validation policy configs; no threshold is approved by default.",
        ],
    }


def _default_robust_v2_configs() -> dict[str, core.RobustV2PolicyConfig]:
    return {
        "D": core.RobustV2PolicyConfig(frequency="D"),
        "W": core.RobustV2PolicyConfig(frequency="W"),
    }


def _parse_robust_v2_configs(raw: Mapping[str, Any] | None) -> dict[str, core.RobustV2PolicyConfig]:
    if raw is None:
        return _default_robust_v2_configs()
    configs = _default_robust_v2_configs()
    for key, value in raw.items():
        code = str(key).upper()
        if code not in {"D", "W"}:
            raise ValueError(f"Unknown robust_v2 config frequency: {key}")
        data = dict(value)
        data["frequency"] = code
        evidence_data = data.get("evidence")
        if isinstance(evidence_data, Mapping):
            data["evidence"] = core.ThresholdEvidence(**dict(evidence_data))
        patterns = data.get("sba_allowed_demand_patterns")
        if isinstance(patterns, list):
            data["sba_allowed_demand_patterns"] = tuple(patterns)
        configs[code] = core.RobustV2PolicyConfig(**data)
    return configs


def _serialize_config(config: core.RobustV2PolicyConfig) -> dict[str, Any]:
    return {
        "frequency": config.frequency,
        "sba_min_history_observations": config.sba_min_history_observations,
        "sba_min_positive_demand_events": config.sba_min_positive_demand_events,
        "sba_allowed_demand_patterns": list(config.sba_allowed_demand_patterns)
        if config.sba_allowed_demand_patterns is not None
        else None,
        "sba_min_complete_folds": config.sba_min_complete_folds,
        "min_fold_improvement_fraction": config.min_fold_improvement_fraction,
        "min_mean_relative_improvement": config.min_mean_relative_improvement,
        "max_positive_bias_relative_to_scale": config.max_positive_bias_relative_to_scale,
        "max_positive_bias_excess_vs_naive": config.max_positive_bias_excess_vs_naive,
        "evidence": (
            {
                "source_data": config.evidence.source_data,
                "sample_products": config.evidence.sample_products,
                "validation_folds": config.evidence.validation_folds,
                "false_exclusion_count": config.evidence.false_exclusion_count,
                "fallback_impact": config.evidence.fallback_impact,
            }
            if config.evidence is not None
            else None
        ),
    }


def _policy_configuration(
    fixture: Mapping[str, Any],
    robust_configs: Mapping[str, core.RobustV2PolicyConfig],
) -> dict[str, Any]:
    phase36 = {}
    production = {}
    for frequency in ("daily", "weekly"):
        code = "D" if frequency == "daily" else "W"
        phase36[frequency] = {
            "candidate_models": core.phase36_candidates(frequency),
            "horizon": HORIZONS[code],
            "min_train_size": 28 if code == "D" else 12,
            "selection_order": ["mae", "rmse", "wape", "model"],
            "fallback": "naive when non-naive mae >= naive mae",
        }
        product_ids = sorted(fixture[frequency]["products"])
        production[frequency] = {
            "product_configs": {
                product_id: {
                    "history_points": len(fixture[frequency]["products"][product_id]["train"]["y"])
                    + len(fixture[frequency]["products"][product_id]["validation"]["y"]),
                    "candidate_models": core.production_candidates(
                        code,
                        len(fixture[frequency]["products"][product_id]["train"]["y"])
                        + len(fixture[frequency]["products"][product_id]["validation"]["y"]),
                    ),
                }
                for product_id in product_ids
            },
            "horizon": HORIZONS[code],
            "min_history_points": core.MIN_TRAIN_POINTS[code]
            + core.MIN_VALIDATION_FOLDS * HORIZONS[code],
            "validation_folds": core.MIN_VALIDATION_FOLDS,
            "selection_order": ["wape", "mae", "rmse", "model"],
            "fallback": "naive candidate; explicit insufficient_history/failed fallback",
        }
    return {
        "legacy_phase36": phase36,
        "legacy_production": production,
        "robust_v2": {
            "evaluation_only": True,
            "production_default": False,
            "configs": {
                code: _serialize_config(config)
                for code, config in sorted(robust_configs.items())
            },
            "selection": "explicit robust_v2 policy config; default thresholds None => insufficient_evidence",
        },
    }


def _evaluate_all(
    fixture: Mapping[str, Any],
    *,
    forecast_runner: Callable,
    robust_v2_configs: Mapping[str, core.RobustV2PolicyConfig],
) -> dict[str, Any]:
    policies: dict[str, Any] = {}
    for policy_mode in POLICY_MODES:
        policy_result: dict[str, Any] = {}
        for frequency in ("daily", "weekly"):
            code = "D" if frequency == "daily" else "W"
            product_results = []
            selected_observations = []
            for product_id in sorted(fixture[frequency]["products"]):
                product = fixture[frequency]["products"][product_id]
                if policy_mode == "legacy_phase36":
                    product_result, observations = _evaluate_phase36_product(
                        product_id, product, code, forecast_runner
                    )
                elif policy_mode == "legacy_production":
                    product_result, observations = _evaluate_production_product(
                        product_id, product, code, forecast_runner
                    )
                else:
                    product_result, observations = _evaluate_robust_v2_product(
                        product_id,
                        product,
                        code,
                        forecast_runner,
                        robust_v2_configs[code],
                    )
                product_results.append(product_result)
                selected_observations.extend(observations)
            aggregate = _aggregate_frequency(product_results, selected_observations)
            policy_result[frequency] = {
                "frequency": frequency,
                "code": code,
                "horizon": HORIZONS[code],
                "products": {
                    product["product_id"]: product for product in product_results
                },
                "aggregate": aggregate,
            }
        policies[policy_mode] = policy_result
    return policies


def _run_identifier(
    *,
    fixture_sha: str,
    config: Mapping[str, Any],
    source_hashes: Mapping[str, Any],
    commit_sha: str | None,
) -> str:
    seed = json.dumps(
        {
            "fixture_sha256": fixture_sha,
            "config": config,
            "source_hashes": source_hashes,
            "commit_sha": commit_sha,
        },
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return "mf04-4-phase3-" + hashlib.sha256(seed.encode("utf-8")).hexdigest()[:12]


def run_validation_runner(
    *,
    fixture_path: Path = DEFAULT_FIXTURE,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    force: bool = False,
    forecast_runner: Callable = run_forecast_model,
    robust_v2_configs: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    safe_output = assert_safe_output_dir(output_dir)
    artifact_path = safe_output / ARTIFACT_NAME
    if artifact_path.exists() and not force:
        raise ArtifactExistsError(
            f"Phase 3 artifact already exists at {artifact_path}; use --force to overwrite explicitly."
        )
    fixture = phase0.load_validation_fixture(fixture_path)
    configs = _parse_robust_v2_configs(robust_v2_configs)
    policy_configuration = _policy_configuration(fixture, configs)
    source_hashes = collect_source_hashes()
    missing_sources = sorted(
        path for path, details in source_hashes.items() if details["status"] != "present"
    )
    git_metadata = _git_metadata()
    fixture_sha = sha256_file(fixture_path)
    policies = _evaluate_all(
        fixture,
        forecast_runner=forecast_runner,
        robust_v2_configs=configs,
    )
    run_id = _run_identifier(
        fixture_sha=fixture_sha,
        config={"fixture_version": fixture["fixture_version"], "policies": policy_configuration},
        source_hashes=source_hashes,
        commit_sha=git_metadata.get("commit_sha"),
    )
    timestamp = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    limitations = [
        "Offline synthetic validation-only fixture; final Phase 36 test set is not accessed.",
        "No Olist dataset, database, API, or persistence layer is accessed.",
        "Historical Phase 36 artifacts and Phase 0 baseline are not modified.",
        "robust_v2 is evaluation-only/opt-in and not production default.",
        "No robust_v2 numeric threshold is approved by default; missing evidence is reported as insufficient_evidence.",
        "Actual model fitting may emit non-fatal numerical convergence warnings.",
    ]
    payload = {
        "run": {
            "run_id": run_id,
            "timestamp": timestamp,
        },
        "provenance": {
            "phase": "mf04-4-phase3",
            "baseline_version": "mf04_4_phase3_validation_v1",
            "git": git_metadata,
            "python": {
                "version": sys.version,
                "executable": sys.executable,
            },
            "packages": _package_versions(),
            "inputs": {
                "dataset_used": False,
                "dataset_sha256": None,
                "fixture_path": str(fixture_path),
                "fixture_sha256": fixture_sha,
                "fixture_version": fixture["fixture_version"],
                "random_seed": None,
            },
            "source_hashes": source_hashes,
            "missing_source_files": missing_sources,
            "command": [sys.executable, *sys.argv],
            "policy_modes": list(POLICY_MODES),
            "policy_configuration": policy_configuration,
            "policy_versions": {
                "legacy_phase36": "legacy_phase36",
                "legacy_production": ADAPTIVE_EVALUATION_VERSION,
                "robust_v2": ROBUST_V2_EVALUATION_VERSION,
                "static_registry": STATIC_REGISTRY_EVALUATION_VERSION,
            },
            "frequency_horizon": {
                "daily": {"horizon": HORIZONS["D"]},
                "weekly": {"horizon": HORIZONS["W"]},
            },
            "output_artifact_paths": [str(artifact_path)],
            "final_test_access": False,
            "database_access": False,
            "historical_phase36_artifacts_modified": False,
            "production_default": "legacy_production",
            "robust_v2_evaluation_only": True,
        },
        "policies": policies,
        "limitations": limitations,
    }
    serialized = json.dumps(_round(payload), indent=2, sort_keys=False, ensure_ascii=False)
    write_artifact_atomic(artifact_path, serialized)
    return payload


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run MF-04.4 Phase 3 versioned offline validation comparison."
    )
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument(
        "--robust-v2-config",
        type=Path,
        default=None,
        help="Optional JSON mapping D/W to robust_v2 policy config with evidence metadata.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Explicitly replace an existing Phase 3 artifact atomically.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    robust_configs = (
        json.loads(args.robust_v2_config.read_text(encoding="utf-8"))
        if args.robust_v2_config
        else None
    )
    try:
        run_validation_runner(
            fixture_path=args.fixture.resolve(),
            output_dir=args.output_dir,
            force=args.force,
            robust_v2_configs=robust_configs,
        )
    except ArtifactExistsError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    print(f"MF-04.4 Phase 3 validation artifact wrote: {(args.output_dir / ARTIFACT_NAME).resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
