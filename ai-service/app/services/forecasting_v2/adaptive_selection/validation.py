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
        actual_all.extend(float(value) for value in actual)
        predicted_all.extend(float(value) for value in predicted)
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
    )


def evaluate_candidates(history, frequency: str) -> tuple[ModelEvaluation | None, list[ModelEvaluation], str]:
    values = np.asarray(history, dtype=float)
    if values.ndim != 1 or not np.isfinite(values).all() or (values < 0).any():
        raise ValueError("Histori harus berupa array 1D dengan demand non-negatif dan finite.")
    if frequency not in HORIZONS:
        raise ValueError("Frequency harus D atau W.")

    horizon = HORIZONS[frequency]
    required_points = MIN_TRAIN_POINTS[frequency] + MIN_VALIDATION_FOLDS * horizon
    if len(values) < required_points:
        return None, [], f"insufficient_history:{len(values)}<{required_points}"

    results: list[ModelEvaluation] = []
    for model_name in get_candidate_models(frequency, len(values)):
        try:
            results.append(evaluate_model(model_name, values, frequency))
        except Exception:  # candidate failure must not stop other candidates
            continue

    if not results:
        return None, [], "all_candidate_models_failed"

    ranked, reason = rank_production_evaluations(results)
    return ranked[0], ranked, reason
