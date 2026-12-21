"""Core helpers for the isolated MF04.6 Policy A/B benchmark.

This module does not import the production forecast service, write to a
database, or change production selection/model configuration.
"""
from __future__ import annotations

import math
from typing import Any, Callable

import numpy as np
import pandas as pd

from app.services.backtesting.holdout_backtest_engine import (
    run_holdout_rolling_origin_backtest,
)
from app.services.backtesting.preprocessing import (
    prepare_daily_data,
    prepare_weekly_data,
)
from app.services.backtesting.temporal_split import split_chronologically
from app.services.forecasting_v2.adaptive_selection import selection_core as core
from app.services.forecasting_v2.model_runner import run_forecast_model
from app.services.forecasting_v2.prediction_repository import (
    aggregate_weekly_history,
    prepare_daily_history,
)

POLICY_A = "ZERO_FILL_THROUGH_CUTOFF"
POLICY_B = "EXCLUDE_TRAILING_ZERO_PERIODS"
POLICIES = (POLICY_A, POLICY_B)

FREQUENCY_CONFIG: dict[str, dict[str, Any]] = {
    "daily": {
        "code": "D",
        "horizon": 7,
        "min_train_points": core.MIN_TRAIN_POINTS["D"],
        "validation_folds": core.MIN_VALIDATION_FOLDS,
    },
    "weekly": {
        "code": "W",
        "horizon": 4,
        "min_train_points": core.MIN_TRAIN_POINTS["W"],
        "validation_folds": core.MIN_VALIDATION_FOLDS,
    },
}

# Fixed common candidate set for this zero-fill policy experiment. It uses the
# production base candidate registry; expensive seasonal/ARIMA extensions are
# deliberately excluded from this isolated policy benchmark for tractability.
CANDIDATE_MODELS = (
    "naive",
    "sma",
    "wma",
    "ses",
    "holt",
    "croston",
    "sba",
    "tsb",
)

SPLIT_RATIOS = {"train": 0.60, "validation": 0.20, "test": 0.20}


def _as_float_array(values) -> np.ndarray:
    array = np.asarray(values, dtype=float)
    if array.ndim != 1 or len(array) == 0:
        raise ValueError("Values must be a non-empty 1D array.")
    if not np.isfinite(array).all():
        raise ValueError("Values contain NaN or infinity.")
    if (array < 0).any():
        raise ValueError("Values must be non-negative.")
    return array


def compute_metrics(actual, predicted) -> dict[str, Any]:
    """Compute forecast metrics; WAPE is None when total actual is zero."""
    y_true = _as_float_array(actual)
    y_pred = _as_float_array(predicted)
    if len(y_true) != len(y_pred):
        raise ValueError("Actual and predicted lengths must match.")
    errors = y_true - y_pred
    total_actual = float(np.sum(y_true))
    total_abs_error = float(np.sum(np.abs(errors)))
    wape = (
        float(total_abs_error / total_actual * 100.0)
        if total_actual > 0
        else None
    )
    return {
        "n_observations": int(len(y_true)),
        "mae": float(np.mean(np.abs(errors))),
        "rmse": float(np.sqrt(np.mean(np.square(errors)))),
        "wape": wape,
        "bias": float(np.mean(y_pred - y_true)),
        "forecast_total": float(np.sum(y_pred)),
        "actual_total": total_actual,
        "zero_forecast_rate": float(np.mean(y_pred == 0)),
        "actual_zero_rate": float(np.mean(y_true == 0)),
        "all_zero_horizon_rate": float(1.0 if np.all(y_true == 0) else 0.0),
        "forecast_all_zero_horizon_rate": float(1.0 if np.all(y_pred == 0) else 0.0),
    }


def _finite_wape(value: float | None) -> float:
    if value is None or not math.isfinite(float(value)):
        return float("inf")
    return float(value)


def rank_mae_first(evaluations) -> list[core.ModelEvaluation]:
    """Separate MAE-first sensitivity ordering; never primary selection."""
    return sorted(
        list(evaluations),
        key=lambda item: (
            item.mae,
            item.rmse,
            _finite_wape(item.wape),
            item.model_name,
        ),
    )


def trim_trailing_zero_periods(history: pd.DataFrame) -> pd.DataFrame:
    """Policy B: remove only trailing zero-y periods, preserving internal zeros."""
    if history.empty:
        return history.reset_index(drop=True)
    values = pd.to_numeric(history["y"], errors="coerce").to_numpy(dtype=float)
    if not np.isfinite(values).all() or (values < 0).any():
        raise ValueError("Invalid training history values.")
    nonzero = np.flatnonzero(values > 0)
    if len(nonzero) == 0:
        return history.iloc[0:0].reset_index(drop=True)
    end = int(nonzero[-1]) + 1
    return history.iloc[:end].reset_index(drop=True)


def build_policy_training_history(
    raw_sales: pd.DataFrame,
    *,
    cutoff_date: pd.Timestamp | str,
    frequency: str,
    policy: str,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Build policy-specific training history at one origin from raw sales.

    Only raw observations with date <= cutoff_date are eligible. Policy A
    zero-fills through cutoff; Policy B trims only trailing zero periods.
    """
    if policy not in POLICIES:
        raise ValueError(f"Unsupported policy: {policy}")
    if frequency not in FREQUENCY_CONFIG:
        raise ValueError(f"Unsupported frequency: {frequency}")
    cutoff = pd.Timestamp(cutoff_date).normalize()
    raw = raw_sales[["ds", "y"]].copy()
    raw["ds"] = pd.to_datetime(raw["ds"], errors="raise").dt.normalize()
    raw["y"] = pd.to_numeric(raw["y"], errors="raise")
    raw = raw.loc[raw["ds"] <= cutoff].sort_values("ds").reset_index(drop=True)
    if raw.empty:
        return pd.DataFrame(columns=["ds", "y"]), {
            "pre_trim_periods": 0,
            "trimmed_trailing_zero_periods": 0,
            "training_start_date": None,
            "training_end_date": None,
            "cutoff_date": cutoff.strftime("%Y-%m-%d"),
            "eligible_raw_records": 0,
        }

    daily = prepare_daily_history(raw, data_through_date=cutoff)
    if frequency == "daily":
        base = daily.reset_index(drop=True)
    else:
        base = aggregate_weekly_history(
            daily,
            include_partial_weeks=False,
        ).reset_index(drop=True)

    pre_trim = int(len(base))
    if policy == POLICY_A:
        history = base.copy()
    else:
        history = trim_trailing_zero_periods(base)
    trimmed = pre_trim - int(len(history))
    history = history.sort_values("ds").reset_index(drop=True)
    metadata = {
        "pre_trim_periods": pre_trim,
        "trimmed_trailing_zero_periods": int(trimmed),
        "training_start_date": (
            history["ds"].min().strftime("%Y-%m-%d") if len(history) else None
        ),
        "training_end_date": (
            history["ds"].max().strftime("%Y-%m-%d") if len(history) else None
        ),
        "cutoff_date": cutoff.strftime("%Y-%m-%d"),
        "eligible_raw_records": int(len(raw)),
    }
    return history, metadata


def select_models_for_history(
    history: pd.DataFrame,
    frequency: str,
) -> dict[str, Any]:
    """Select primary (WAPE-first) and separate MAE-first sensitivity models.

    Selection uses only the supplied training history and its last two
    complete internal horizons. Outer validation targets are never passed.
    """
    if frequency not in FREQUENCY_CONFIG:
        raise ValueError(f"Unsupported frequency: {frequency}")
    cfg = FREQUENCY_CONFIG[frequency]
    code = cfg["code"]
    horizon = cfg["horizon"]
    min_train = cfg["min_train_points"]
    folds = cfg["validation_folds"]

    if history.empty:
        return {
            "selection_status": "failed",
            "selection_reason": "empty_training_history",
            "selected_model": None,
            "fallback_used": True,
            "candidate_evaluations": [],
            "internal_validation_mae": None,
            "internal_validation_rmse": None,
            "internal_validation_wape": None,
            "mae_first_selected_model": None,
            "mae_first_selection_reason": "empty_training_history",
            "mae_first_internal_validation_mae": None,
            "mae_first_internal_validation_rmse": None,
            "mae_first_internal_validation_wape": None,
        }

    values = pd.to_numeric(history["y"], errors="raise").to_numpy(dtype=float)
    required = min_train + folds * horizon
    if len(values) < required:
        return {
            "selection_status": "insufficient_data",
            "selection_reason": f"insufficient_history:{len(values)}<{required}",
            "selected_model": "naive",
            "fallback_used": True,
            "candidate_evaluations": [],
            "internal_validation_mae": None,
            "internal_validation_rmse": None,
            "internal_validation_wape": None,
            "mae_first_selected_model": "naive",
            "mae_first_selection_reason": f"insufficient_history:{len(values)}<{required}",
            "mae_first_internal_validation_mae": None,
            "mae_first_internal_validation_rmse": None,
            "mae_first_internal_validation_wape": None,
        }

    fold_specs = core.build_last_complete_horizon_folds(
        len(values),
        horizon=horizon,
        folds=folds,
        min_train_points=min_train,
    )
    evaluations: list[core.ModelEvaluation] = []
    candidate_rows: list[dict[str, Any]] = []
    for model_name in CANDIDATE_MODELS:
        try:
            actual_all: list[float] = []
            predicted_all: list[float] = []
            for fold in fold_specs:
                train = values[:fold.train_end]
                actual = values[fold.test_start:fold.test_end]
                predicted = run_forecast_model(
                    model_name=model_name,
                    y_train=train,
                    horizon=horizon,
                    frequency=code,
                )
                actual_all.extend(float(value) for value in actual)
                predicted_all.extend(float(value) for value in predicted)
            mae, rmse, wape = core.calculate_metrics(actual_all, predicted_all)
            evaluation = core.ModelEvaluation(
                model_name=model_name,
                mae=mae,
                rmse=rmse,
                wape=wape,
                n_predictions=len(actual_all),
                folds=folds,
            )
            evaluations.append(evaluation)
            candidate_rows.append({
                "model": model_name,
                "status": "success",
                "error": None,
                "mae": mae,
                "rmse": rmse,
                "wape": wape,
                "n_predictions": len(actual_all),
                "folds": folds,
            })
        except Exception as exc:
            candidate_rows.append({
                "model": model_name,
                "status": "failed",
                "error": str(exc)[:300],
                "mae": None,
                "rmse": None,
                "wape": None,
                "n_predictions": 0,
                "folds": 0,
            })

    if not evaluations:
        return {
            "selection_status": "failed",
            "selection_reason": "all_candidate_models_failed",
            "selected_model": "naive",
            "fallback_used": True,
            "candidate_evaluations": candidate_rows,
            "internal_validation_mae": None,
            "internal_validation_rmse": None,
            "internal_validation_wape": None,
            "mae_first_selected_model": "naive",
            "mae_first_selection_reason": "all_candidate_models_failed",
            "mae_first_internal_validation_mae": None,
            "mae_first_internal_validation_rmse": None,
            "mae_first_internal_validation_wape": None,
        }

    ranked_primary, reason = core.rank_production_evaluations(evaluations)
    primary = ranked_primary[0]
    ranked_mae = rank_mae_first(evaluations)
    sensitivity = ranked_mae[0]
    return {
        "selection_status": "success",
        "selection_reason": reason,
        "selected_model": primary.model_name,
        "fallback_used": False,
        "candidate_evaluations": candidate_rows,
        "internal_validation_mae": primary.mae,
        "internal_validation_rmse": primary.rmse,
        "internal_validation_wape": primary.wape,
        "mae_first_selected_model": sensitivity.model_name,
        "mae_first_selection_reason": "lowest_internal_mae_then_rmse_then_wape",
        "mae_first_internal_validation_mae": sensitivity.mae,
        "mae_first_internal_validation_rmse": sensitivity.rmse,
        "mae_first_internal_validation_wape": sensitivity.wape,
    }


def forecast_with_model(
    history: pd.DataFrame,
    *,
    frequency: str,
    model_name: str,
) -> tuple[np.ndarray | None, bool, str | None]:
    cfg = FREQUENCY_CONFIG[frequency]
    code = cfg["code"]
    horizon = cfg["horizon"]
    values = pd.to_numeric(history["y"], errors="raise").to_numpy(dtype=float)
    try:
        forecast = run_forecast_model(
            model_name=model_name,
            y_train=values,
            horizon=horizon,
            frequency=code,
        )
        return np.asarray(forecast, dtype=float), False, None
    except Exception as exc:
        if model_name == "naive":
            return None, False, f"forecast_failed:{type(exc).__name__}:{str(exc)[:200]}"
        try:
            fallback = run_forecast_model(
                model_name="naive",
                y_train=values,
                horizon=horizon,
                frequency=code,
            )
            return np.asarray(fallback, dtype=float), True, f"runtime_fallback:{type(exc).__name__}"
        except Exception as fallback_exc:
            return None, False, f"forecast_and_fallback_failed:{type(exc).__name__}:{str(fallback_exc)[:200]}"


def freeze_product_folds(
    canonical_series: pd.DataFrame,
    *,
    frequency: str,
    product_id: str,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Freeze per-product 60/20/20 split and rolling-origin validation folds."""
    cfg = FREQUENCY_CONFIG[frequency]
    horizon = cfg["horizon"]
    series = canonical_series[["ds", "y"]].copy()
    series["ds"] = pd.to_datetime(series["ds"], errors="raise").dt.normalize()
    series["y"] = pd.to_numeric(series["y"], errors="raise")
    series = series.sort_values("ds").reset_index(drop=True)
    split = split_chronologically(
        series,
        date_col="ds",
        train_ratio=SPLIT_RATIOS["train"],
        validation_ratio=SPLIT_RATIOS["validation"],
        min_train_size=1,
    )
    validation_dates = sorted(split.validation["ds"].dt.normalize().unique().tolist())
    test_dates = sorted(split.test["ds"].dt.normalize().unique().tolist())
    train_dates = sorted(split.train["ds"].dt.normalize().unique().tolist())
    fold_count = len(validation_dates) // horizon
    actual_map = {
        pd.Timestamp(ds).normalize(): float(y)
        for ds, y in zip(series["ds"], series["y"])
    }
    folds: list[dict[str, Any]] = []
    for fold_index in range(fold_count):
        target_dates = validation_dates[fold_index * horizon:(fold_index + 1) * horizon]
        if len(target_dates) != horizon:
            break
        target_start = pd.Timestamp(target_dates[0]).normalize()
        target_end = pd.Timestamp(target_dates[-1]).normalize()
        cutoff = target_start - pd.Timedelta(days=1)
        folds.append({
            "frequency": frequency,
            "product_id": str(product_id),
            "fold_index": int(fold_index + 1),
            "origin_cutoff_date": cutoff.strftime("%Y-%m-%d"),
            "target_start_date": target_start.strftime("%Y-%m-%d"),
            "target_end_date": target_end.strftime("%Y-%m-%d"),
            "target_dates": [d.strftime("%Y-%m-%d") for d in target_dates],
            "target_actuals": [actual_map[pd.Timestamp(d)] for d in target_dates],
        })
    product_meta = {
        "frequency": frequency,
        "product_id": str(product_id),
        "total_periods": int(len(series)),
        "first_date": series["ds"].min().strftime("%Y-%m-%d"),
        "last_date": series["ds"].max().strftime("%Y-%m-%d"),
        "train_start_date": (
            pd.Timestamp(train_dates[0]).strftime("%Y-%m-%d") if train_dates else None
        ),
        "train_end_date": (
            pd.Timestamp(train_dates[-1]).strftime("%Y-%m-%d") if train_dates else None
        ),
        "validation_start_date": (
            pd.Timestamp(validation_dates[0]).strftime("%Y-%m-%d")
            if validation_dates
            else None
        ),
        "validation_end_date": (
            pd.Timestamp(validation_dates[-1]).strftime("%Y-%m-%d")
            if validation_dates
            else None
        ),
        "test_start_date": (
            pd.Timestamp(test_dates[0]).strftime("%Y-%m-%d") if test_dates else None
        ),
        "test_end_date": (
            pd.Timestamp(test_dates[-1]).strftime("%Y-%m-%d") if test_dates else None
        ),
        "train_periods": int(len(train_dates)),
        "validation_periods": int(len(validation_dates)),
        "test_periods": int(len(test_dates)),
        "folds": int(len(folds)),
        "unused_validation_tail_dates": int(len(validation_dates) - fold_count * horizon),
    }
    return product_meta, folds


def _origin_metric_row(
    *,
    fold: dict[str, Any],
    policy: str,
    frequency: str,
    train_meta: dict[str, Any],
    selection: dict[str, Any],
    forecast: np.ndarray | None,
    forecast_fallback_used: bool,
    forecast_error: str | None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    actual = np.asarray(fold["target_actuals"], dtype=float)
    row: dict[str, Any] = {
        "frequency": frequency,
        "product_id": fold["product_id"],
        "fold_index": fold["fold_index"],
        "origin_cutoff_date": fold["origin_cutoff_date"],
        "target_start_date": fold["target_start_date"],
        "target_end_date": fold["target_end_date"],
        "policy": policy,
        "training_start_date": train_meta.get("training_start_date"),
        "training_end_date": train_meta.get("training_end_date"),
        "training_periods": int(train_meta.get("training_periods", 0)),
        "full_policy_a_periods": int(train_meta.get("pre_trim_periods", 0)),
        "trailing_zero_periods_removed": int(
            train_meta.get("trimmed_trailing_zero_periods", 0)
        ),
        "selection_status": selection.get("selection_status"),
        "selection_reason": selection.get("selection_reason"),
        "selected_model": selection.get("selected_model"),
        "selection_fallback_used": bool(selection.get("fallback_used", False)),
        "candidate_count": sum(
            1
            for item in selection.get("candidate_evaluations", [])
            if item.get("status") == "success"
        ),
        "internal_validation_mae": selection.get("internal_validation_mae"),
        "internal_validation_rmse": selection.get("internal_validation_rmse"),
        "internal_validation_wape": selection.get("internal_validation_wape"),
        "forecast_status": "success" if forecast is not None and not forecast_error else "failed",
        "forecast_fallback_used": bool(forecast_fallback_used),
        "forecast_error": forecast_error,
    }
    prediction_rows: list[dict[str, Any]] = []
    if forecast is None or forecast_error:
        row.update({
            "n_observations": None,
            "mae": None,
            "rmse": None,
            "wape": None,
            "bias": None,
            "forecast_total": None,
            "actual_total": float(np.sum(actual)),
            "zero_forecast_rate": None,
            "actual_zero_rate": float(np.mean(actual == 0)),
            "all_zero_horizon_rate": float(1.0 if np.all(actual == 0) else 0.0),
            "forecast_all_zero_horizon_rate": None,
        })
        return row, prediction_rows
    metrics = compute_metrics(actual, forecast)
    row.update(metrics)
    for step, (target_date, actual_value, predicted_value) in enumerate(
        zip(fold["target_dates"], actual, forecast),
        start=1,
    ):
        prediction_rows.append({
            "frequency": frequency,
            "product_id": fold["product_id"],
            "fold_index": fold["fold_index"],
            "policy": policy,
            "origin_cutoff_date": fold["origin_cutoff_date"],
            "target_start_date": fold["target_start_date"],
            "target_end_date": fold["target_end_date"],
            "target_date": target_date,
            "horizon_step": int(step),
            "actual": float(actual_value),
            "forecast": float(predicted_value),
            "selected_model": selection.get("selected_model"),
        })
    return row, prediction_rows


def process_product_frequency_task(task: dict[str, Any]) -> dict[str, Any]:
    """Process all frozen folds for one product/frequency under both policies."""
    frequency = task["frequency"]
    raw_sales = pd.DataFrame(task["raw_sales"], columns=["ds", "y"])
    raw_sales["ds"] = pd.to_datetime(raw_sales["ds"], errors="raise").dt.normalize()
    raw_sales["y"] = pd.to_numeric(raw_sales["y"], errors="raise")
    folds = task["folds"]
    primary_origin_rows: list[dict[str, Any]] = []
    primary_prediction_rows: list[dict[str, Any]] = []
    sensitivity_origin_rows: list[dict[str, Any]] = []
    sensitivity_prediction_rows: list[dict[str, Any]] = []

    for fold in folds:
        for policy in POLICIES:
            history, train_meta = build_policy_training_history(
                raw_sales,
                cutoff_date=fold["origin_cutoff_date"],
                frequency=frequency,
                policy=policy,
            )
            train_meta["training_periods"] = int(len(history))
            if history.empty:
                selection = {
                    "selection_status": "failed",
                    "selection_reason": "empty_training_history",
                    "selected_model": None,
                    "fallback_used": True,
                    "candidate_evaluations": [],
                    "internal_validation_mae": None,
                    "internal_validation_rmse": None,
                    "internal_validation_wape": None,
                    "mae_first_selected_model": None,
                    "mae_first_selection_reason": "empty_training_history",
                    "mae_first_internal_validation_mae": None,
                    "mae_first_internal_validation_rmse": None,
                    "mae_first_internal_validation_wape": None,
                }
                forecast = None
                fallback_used = False
                forecast_error = "empty_training_history"
            else:
                selection = select_models_for_history(history, frequency)
                primary_model = selection.get("selected_model")
                if primary_model is None:
                    forecast = None
                    fallback_used = False
                    forecast_error = "no_selected_model"
                else:
                    forecast, fallback_used, forecast_error = forecast_with_model(
                        history,
                        frequency=frequency,
                        model_name=primary_model,
                    )
            origin_row, pred_rows = _origin_metric_row(
                fold=fold,
                policy=policy,
                frequency=frequency,
                train_meta=train_meta,
                selection=selection,
                forecast=forecast,
                forecast_fallback_used=fallback_used,
                forecast_error=forecast_error,
            )
            primary_origin_rows.append(origin_row)
            primary_prediction_rows.extend(pred_rows)

            # Separate MAE-first sensitivity output; never feeds primary result.
            if history.empty:
                s_forecast = None
                s_fallback = False
                s_error = "empty_training_history"
            else:
                s_model = selection.get("mae_first_selected_model")
                if s_model is None:
                    s_forecast = None
                    s_fallback = False
                    s_error = "no_selected_model"
                elif s_model == selection.get("selected_model") and forecast_error is None:
                    s_forecast = forecast
                    s_fallback = fallback_used
                    s_error = None
                else:
                    s_forecast, s_fallback, s_error = forecast_with_model(
                        history,
                        frequency=frequency,
                        model_name=s_model,
                    )
            s_selection = {
                "selection_status": selection.get("selection_status"),
                "selection_reason": selection.get("mae_first_selection_reason"),
                "selected_model": selection.get("mae_first_selected_model"),
                "fallback_used": selection.get("fallback_used", False),
                "candidate_evaluations": selection.get("candidate_evaluations", []),
                "internal_validation_mae": selection.get("mae_first_internal_validation_mae"),
                "internal_validation_rmse": selection.get("mae_first_internal_validation_rmse"),
                "internal_validation_wape": selection.get("mae_first_internal_validation_wape"),
            }
            s_origin_row, s_pred_rows = _origin_metric_row(
                fold=fold,
                policy=policy,
                frequency=frequency,
                train_meta=train_meta,
                selection=s_selection,
                forecast=s_forecast,
                forecast_fallback_used=s_fallback,
                forecast_error=s_error,
            )
            s_origin_row["sensitivity_name"] = "MAE_FIRST"
            sensitivity_origin_rows.append(s_origin_row)
            sensitivity_prediction_rows.extend(s_pred_rows)

    return {
        "frequency": frequency,
        "product_id": task["product_id"],
        "primary_origin_rows": primary_origin_rows,
        "primary_prediction_rows": primary_prediction_rows,
        "sensitivity_origin_rows": sensitivity_origin_rows,
        "sensitivity_prediction_rows": sensitivity_prediction_rows,
    }


def summarize_by_product_and_aggregate(
    origin_results: pd.DataFrame,
    predictions: pd.DataFrame,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Compute product-level and aggregate metrics from successful predictions."""
    if predictions.empty:
        return pd.DataFrame(), pd.DataFrame()

    rows_product: list[dict[str, Any]] = []
    for (frequency, product_id, policy), group in predictions.groupby(
        ["frequency", "product_id", "policy"],
        sort=True,
    ):
        metrics = compute_metrics(group["actual"], group["forecast"])
        origins = origin_results.loc[
            (origin_results["frequency"] == frequency)
            & (origin_results["product_id"] == product_id)
            & (origin_results["policy"] == policy)
        ]
        successful_origins = origins.loc[origins["forecast_status"] == "success"]
        metrics.update({
            "frequency": frequency,
            "product_id": product_id,
            "policy": policy,
            "expected_origins": int(len(origins)),
            "successful_origins": int(len(successful_origins)),
            "failed_origins": int(len(origins) - len(successful_origins)),
            "all_zero_horizon_rate": float(
                successful_origins["all_zero_horizon_rate"].mean()
            )
            if len(successful_origins)
            else None,
            "forecast_all_zero_horizon_rate": float(
                successful_origins["forecast_all_zero_horizon_rate"].mean()
            )
            if len(successful_origins)
            else None,
            "selected_model_counts": ";".join(
                f"{model}:{int(count)}"
                for model, count in successful_origins["selected_model"]
                .fillna("<none>")
                .value_counts()
                .sort_index()
                .items()
            ),
        })
        rows_product.append(metrics)
    product_results = pd.DataFrame(rows_product).sort_values(
        ["frequency", "product_id", "policy"]
    ).reset_index(drop=True)

    rows_aggregate: list[dict[str, Any]] = []
    for frequency in sorted(predictions["frequency"].unique()):
        for policy in POLICIES:
            group = predictions.loc[
                (predictions["frequency"] == frequency)
                & (predictions["policy"] == policy)
            ]
            if group.empty:
                continue
            origins = origin_results.loc[
                (origin_results["frequency"] == frequency)
                & (origin_results["policy"] == policy)
            ]
            successful_origins = origins.loc[origins["forecast_status"] == "success"]
            metrics = compute_metrics(group["actual"], group["forecast"])
            metrics.update({
                "frequency": frequency,
                "policy": policy,
                "expected_origins": int(len(origins)),
                "successful_origins": int(len(successful_origins)),
                "failed_origins": int(len(origins) - len(successful_origins)),
                "products_with_predictions": int(group["product_id"].nunique()),
                "all_zero_horizon_rate": float(
                    successful_origins["all_zero_horizon_rate"].mean()
                )
                if len(successful_origins)
                else None,
                "forecast_all_zero_horizon_rate": float(
                    successful_origins["forecast_all_zero_horizon_rate"].mean()
                )
                if len(successful_origins)
                else None,
            })
            rows_aggregate.append(metrics)
    aggregate = pd.DataFrame(rows_aggregate)
    return product_results, aggregate


def build_mae_first_aggregate(
    origin_results: pd.DataFrame,
    predictions: pd.DataFrame,
) -> pd.DataFrame:
    if predictions.empty:
        return pd.DataFrame()
    rows: list[dict[str, Any]] = []
    for frequency in sorted(predictions["frequency"].unique()):
        for policy in POLICIES:
            group = predictions.loc[
                (predictions["frequency"] == frequency)
                & (predictions["policy"] == policy)
            ]
            if group.empty:
                continue
            origins = origin_results.loc[
                (origin_results["frequency"] == frequency)
                & (origin_results["policy"] == policy)
            ]
            successful = origins.loc[origins["forecast_status"] == "success"]
            metrics = compute_metrics(group["actual"], group["forecast"])
            metrics.update({
                "frequency": frequency,
                "policy": policy,
                "expected_origins": int(len(origins)),
                "successful_origins": int(len(successful)),
                "failed_origins": int(len(origins) - len(successful)),
                "all_zero_horizon_rate": float(
                    successful["all_zero_horizon_rate"].mean()
                )
                if len(successful)
                else None,
            })
            rows.append(metrics)
    return pd.DataFrame(rows)


def build_paired_comparison(
    origin_results: pd.DataFrame,
    product_results: pd.DataFrame,
) -> pd.DataFrame:
    """Descriptive paired Policy B - Policy A comparison; no winner claim."""
    rows: list[dict[str, Any]] = []
    for frequency in sorted(product_results["frequency"].unique()):
        products = sorted(
            product_results.loc[product_results["frequency"] == frequency, "product_id"].unique()
        )
        for product_id in products:
            a_origins = origin_results.loc[
                (origin_results["frequency"] == frequency)
                & (origin_results["product_id"] == product_id)
                & (origin_results["policy"] == POLICY_A)
            ].set_index("fold_index")
            b_origins = origin_results.loc[
                (origin_results["frequency"] == frequency)
                & (origin_results["product_id"] == product_id)
                & (origin_results["policy"] == POLICY_B)
            ].set_index("fold_index")
            common = sorted(set(a_origins.index) & set(b_origins.index))
            paired_a = a_origins.loc[common]
            paired_b = b_origins.loc[common]
            both_success = (
                paired_a["forecast_status"].eq("success")
                & paired_b["forecast_status"].eq("success")
            )
            common_success = [idx for idx, ok in zip(common, both_success) if ok]
            row: dict[str, Any] = {
                "frequency": frequency,
                "product_id": product_id,
                "folds_total": int(len(common)),
                "folds_both_success": int(len(common_success)),
                "mae_b_minus_a": None,
                "rmse_b_minus_a": None,
                "wape_b_minus_a": None,
                "bias_b_minus_a": None,
                "policy_a_mae": None,
                "policy_b_mae": None,
                "policy_a_rmse": None,
                "policy_b_rmse": None,
                "policy_a_wape": None,
                "policy_b_wape": None,
                "policy_a_bias": None,
                "policy_b_bias": None,
                "origin_mae_wins_b": 0,
                "origin_mae_ties": 0,
                "origin_mae_losses_b": 0,
                "origin_wape_wins_b": 0,
                "origin_wape_ties": 0,
                "origin_wape_losses_b": 0,
            }
            if common_success:
                a = paired_a.loc[common_success]
                b = paired_b.loc[common_success]
                # Pooled product metrics recomputed from selected-model origins
                # are represented through mean origin metrics here; product_results
                # carries pooled forecast metrics.
                row["policy_a_mae"] = float(a["mae"].mean())
                row["policy_b_mae"] = float(b["mae"].mean())
                row["policy_a_rmse"] = float(a["rmse"].mean())
                row["policy_b_rmse"] = float(b["rmse"].mean())
                row["policy_a_bias"] = float(a["bias"].mean())
                row["policy_b_bias"] = float(b["bias"].mean())
                row["mae_b_minus_a"] = row["policy_b_mae"] - row["policy_a_mae"]
                row["rmse_b_minus_a"] = row["policy_b_rmse"] - row["policy_a_rmse"]
                row["bias_b_minus_a"] = row["policy_b_bias"] - row["policy_a_bias"]
                valid_wape = a["wape"].notna() & b["wape"].notna()
                if valid_wape.any():
                    aw = a.loc[valid_wape, "wape"].astype(float)
                    bw = b.loc[valid_wape, "wape"].astype(float)
                    row["policy_a_wape"] = float(aw.mean())
                    row["policy_b_wape"] = float(bw.mean())
                    row["wape_b_minus_a"] = row["policy_b_wape"] - row["policy_a_wape"]
                    row["origin_wape_wins_b"] = int((bw < aw).sum())
                    row["origin_wape_ties"] = int((bw == aw).sum())
                    row["origin_wape_losses_b"] = int((bw > aw).sum())
                row["origin_mae_wins_b"] = int((b["mae"] < a["mae"]).sum())
                row["origin_mae_ties"] = int((b["mae"] == a["mae"]).sum())
                row["origin_mae_losses_b"] = int((b["mae"] > a["mae"]).sum())
            rows.append(row)
    return pd.DataFrame(rows).sort_values(["frequency", "product_id"]).reset_index(drop=True)
