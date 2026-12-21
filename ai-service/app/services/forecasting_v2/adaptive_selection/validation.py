from __future__ import annotations

import numpy as np

from app.services.forecasting_v2.adaptive_selection.selection_core import (
    MIN_TRAIN_POINTS,
    MIN_VALIDATION_FOLDS,
    ModelEvaluation,
    POLICY_MODE_LEGACY_PRODUCTION,
    build_last_complete_horizon_folds,
    calculate_metrics,
    production_candidates,
    rank_production_evaluations,
)
from app.services.forecasting_v2.forecast_engine import HORIZONS
from app.services.forecasting_v2.model_runner import run_forecast_model

POLICY_MODE = POLICY_MODE_LEGACY_PRODUCTION


def get_candidate_models(frequency: str, n_points: int) -> list[str]:
    return production_candidates(frequency, n_points)


def evaluate_model(
    model_name: str,
    values: np.ndarray,
    frequency: str,
    folds: int = MIN_VALIDATION_FOLDS,
) -> ModelEvaluation:
    horizon = HORIZONS[frequency]
    min_train = MIN_TRAIN_POINTS[frequency]
    fold_specs = build_last_complete_horizon_folds(
        len(values),
        horizon=horizon,
        folds=folds,
        min_train_points=min_train,
    )

    actual_all: list[float] = []
    predicted_all: list[float] = []
    fold_mae: list[float] = []
    successful_folds = 0

    for fold in fold_specs:
        train = values[:fold.train_end]
        actual = values[fold.test_start:fold.test_end]
        predicted = run_forecast_model(
            model_name=model_name,
            y_train=train,
            horizon=horizon,
            frequency=frequency,
        )
        actual_values = np.asarray(actual, dtype=float)
        predicted_values = np.asarray(predicted, dtype=float)
        actual_all.extend(float(value) for value in actual_values)
        predicted_all.extend(float(value) for value in predicted_values)
        fold_mae.append(float(np.mean(np.abs(actual_values - predicted_values))))
        successful_folds += 1

    if successful_folds != folds:
        raise RuntimeError("Tidak semua fold validasi berhasil.")

    mae, rmse, wape = calculate_metrics(actual_all, predicted_all)
    return ModelEvaluation(
        model_name=model_name,
        mae=mae,
        rmse=rmse,
        wape=wape,
        n_predictions=len(actual_all),
        folds=successful_folds,
        fold_mae=tuple(fold_mae),
    )


def evaluate_candidates_with_diagnostics(history, frequency: str):
    """Evaluate production candidates and retain audit-only candidate outcomes.

    Diagnostics are observational: they do not participate in ranking or
    selection. The legacy three-value ``evaluate_candidates`` contract below
    remains available to existing callers.
    """
    values = np.asarray(history, dtype=float)
    if values.ndim != 1 or not np.isfinite(values).all() or (values < 0).any():
        raise ValueError("Histori harus berupa array 1D dengan demand non-negatif dan finite.")
    if frequency not in HORIZONS:
        raise ValueError("Frequency harus D atau W.")

    horizon = HORIZONS[frequency]
    required_points = MIN_TRAIN_POINTS[frequency] + MIN_VALIDATION_FOLDS * horizon
    if len(values) < required_points:
        reason = f"insufficient_history:{len(values)}<{required_points}"
        return None, [], reason, []

    results: list[ModelEvaluation] = []
    failures: dict[str, str] = {}
    candidate_names = get_candidate_models(frequency, len(values))
    for model_name in candidate_names:
        try:
            results.append(evaluate_model(model_name, values, frequency))
        except Exception as exc:  # keep candidate failures visible without stopping selection
            message = str(exc).strip().replace("\n", " ")[:300]
            failures[model_name] = f"{type(exc).__name__}: {message}" if message else type(exc).__name__

    if not results:
        diagnostics = [
            {
                "candidate_name": name,
                "evaluation_status": "failed",
                "failure_reason": failures.get(name, "candidate_not_evaluated"),
                "pooled_mae": None,
                "pooled_rmse": None,
                "pooled_wape": None,
                "n_predictions": 0,
                "fold_mae": [],
                "beats_naive_all_folds": None,
                "rejection_reason": "candidate_evaluation_failed",
            }
            for name in candidate_names
        ]
        return None, [], "all_candidate_models_failed", diagnostics

    ranked, reason = rank_production_evaluations(results)
    best = ranked[0] if ranked else None
    naive = next((item for item in results if item.model_name == "naive"), None)
    diagnostics = []
    for name in candidate_names:
        evaluation = next((item for item in results if item.model_name == name), None)
        if evaluation is None:
            diagnostics.append({
                "candidate_name": name,
                "evaluation_status": "failed",
                "failure_reason": failures.get(name, "candidate_not_evaluated"),
                "pooled_mae": None,
                "pooled_rmse": None,
                "pooled_wape": None,
                "n_predictions": 0,
                "fold_mae": [],
                "beats_naive_all_folds": None,
                "rejection_reason": "candidate_evaluation_failed",
            })
            continue

        comparable = bool(
            naive is not None
            and evaluation.model_name != "naive"
            and len(evaluation.fold_mae) == naive.folds
            and evaluation.folds == naive.folds
        )
        # The baseline is not compared against itself. Use null so consumers
        # can distinguish "baseline" from a non-Naive candidate that won.
        beats_naive = (
            all(candidate < baseline for candidate, baseline in zip(evaluation.fold_mae, naive.fold_mae))
            if comparable else None
        )
        if evaluation.model_name == "naive":
            rejection = "selected_baseline" if best and best.model_name == name else "baseline_candidate"
        elif best and best.model_name == name:
            rejection = None
        elif beats_naive is False:
            rejection = "does_not_beat_naive_all_folds"
        elif best is None:
            rejection = "no_selection"
        else:
            rejection = "ranked_below_selected_candidate"

        diagnostics.append({
            "candidate_name": name,
            "evaluation_status": "success",
            "failure_reason": None,
            "pooled_mae": evaluation.mae,
            "pooled_rmse": evaluation.rmse,
            "pooled_wape": evaluation.wape,
            "n_predictions": evaluation.n_predictions,
            "fold_mae": list(evaluation.fold_mae),
            "beats_naive_all_folds": beats_naive,
            "rejection_reason": rejection,
        })

    return best, ranked, reason, diagnostics


class CandidateEvaluationOutput(tuple):
    """Three-item legacy tuple with an additive diagnostics attribute."""

    def __new__(cls, best, ranked, reason, diagnostics=()):
        instance = super().__new__(cls, (best, ranked, reason))
        instance.diagnostics = tuple(diagnostics)
        return instance


def evaluate_candidates(history, frequency: str) -> tuple[ModelEvaluation | None, list[ModelEvaluation], str]:
    """Backward-compatible three-item result with optional audit diagnostics."""
    best, ranked, reason, diagnostics = evaluate_candidates_with_diagnostics(history, frequency)
    return CandidateEvaluationOutput(best, ranked, reason, diagnostics)
