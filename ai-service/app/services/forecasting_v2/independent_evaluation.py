"""Chronological, independent evaluation for the Forecasting V2 selector.

This module is intentionally offline and pure with respect to persistence: it
accepts an already-prepared chronological series and never reads or writes a
database. The final production horizon is held out before model selection.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from app.services.forecasting_v2.adaptive_selection.evaluator import run_adaptive_evaluation
from app.services.forecasting_v2.adaptive_selection.validation import (
    MIN_TRAIN_POINTS,
    MIN_VALIDATION_FOLDS,
    calculate_metrics,
)
from app.services.forecasting_v2.forecast_engine import HORIZONS
from app.services.forecasting_v2.model_runner import run_forecast_model
from app.services.forecasting_v2.selection_policy import ADAPTIVE_EVALUATION_VERSION

INDEPENDENT_EVALUATION_VERSION = "chronological-holdout-v1"


def _validated_inputs(history, dates, frequency: str) -> tuple[np.ndarray, pd.DatetimeIndex]:
    if frequency not in HORIZONS:
        raise ValueError("Frequency harus D atau W.")

    values = np.asarray(history, dtype=float)
    if values.ndim != 1 or not len(values):
        raise ValueError("Histori harus berupa array satu dimensi dan tidak kosong.")
    if not np.isfinite(values).all() or (values < 0).any():
        raise ValueError("Histori harus finite dan demand tidak boleh negatif.")

    if dates is None:
        raise ValueError("Tanggal histori kronologis wajib disertakan.")
    index = pd.DatetimeIndex(pd.to_datetime(list(dates), errors="coerce")).normalize()
    if len(index) != len(values) or index.hasnans:
        raise ValueError("Tanggal histori harus valid dan jumlahnya sama dengan histori.")
    if index.has_duplicates or not index.is_monotonic_increasing:
        raise ValueError("Tanggal histori harus unik dan berurutan kronologis.")

    period_days = 1 if frequency == "D" else 7
    if frequency == "W" and any(day.weekday() != 0 for day in index):
        raise ValueError("Label histori mingguan harus menggunakan hari Senin.")
    calendar_days = index.to_numpy(dtype="datetime64[D]").astype(np.int64)
    if len(index) > 1 and not np.all(np.diff(calendar_days) == period_days):
        raise ValueError("Histori harus lengkap dan berjarak sesuai frekuensi.")
    return values, index


def _metrics(model_name: str, train: np.ndarray, actual: np.ndarray, frequency: str) -> dict:
    predicted = run_forecast_model(model_name, train, len(actual), frequency)
    mae, rmse, wape = calculate_metrics(actual, predicted)
    return {
        "model": model_name,
        "model_version": f"forecasting_v2:{frequency}:{model_name}",
        "status": "valid",
        "metrics": {"mae": mae, "rmse": rmse, "wape": wape},
        "n_predictions": len(actual),
        "wape_status": "valid" if wape is not None else "undefined_zero_actual_total",
    }


def evaluate_independently(history, dates, frequency: str) -> dict:
    """Select on the pre-holdout prefix and compare models on one untouched horizon.

    Minimum history is the existing adaptive selection requirement (minimum
    training points plus two validation folds) followed by one untouched
    production horizon. This prevents short histories from being described as
    independent evaluations.
    """
    values, index = _validated_inputs(history, dates, frequency)
    horizon = HORIZONS[frequency]
    selection_points_required = MIN_TRAIN_POINTS[frequency] + MIN_VALIDATION_FOLDS * horizon
    required_points = selection_points_required + horizon
    base = {
        "frequency": frequency,
        "evaluation_version": INDEPENDENT_EVALUATION_VERSION,
        "selection_version": ADAPTIVE_EVALUATION_VERSION,
        "horizon": horizon,
        "required_history_points": required_points,
    }

    if len(values) < required_points:
        return {
            **base,
            "status": "insufficient_history",
            "training_points": max(0, len(values) - horizon),
            "testing_points": 0,
            "training_period": None,
            "evaluation_period": None,
            "selection": {"status": "insufficient_history", "model": None, "model_version": None, "metrics": None, "n_predictions": 0},
            "selected_model_evaluation": {"status": "insufficient_history", "model": None, "model_version": None, "metrics": None, "n_predictions": 0},
            "naive_baseline": {"status": "insufficient_history", "model": "naive", "model_version": f"forecasting_v2:{frequency}:naive", "metrics": None, "n_predictions": 0},
        }

    train = values[:-horizon]
    actual = values[-horizon:]
    train_dates = index[:-horizon]
    test_dates = index[-horizon:]

    training_period = {"start": train_dates[0].date().isoformat(), "end": train_dates[-1].date().isoformat()}
    evaluation_period = {"start": test_dates[0].date().isoformat(), "end": test_dates[-1].date().isoformat()}

    try:
        selection = run_adaptive_evaluation(train, frequency)
    except Exception as exc:
        return {
            **base,
            "status": "failed",
            "training_points": len(train),
            "testing_points": len(actual),
            "training_period": training_period,
            "evaluation_period": evaluation_period,
            "selection": {"status": "failed", "model": None, "model_version": None, "metrics": None, "n_predictions": 0, "error_type": type(exc).__name__},
            "selected_model_evaluation": {"status": "failed", "model": None, "model_version": None, "metrics": None, "n_predictions": 0},
            "naive_baseline": {"status": "not_run", "model": "naive", "model_version": f"forecasting_v2:{frequency}:naive", "metrics": None, "n_predictions": 0},
        }

    selection_metadata = {
        "status": selection.evaluation_status,
        "model": selection.selected_model if selection.evaluation_status == "success" else None,
        "model_version": f"forecasting_v2:{frequency}:{selection.selected_model}" if selection.evaluation_status == "success" else None,
        "strategy": "adaptive_selection",
        "metrics": {
            "mae": selection.validation_mae,
            "rmse": selection.validation_rmse,
            "wape": selection.validation_wape,
        } if selection.evaluation_status == "success" else None,
        "n_predictions": selection.n_predictions,
        "training_points": len(train),
    }

    if selection.evaluation_status != "success":
        try:
            baseline = _metrics("naive", train, actual, frequency)
        except Exception as exc:
            baseline = {"status": "failed", "model": "naive", "model_version": f"forecasting_v2:{frequency}:naive", "metrics": None, "n_predictions": 0, "error_type": type(exc).__name__}
        return {
            **base,
            "status": "failed",
            "training_points": len(train),
            "testing_points": len(actual),
            "training_period": training_period,
            "evaluation_period": evaluation_period,
            "selection": selection_metadata,
            "selected_model_evaluation": {"status": "not_run", "model": None, "metrics": None, "n_predictions": 0},
            "naive_baseline": baseline,
        }

    try:
        selected_evaluation = _metrics(selection.selected_model, train, actual, frequency)
    except Exception as exc:
        selected_evaluation = {
            "status": "failed", "model": selection.selected_model,
            "model_version": f"forecasting_v2:{frequency}:{selection.selected_model}",
            "metrics": None, "n_predictions": 0, "error_type": type(exc).__name__,
        }

    try:
        baseline = _metrics("naive", train, actual, frequency)
    except Exception as exc:
        baseline = {"status": "failed", "model": "naive", "model_version": f"forecasting_v2:{frequency}:naive", "metrics": None, "n_predictions": 0, "error_type": type(exc).__name__}

    overall_status = "valid" if selected_evaluation["status"] == "valid" and baseline["status"] == "valid" else "failed"
    return {
        **base,
        "status": overall_status,
        "training_points": len(train),
        "testing_points": len(actual),
        "training_period": training_period,
        "evaluation_period": evaluation_period,
        "selection": selection_metadata,
        "selected_model_evaluation": selected_evaluation,
        "naive_baseline": baseline,
    }
