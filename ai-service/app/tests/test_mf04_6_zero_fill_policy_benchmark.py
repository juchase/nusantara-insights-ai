"""Targeted tests for MF04.6 Policy A/B benchmark semantics."""
from __future__ import annotations

import math

import pandas as pd
import pytest

from app.services.forecasting_v2.adaptive_selection import selection_core as core_sel
from experiments.mf04_6_zero_fill import core


def _raw(rows):
    frame = pd.DataFrame(rows, columns=["ds", "y"])
    frame["ds"] = pd.to_datetime(frame["ds"]).dt.normalize()
    return frame


def test_policy_a_zero_fills_and_policy_b_trims_only_trailing_zeros_daily():
    raw = _raw([
        ("2024-01-01", 2.0),
        ("2024-01-03", 1.0),
    ])
    a, meta_a = core.build_policy_training_history(
        raw, cutoff_date="2024-01-05", frequency="daily", policy=core.POLICY_A
    )
    b, meta_b = core.build_policy_training_history(
        raw, cutoff_date="2024-01-05", frequency="daily", policy=core.POLICY_B
    )
    assert a["ds"].dt.strftime("%Y-%m-%d").tolist() == [
        "2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"
    ]
    assert a["y"].tolist() == [2.0, 0.0, 1.0, 0.0, 0.0]
    assert b["ds"].dt.strftime("%Y-%m-%d").tolist() == [
        "2024-01-01", "2024-01-02", "2024-01-03"
    ]
    assert b["y"].tolist() == [2.0, 0.0, 1.0]
    assert meta_a["trimmed_trailing_zero_periods"] == 0
    assert meta_b["trimmed_trailing_zero_periods"] == 2


def test_policy_b_weekly_preserves_internal_zero_and_trims_only_trailing():
    raw = _raw([
        ("2024-01-01", 2.0),  # week starting 2024-01-01
        ("2024-01-15", 1.0),  # week starting 2024-01-15; 2024-01-08 internal zero
    ])
    a, _ = core.build_policy_training_history(
        raw, cutoff_date="2024-01-28", frequency="weekly", policy=core.POLICY_A
    )
    b, meta_b = core.build_policy_training_history(
        raw, cutoff_date="2024-01-28", frequency="weekly", policy=core.POLICY_B
    )
    assert a["ds"].dt.strftime("%Y-%m-%d").tolist() == [
        "2024-01-01", "2024-01-08", "2024-01-15", "2024-01-22"
    ]
    assert a["y"].tolist() == [2.0, 0.0, 1.0, 0.0]
    assert b["ds"].dt.strftime("%Y-%m-%d").tolist() == [
        "2024-01-01", "2024-01-08", "2024-01-15"
    ]
    assert b["y"].tolist() == [2.0, 0.0, 1.0]
    assert meta_b["trimmed_trailing_zero_periods"] == 1


def test_training_history_excludes_future_and_policy_b_does_not_change_targets():
    raw = _raw([
        ("2024-01-01", 2.0),
        ("2024-01-03", 1.0),
        ("2024-01-10", 999.0),  # far future after cutoff
    ])
    a, _ = core.build_policy_training_history(
        raw, cutoff_date="2024-01-05", frequency="daily", policy=core.POLICY_A
    )
    b, _ = core.build_policy_training_history(
        raw, cutoff_date="2024-01-05", frequency="daily", policy=core.POLICY_B
    )
    assert a["ds"].max() <= pd.Timestamp("2024-01-05")
    assert b["ds"].max() <= pd.Timestamp("2024-01-05")
    assert 999.0 not in a["y"].tolist()
    assert 999.0 not in b["y"].tolist()
    # Trimming training history does not alter the actual values.
    assert a["y"].iloc[-1] == 0.0
    assert b["y"].iloc[-1] == 1.0


def test_frozen_folds_are_identical_for_both_policies_and_strictly_after_cutoff():
    dates = pd.date_range("2024-01-01", periods=60, freq="D")
    values = [0.0] * len(dates)
    for idx in (0, 5, 20, 38, 52):
        values[idx] = 3.0
    canonical = pd.DataFrame({"ds": dates, "y": values})
    meta, folds = core.freeze_product_folds(
        canonical, frequency="daily", product_id="p1"
    )
    assert meta["folds"] == len(folds) == 1
    assert meta["test_periods"] == 12
    fold = folds[0]
    cutoff = pd.Timestamp(fold["origin_cutoff_date"])
    targets = pd.to_datetime(fold["target_dates"])
    assert (targets > cutoff).all()
    assert targets.strftime("%Y-%m-%d").tolist() == fold["target_dates"]
    # Both policies share the same fold dictionary/targets.
    raw = _raw([
        ("2023-12-20", 2.0),
        ("2024-01-03", 1.0),
        ("2024-01-25", 5.0),  # inside validation target region
    ])
    task = {
        "frequency": "daily",
        "product_id": "p1",
        "raw_sales": [(d.strftime("%Y-%m-%d"), float(v)) for d, v in zip(raw["ds"], raw["y"])],
        "folds": folds,
    }
    result = core.process_product_frequency_task(task)
    rows = result["primary_origin_rows"]
    assert len(rows) == 2
    by_policy = {row["policy"]: row for row in rows}
    assert set(by_policy) == {core.POLICY_A, core.POLICY_B}
    for row in rows:
        assert row["origin_cutoff_date"] == fold["origin_cutoff_date"]
        assert row["target_start_date"] == fold["target_start_date"]
        assert row["target_end_date"] == fold["target_end_date"]
    assert by_policy[core.POLICY_A]["actual_total"] == by_policy[core.POLICY_B]["actual_total"]
    # Predictions from both policies must cover identical target dates.
    pred = pd.DataFrame(result["primary_prediction_rows"])
    dates_a = pred.loc[pred.policy == core.POLICY_A, "target_date"].tolist()
    dates_b = pred.loc[pred.policy == core.POLICY_B, "target_date"].tolist()
    assert dates_a == dates_b == fold["target_dates"]


def test_metric_edge_cases_wape_none_when_total_actual_zero():
    zero_actual = core.compute_metrics([0.0, 0.0], [1.0, 2.0])
    assert zero_actual["wape"] is None
    assert zero_actual["wape"] != 0
    assert zero_actual["mae"] == pytest.approx(1.5)
    assert zero_actual["rmse"] == pytest.approx(math.sqrt(2.5))
    assert zero_actual["bias"] == pytest.approx(1.5)
    assert zero_actual["zero_forecast_rate"] == 0.0
    assert zero_actual["actual_zero_rate"] == 1.0
    assert zero_actual["all_zero_horizon_rate"] == 1.0
    assert zero_actual["forecast_all_zero_horizon_rate"] == 0.0

    mixed = core.compute_metrics([0.0, 2.0], [1.0, 2.0])
    assert mixed["wape"] == pytest.approx(50.0)
    assert mixed["zero_forecast_rate"] == 0.0
    assert mixed["actual_zero_rate"] == 0.5
    assert mixed["all_zero_horizon_rate"] == 0.0
    zero_forecast = core.compute_metrics([1.0, 2.0], [0.0, 0.0])
    assert zero_forecast["zero_forecast_rate"] == 1.0
    assert zero_forecast["forecast_all_zero_horizon_rate"] == 1.0

    empty_actual = core.compute_metrics([0.0], [2.0])
    assert empty_actual["wape"] is None


def test_primary_wape_first_ordering_and_mae_first_sensitivity_are_separate():
    evaluations = [
        core_sel.ModelEvaluation("model-a", mae=1.0, rmse=2.0, wape=None, n_predictions=4, folds=2),
        core_sel.ModelEvaluation("model-b", mae=3.0, rmse=4.0, wape=20.0, n_predictions=4, folds=2),
        core_sel.ModelEvaluation("model-c", mae=2.0, rmse=2.5, wape=30.0, n_predictions=4, folds=2),
    ]
    primary, reason = core_sel.rank_production_evaluations(evaluations)
    assert [item.model_name for item in primary] == ["model-b", "model-c", "model-a"]
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"
    sensitivity = core.rank_mae_first(evaluations)
    assert [item.model_name for item in sensitivity] == ["model-a", "model-c", "model-b"]
    assert sensitivity[0].model_name != primary[0].model_name
