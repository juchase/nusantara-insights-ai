"""MF-04.4 Phase 0 golden regression tests for the offline legacy_phase36 protocol.

These tests intentionally exercise the current Phase 36 scripts/selection helpers
without reading or writing ``ai-service/backtesting_results/phase36``.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

try:
    from scripts import run_phase36_validation as phase36
except ImportError:  # pragma: no cover - supports invocation from repository root
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from scripts import run_phase36_validation as phase36

from app.services.backtesting import validation_selection as selection
from app.services.backtesting.evaluation.metrics import evaluate_forecast
from app.services.backtesting.holdout_backtest_engine import (
    run_holdout_rolling_origin_backtest,
)

FIXTURE_PATH = (
    Path(__file__).resolve().parents[1]
    / "fixtures"
    / "mf04_4_phase0_validation_histories.json"
)


def load_fixture_product(frequency: str, product_id: str):
    payload = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    product = payload[frequency]["products"][product_id]
    train = pd.DataFrame(product["train"]).rename(columns={"dates": "ds"})
    validation = pd.DataFrame(product["validation"]).rename(columns={"dates": "ds"})
    train["ds"] = pd.to_datetime(train["ds"])
    validation["ds"] = pd.to_datetime(validation["ds"])
    train["y"] = train["y"].astype(float)
    validation["y"] = validation["y"].astype(float)
    return train, validation


def make_selection_predictions(models=("naive", "sma", "wma")):
    dates = pd.date_range("2024-01-01", periods=4, freq="D")
    actual = [10.0, 20.0, 30.0, 40.0]
    forecasts = {
        "naive": [12.0, 22.0, 32.0, 42.0],
        "sma": [10.0, 20.0, 30.0, 40.0],
        "wma": [15.0, 25.0, 35.0, 45.0],
    }
    rows = []
    for model in models:
        forecast = forecasts.get(model, [12.0, 22.0, 32.0, 42.0])
        for date, y_true, y_pred in zip(
            dates,
            actual,
            forecast,
        ):
            rows.append(
                {
                    "product_id": "P001",
                    "frequency": "daily",
                    "model": model,
                    "ds": date,
                    "y_true": y_true,
                    "y_pred": y_pred,
                }
            )
    return pd.DataFrame(rows)


def test_phase36_candidate_lists_and_config_are_exact():
    assert list(phase36.CONFIGS["daily"]["models"].keys()) == [
        "naive",
        "sma",
        "wma",
        "ses",
        "holt",
        "holt_winters_7",
        "prophet",
        "sarima_7",
        "croston",
        "sba",
        "tsb",
    ]
    assert list(phase36.CONFIGS["weekly"]["models"].keys()) == [
        "naive",
        "sma",
        "wma",
        "ses",
        "holt",
        "prophet",
        "arima",
        "croston",
        "sba",
        "tsb",
    ]
    assert phase36.CONFIGS["daily"]["horizon"] == 7
    assert phase36.CONFIGS["daily"]["min_train_size"] == 28
    assert phase36.CONFIGS["weekly"]["horizon"] == 4
    assert phase36.CONFIGS["weekly"]["min_train_size"] == 12


def test_phase36_selects_best_validation_mae_and_preserves_output_schema():
    predictions = make_selection_predictions()
    selected, metrics = selection.select_validation_models(predictions)

    assert list(selected.columns) == [
        "product_id",
        "frequency",
        "selected_model",
        "selection_reason",
        "fallback_applied",
        "validation_mae",
        "validation_rmse",
        "validation_wape",
        "n_predictions",
    ]
    row = selected.iloc[0]
    assert row["selected_model"] == "sma"
    assert row["selection_reason"] == "best_validation_mae"
    assert bool(row["fallback_applied"]) is False
    assert row["validation_mae"] == pytest.approx(0.0)
    assert row["validation_rmse"] == pytest.approx(0.0)
    assert row["validation_wape"] == pytest.approx(0.0)
    assert int(row["n_predictions"]) == 4

    sma_row = metrics[metrics["model"] == "sma"].iloc[0]
    assert sma_row["mae"] == pytest.approx(0.0)
    assert sma_row["rmse"] == pytest.approx(0.0)
    assert sma_row["wape"] == pytest.approx(0.0)
    assert sma_row["bias"] == pytest.approx(0.0)

    naive_row = metrics[metrics["model"] == "naive"].iloc[0]
    expected = evaluate_forecast(
        predictions[predictions["model"] == "naive"]["y_true"],
        predictions[predictions["model"] == "naive"]["y_pred"],
    )
    assert naive_row["mae"] == pytest.approx(expected["mae"])
    assert naive_row["rmse"] == pytest.approx(expected["rmse"])
    assert naive_row["wape"] == pytest.approx(expected["wape"])
    assert naive_row["bias"] == pytest.approx(expected["bias"])


def _fake_metric_row(model: str, mae: float, rmse: float, wape: float):
    return {
        "product_id": "P001",
        "frequency": "daily",
        "model": model,
        "n_predictions": 4,
        "mae": mae,
        "rmse": rmse,
        "wape": wape,
        "bias": 0.0,
    }


@pytest.mark.parametrize(
    ("rows", "expected_model", "expected_reason", "expected_fallback"),
    [
        (
            [
                _fake_metric_row("alpha", 1.0, 1.0, 5.0),
                _fake_metric_row("beta", 1.0, 1.0, 5.0),
                _fake_metric_row("naive", 5.0, 5.0, 20.0),
            ],
            "alpha",
            "best_validation_mae",
            False,
        ),
        (
            [
                _fake_metric_row("alpha", 1.0, 2.0, 5.0),
                _fake_metric_row("beta", 1.0, 1.0, 20.0),
                _fake_metric_row("naive", 5.0, 5.0, 20.0),
            ],
            "beta",
            "best_validation_mae",
            False,
        ),
        (
            [
                _fake_metric_row("alpha", 1.0, 1.0, 5.0),
                _fake_metric_row("beta", 1.0, 1.0, 5.0),
                _fake_metric_row("naive", 1.0, 1.0, 5.0),
            ],
            "naive",
            "naive_baseline_fallback",
            True,
        ),
        (
            [
                _fake_metric_row("alpha", 3.0, 3.0, 30.0),
                _fake_metric_row("naive", 2.0, 2.0, 20.0),
            ],
            "naive",
            "best_validation_mae",
            False,
        ),
    ],
)
def test_phase36_metric_order_and_naive_fallback(
    monkeypatch,
    rows,
    expected_model,
    expected_reason,
    expected_fallback,
):
    models = [row["model"] for row in rows]
    predictions = make_selection_predictions(models=tuple(models))
    monkeypatch.setattr(
        selection,
        "_calculate_model_metrics",
        lambda _data: pd.DataFrame(rows),
    )
    selected, _ = selection.select_validation_models(predictions)
    row = selected.iloc[0]
    assert row["selected_model"] == expected_model
    assert row["selection_reason"] == expected_reason
    assert bool(row["fallback_applied"]) is expected_fallback


def test_phase36_naive_unavailable_is_not_evaluable():
    predictions = make_selection_predictions(models=("sma", "wma"))
    selected, _ = selection.select_validation_models(predictions)
    row = selected.iloc[0]
    assert pd.isna(row["selected_model"])
    assert row["selection_reason"] == "naive_unavailable"
    assert int(row["n_predictions"]) == 0


def test_phase36_expanding_rolling_origin_and_complete_coverage():
    train, validation = load_fixture_product("daily", "fixture-daily-a")

    def naive_forecast(values, horizon):
        return np.repeat(values[-1], horizon)

    def failing_forecast(_values, _horizon):
        raise RuntimeError("forced failure")

    predictions, fold_metrics = run_holdout_rolling_origin_backtest(
        history_df=train,
        evaluation_df=validation,
        models={"naive": naive_forecast, "broken": failing_forecast},
        horizon=7,
        min_train_size=28,
        step_size=7,
    )

    assert sorted(fold_metrics["fold"].unique().tolist()) == [1, 2]
    assert fold_metrics[
        (fold_metrics["model"] == "naive") & (fold_metrics["status"] == "success")
    ]["train_size"].tolist() == [28, 35]
    assert fold_metrics[
        (fold_metrics["model"] == "broken") & (fold_metrics["status"] == "failed")
    ].shape[0] == 2
    naive_predictions = predictions[predictions["model"] == "naive"]
    assert len(naive_predictions) == 14
    assert naive_predictions["ds"].nunique() == 14
    assert predictions["model"].unique().tolist() == ["naive"]


def _install_fast_phase36_forecasters(monkeypatch, *, sarima_failure_marker=900.0):
    offsets = {
        "naive_forecast": 0.0,
        "sma_forecast": 0.25,
        "wma_forecast": 0.5,
        "ses_forecast": 0.75,
        "holt_forecast": 1.0,
        "holt_winters_forecast": 1.25,
        "prophet_forecast": 1.5,
        "sarima_forecast": 1.75,
        "croston_forecast": 2.0,
        "sba_forecast": 2.25,
        "tsb_forecast": 2.5,
    }

    def make_forecaster(name, offset):
        def forecaster(train, horizon, *args, **kwargs):
            if name == "sarima_forecast" and len(train) and float(train[0]) == sarima_failure_marker:
                raise RuntimeError("forced deterministic SARIMA failure")
            if name == "naive_forecast":
                value = float(train[-1])
            else:
                value = float(np.mean(train[-min(7, len(train)):]))
            return np.full(horizon, max(0.0, value + offset), dtype=float)

        return forecaster

    for name, offset in offsets.items():
        monkeypatch.setattr(phase36, name, make_forecaster(name, offset))


def _make_run_frequency_dataset(frequency: str):
    if frequency == "daily":
        dates = pd.date_range("2024-01-01", periods=60, freq="D")
        products = {
            "P1": [2.0] * len(dates),
            "P2": [900.0] + [2.0] * (len(dates) - 1),
        }
        return pd.DataFrame(
            [
                {"product_id": product_id, "ds": date, "y": value}
                for product_id, values in products.items()
                for date, value in zip(dates, values)
            ]
        )
    dates = pd.date_range("2024-01-01", periods=24, freq="W-MON")
    return pd.DataFrame(
        [{"product_id": "PW", "ds": date, "y": 2.0} for date in dates]
    )


@pytest.mark.parametrize("frequency", ["daily", "weekly"])
def test_phase36_run_frequency_golden_output_to_isolated_directory(
    monkeypatch,
    tmp_path,
    frequency,
):
    _install_fast_phase36_forecasters(monkeypatch)
    monkeypatch.setattr(phase36, "OUTPUT_DIR", tmp_path)

    dataset = _make_run_frequency_dataset(frequency)
    selected, skipped, metadata = phase36.run_frequency(dataset, frequency)

    assert skipped.empty
    assert list(selected.columns) == [
        "product_id",
        "frequency",
        "selected_model",
        "selection_reason",
        "fallback_applied",
        "validation_mae",
        "validation_rmse",
        "validation_wape",
        "n_predictions",
    ]
    assert metadata["frequency"] == frequency
    assert metadata["horizon"] == (7 if frequency == "daily" else 4)
    assert metadata["min_train_size"] == (28 if frequency == "daily" else 12)
    assert metadata["expected_models"] == list(
        phase36.CONFIGS[frequency]["models"].keys()
    )
    assert set(selected["product_id"]) == (
        {"P1", "P2"} if frequency == "daily" else {"PW"}
    )
    assert selected["selected_model"].eq("naive").all()
    assert selected["validation_mae"].eq(0.0).all()
    assert selected["validation_rmse"].eq(0.0).all()
    assert selected["validation_wape"].eq(0.0).all()
    assert selected["n_predictions"].eq(7 if frequency == "daily" else 4).all()

    frequency_dir = tmp_path / frequency
    for filename in [
        "validation_predictions.csv",
        "validation_fold_metrics.csv",
        "validation_model_metrics.csv",
        "validation_model_selection.csv",
        "validation_diagnostics.csv",
        "validation_skipped_products.csv",
        "split_metadata.json",
    ]:
        assert (frequency_dir / filename).exists(), filename

    model_metrics = pd.read_csv(frequency_dir / "validation_model_metrics.csv")
    coverage = model_metrics[model_metrics["eligible_for_selection"].notna()]
    assert len(coverage) == (
        2 * 11 if frequency == "daily" else 1 * 10
    )
    if frequency == "daily":
        failed = coverage[
            (coverage["product_id"] == "P2")
            & (coverage["model"] == "sarima_7")
        ].iloc[0]
        assert int(failed["successful_folds"]) == 0
        assert int(failed["failed_folds"]) == 1
        assert int(failed["prediction_observations"]) == 0
        assert bool(failed["eligible_for_selection"]) is False
        assert "sarima_7" not in set(
            pd.read_csv(frequency_dir / "validation_model_metrics.csv")
            .query("product_id == 'P2' and eligible_for_selection.isna()")
            .get("model", pd.Series(dtype=str))
            .tolist()
        )
    assert not list(tmp_path.rglob("*.csv")) == []
    assert not (tmp_path.parent / "phase36").exists()
