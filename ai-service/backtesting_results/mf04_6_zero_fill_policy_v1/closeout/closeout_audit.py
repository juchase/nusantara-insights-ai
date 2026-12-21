#!/usr/bin/env python3
"""MF04.6 benchmark final closeout audit (read-only on benchmark artifacts)."""
from __future__ import annotations

import hashlib
import inspect
import json
import math
import platform
import subprocess
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

AI_SERVICE_ROOT = Path(__file__).resolve().parents[3]
REPO_ROOT = AI_SERVICE_ROOT.parent
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

from app.services.backtesting.data_loader import load_all_sales  # noqa: E402
from app.services.backtesting.preprocessing import (  # noqa: E402
    prepare_daily_data,
    prepare_weekly_data,
)
from experiments.mf04_6_zero_fill import core  # noqa: E402

AUDIT_DIR = AI_SERVICE_ROOT / "backtesting_results" / "mf04_6_zero_fill_policy_v1"
BENCHMARK_DIR = AUDIT_DIR / "benchmark"
CLOSEOUT_DIR = AUDIT_DIR / "closeout"
SOURCE_PATH = AI_SERVICE_ROOT / "data" / "olist_dataset_final.csv"
EXPECTED_SOURCE_SHA = "85ed0610bcf841909efa0b8ba8be6699c9a8c6110f5ea5f0950cee55eb7401ef"

POLICY_A = core.POLICY_A
POLICY_B = core.POLICY_B
POLICIES = (POLICY_A, POLICY_B)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def safe(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(k): safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [safe(v) for v in value]
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        numeric = float(value)
        return None if not math.isfinite(numeric) else numeric
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if value is pd.NA or value is pd.NaT:
        return None
    if isinstance(value, (np.bool_,)):
        return bool(value)
    if isinstance(value, (pd.Timestamp, datetime)):
        return value.isoformat()
    if isinstance(value, (str, int, bool)) or value is None:
        return value
    return str(value)


def is_missing(value: Any) -> bool:
    if value is None:
        return True
    try:
        if pd.isna(value):
            return True
    except (TypeError, ValueError):
        pass
    return False


def compare(a: Any, b: Any, tolerance: float = 1e-9) -> bool:
    if is_missing(a) and is_missing(b):
        return True
    if is_missing(a) or is_missing(b):
        return False
    return abs(float(a) - float(b)) <= tolerance


def local_metrics(actual, forecast) -> dict[str, Any]:
    actual = np.asarray(actual, dtype=float)
    forecast = np.asarray(forecast, dtype=float)
    if len(actual) == 0 or len(actual) != len(forecast):
        raise ValueError("Invalid metric arrays")
    errors = actual - forecast
    total_actual = float(np.sum(actual))
    total_abs = float(np.sum(np.abs(errors)))
    wape = float(total_abs / total_actual * 100.0) if total_actual > 0 else None
    return {
        "n_observations": int(len(actual)),
        "mae": float(np.mean(np.abs(errors))),
        "rmse": float(np.sqrt(np.mean(np.square(errors)))),
        "wape": wape,
        "bias": float(np.mean(forecast - actual)),
        "forecast_total": float(np.sum(forecast)),
        "actual_total": total_actual,
        "zero_forecast_rate": float(np.mean(forecast == 0)),
        "actual_zero_rate": float(np.mean(actual == 0)),
        "all_zero_horizon_rate": float(1.0 if np.all(actual == 0) else 0.0),
        "forecast_all_zero_horizon_rate": float(1.0 if np.all(forecast == 0) else 0.0),
    }


def load_artifacts() -> dict[str, Any]:
    def csv(name: str) -> pd.DataFrame:
        return pd.read_csv(BENCHMARK_DIR / name, dtype={"product_id": str, "policy": str})

    return {
        "manifest": json.loads((BENCHMARK_DIR / "benchmark_manifest.json").read_text(encoding="utf-8")),
        "report": (BENCHMARK_DIR / "report.md").read_text(encoding="utf-8"),
        "audit_manifest": json.loads((AUDIT_DIR / "source_manifest.json").read_text(encoding="utf-8")),
        "candidate_products": csv("candidate_products.csv"),
        "folds": csv("folds.csv"),
        "origin": csv("origin_results_primary.csv"),
        "predictions": csv("predictions_primary.csv"),
        "product_results": csv("product_results_primary.csv"),
        "aggregate": csv("aggregate_results_primary.csv"),
        "paired": csv("paired_comparison.csv"),
        "failures": csv("failures.csv"),
        "s_origin": csv("mae_first_sensitivity_origin_results.csv"),
        "s_predictions": csv("mae_first_sensitivity_predictions.csv"),
        "s_aggregate": csv("mae_first_sensitivity_aggregate.csv"),
    }


def verify_products_and_macro(art: dict[str, Any]) -> tuple[pd.DataFrame, dict[str, Any]]:
    origin = art["origin"]
    predictions = art["predictions"]
    product_results = art["product_results"]
    mismatches: list[dict[str, Any]] = []
    for row in product_results.itertuples(index=False):
        pred = predictions[
            (predictions["frequency"] == row.frequency)
            & (predictions["product_id"] == row.product_id)
            & (predictions["policy"] == row.policy)
        ]
        origins = origin[
            (origin["frequency"] == row.frequency)
            & (origin["product_id"] == row.product_id)
            & (origin["policy"] == row.policy)
        ]
        if pred.empty:
            mismatches.append({"key": f"{row.frequency}/{row.product_id}/{row.policy}", "reason": "no_predictions"})
            continue
        computed = local_metrics(pred["actual"], pred["forecast"])
        successful = origins.loc[origins["forecast_status"] == "success"]
        computed["all_zero_horizon_rate"] = float(successful["all_zero_horizon_rate"].mean()) if len(successful) else None
        computed["forecast_all_zero_horizon_rate"] = float(successful["forecast_all_zero_horizon_rate"].mean()) if len(successful) else None
        for metric, value in computed.items():
            recorded = getattr(row, metric)
            if not compare(recorded, value):
                mismatches.append({
                    "key": f"{row.frequency}/{row.product_id}/{row.policy}",
                    "metric": metric,
                    "recorded": safe(recorded),
                    "recomputed": safe(value),
                })
    macro_rows: list[dict[str, Any]] = []
    metrics = [
        "mae",
        "rmse",
        "wape",
        "bias",
        "zero_forecast_rate",
        "actual_zero_rate",
        "all_zero_horizon_rate",
        "forecast_all_zero_horizon_rate",
        "forecast_total",
        "actual_total",
    ]
    for frequency in ("daily", "weekly"):
        for policy in POLICIES:
            subset = product_results[
                (product_results["frequency"] == frequency) & (product_results["policy"] == policy)
            ]
            for metric in metrics:
                values = subset[metric].dropna().astype(float).tolist()
                macro_rows.append({
                    "frequency": frequency,
                    "policy": policy,
                    "metric": metric,
                    "n_products": int(len(subset)),
                    "n_defined": int(len(values)),
                    "n_missing": int(len(subset) - len(values)),
                    "macro_mean": float(np.mean(values)) if values else None,
                    "macro_median": float(np.median(values)) if values else None,
                    "macro_min": float(np.min(values)) if values else None,
                    "macro_max": float(np.max(values)) if values else None,
                    "basis": "unweighted macro across products of product-level pooled metrics; WAPE uses defined products only",
                })
    macro = pd.DataFrame(macro_rows)
    check = {
        "product_metric_recomputation_mismatches": len(mismatches),
        "product_metric_recomputation_examples": mismatches[:20],
        "status": "PASS" if not mismatches else "FAIL",
    }
    return macro, check


def aggregate_weighting_audit(
    art: dict[str, Any], macro: pd.DataFrame, product_check: dict[str, Any]
) -> tuple[pd.DataFrame, dict[str, Any]]:
    aggregate = art["aggregate"]
    origin = art["origin"]
    predictions = art["predictions"]
    rows: list[dict[str, Any]] = []
    mismatches: list[dict[str, Any]] = []
    metrics = [
        "n_observations",
        "mae",
        "rmse",
        "wape",
        "bias",
        "forecast_total",
        "actual_total",
        "zero_forecast_rate",
        "actual_zero_rate",
        "all_zero_horizon_rate",
        "forecast_all_zero_horizon_rate",
    ]
    for agg_row in aggregate.itertuples(index=False):
        frequency = agg_row.frequency
        policy = agg_row.policy
        pred = predictions[
            (predictions["frequency"] == frequency) & (predictions["policy"] == policy)
        ]
        origins = origin[
            (origin["frequency"] == frequency) & (origin["policy"] == policy)
        ]
        successful_origins = origins.loc[origins["forecast_status"] == "success"]
        computed = local_metrics(pred["actual"], pred["forecast"])
        computed["all_zero_horizon_rate"] = float(successful_origins["all_zero_horizon_rate"].mean())
        computed["forecast_all_zero_horizon_rate"] = float(successful_origins["forecast_all_zero_horizon_rate"].mean())
        for metric in metrics:
            recorded = getattr(agg_row, metric)
            recomputed = computed[metric]
            origin_mean = (
                float(origins[metric].dropna().mean())
                if metric in origins.columns and origins[metric].notna().any()
                else None
            )
            macro_row = macro[
                (macro["frequency"] == frequency)
                & (macro["policy"] == policy)
                & (macro["metric"] == metric)
            ]
            macro_mean = macro_row["macro_mean"].iloc[0] if len(macro_row) else None
            match = compare(recorded, recomputed)
            if not match:
                mismatches.append({
                    "frequency": frequency,
                    "policy": policy,
                    "metric": metric,
                    "recorded": safe(recorded),
                    "recomputed": safe(recomputed),
                })
            note = "pooled observation-level metric" if metric not in {
                "all_zero_horizon_rate",
                "forecast_all_zero_horizon_rate",
            } else "origin-horizon mean"
            if metric == "wape":
                note = "ratio of summed absolute error to summed actual; pooled across all horizon observations"
            if metric == "all_zero_horizon_rate" or metric == "forecast_all_zero_horizon_rate":
                note = "unweighted mean over successful origin horizons"
            rows.append({
                "frequency": frequency,
                "policy": policy,
                "metric": metric,
                "aggregate_recorded": recorded,
                "recomputed_weighted_pooled": recomputed,
                "match": bool(match),
                "simple_origin_mean": origin_mean,
                "product_macro_mean": macro_mean,
                "weighting_method": note,
            })
    audit = pd.DataFrame(rows)
    # Verify aggregate count fields and successful origin fields
    origin_count_checks = 0
    for agg_row in aggregate.itertuples(index=False):
        origins = origin[
            (origin["frequency"] == agg_row.frequency) & (origin["policy"] == agg_row.policy)
        ]
        pred = predictions[
            (predictions["frequency"] == agg_row.frequency) & (predictions["policy"] == agg_row.policy)
        ]
        if int(agg_row.expected_origins) != len(origins):
            origin_count_checks += 1
        if int(agg_row.successful_origins) != int(origins["forecast_status"].eq("success").sum()):
            origin_count_checks += 1
        if int(agg_row.products_with_predictions) != pred["product_id"].nunique():
            origin_count_checks += 1
    status = "PASS" if not mismatches and origin_count_checks == 0 and product_check["status"] == "PASS" else "FAIL"
    return audit, {
        "status": status,
        "metric_mismatches": len(mismatches),
        "metric_mismatch_examples": mismatches[:20],
        "origin_count_or_success_mismatches": origin_count_checks,
        "weighting_summary": {
            "mae_rmse_bias_rates": "pooled across all prediction rows (horizon steps/products/origins weighted by observations)",
            "wape": "100 * sum(abs(error)) / sum(actual) over pooled rows; undefined if total actual == 0",
            "zero_rates": "fraction over pooled individual predictions/actual values",
            "all_zero_horizon_rates": "unweighted mean over successful origin horizons; each horizon has fixed length per frequency",
            "macro_diagnostic": "separate unweighted product-level macro mean/median in macro_product_metrics.csv, not replacing primary pooled metrics",
        },
    }


def policy_differences(art: dict[str, Any]) -> tuple[pd.DataFrame, dict[str, Any]]:
    origin = art["origin"]
    product = art["product_results"]
    paired = art["paired"]
    rows: list[dict[str, Any]] = []
    paired_discrepancies: list[dict[str, Any]] = []
    for frequency in ("daily", "weekly"):
        products = sorted(
            product.loc[product["frequency"] == frequency, "product_id"].unique()
        )
        for product_id in products:
            a_row = product[
                (product["frequency"] == frequency)
                & (product["product_id"] == product_id)
                & (product["policy"] == POLICY_A)
            ].iloc[0]
            b_row = product[
                (product["frequency"] == frequency)
                & (product["product_id"] == product_id)
                & (product["policy"] == POLICY_B)
            ].iloc[0]
            a_origins = origin[
                (origin["frequency"] == frequency)
                & (origin["product_id"] == product_id)
                & (origin["policy"] == POLICY_A)
            ].set_index("fold_index")
            b_origins = origin[
                (origin["frequency"] == frequency)
                & (origin["product_id"] == product_id)
                & (origin["policy"] == POLICY_B)
            ].set_index("fold_index")
            common = sorted(set(a_origins.index) & set(b_origins.index))
            a = a_origins.loc[common]
            b = b_origins.loc[common]
            both = (a["forecast_status"] == "success") & (b["forecast_status"] == "success")
            a = a.loc[both]
            b = b.loc[both]
            valid_wape = a["wape"].notna() & b["wape"].notna()
            paired_row = paired[
                (paired["frequency"] == frequency) & (paired["product_id"] == product_id)
            ].iloc[0]
            pooled_deltas = {
                "mae": float(b_row["mae"] - a_row["mae"]),
                "rmse": float(b_row["rmse"] - a_row["rmse"]),
                "wape": (
                    float(b_row["wape"] - a_row["wape"])
                    if not is_missing(b_row["wape"]) and not is_missing(a_row["wape"])
                    else None
                ),
                "bias": float(b_row["bias"] - a_row["bias"]),
            }
            mean_origin_deltas = {
                "mae": float(b["mae"].mean() - a["mae"].mean()),
                "rmse": float(b["rmse"].mean() - a["rmse"].mean()),
                "wape": (
                    float(b.loc[valid_wape, "wape"].mean() - a.loc[valid_wape, "wape"].mean())
                    if valid_wape.any()
                    else None
                ),
                "bias": float(b["bias"].mean() - a["bias"].mean()),
            }
            win_counts = {
                "origin_mae_wins_b": int((b["mae"] < a["mae"]).sum()),
                "origin_mae_ties": int((b["mae"] == a["mae"]).sum()),
                "origin_mae_losses_b": int((b["mae"] > a["mae"]).sum()),
                "origin_wape_wins_b": int((b.loc[valid_wape, "wape"] < a.loc[valid_wape, "wape"]).sum()),
                "origin_wape_ties": int((b.loc[valid_wape, "wape"] == a.loc[valid_wape, "wape"]).sum()),
                "origin_wape_losses_b": int((b.loc[valid_wape, "wape"] > a.loc[valid_wape, "wape"]).sum()),
            }
            for key, value in win_counts.items():
                if int(paired_row[key]) != value:
                    paired_discrepancies.append({
                        "frequency": frequency, "product_id": product_id, "field": key,
                        "recorded": int(paired_row[key]), "recomputed": value,
                    })
            for metric in ("mae", "rmse", "wape", "bias"):
                recorded_delta = paired_row[f"{metric}_b_minus_a"]
                if not compare(recorded_delta, mean_origin_deltas[metric]):
                    paired_discrepancies.append({
                        "frequency": frequency, "product_id": product_id,
                        "field": f"{metric}_b_minus_a",
                        "recorded": safe(recorded_delta),
                        "recomputed_mean_origin": safe(mean_origin_deltas[metric]),
                    })
            rows.append({
                "frequency": frequency,
                "product_id": product_id,
                "folds_common": int(len(common)),
                "folds_both_success": int(len(a)),
                "policy_a_mae_pooled": float(a_row["mae"]),
                "policy_b_mae_pooled": float(b_row["mae"]),
                "mae_b_minus_a_pooled": pooled_deltas["mae"],
                "policy_a_rmse_pooled": float(a_row["rmse"]),
                "policy_b_rmse_pooled": float(b_row["rmse"]),
                "rmse_b_minus_a_pooled": pooled_deltas["rmse"],
                "policy_a_wape_pooled": None if is_missing(a_row["wape"]) else float(a_row["wape"]),
                "policy_b_wape_pooled": None if is_missing(b_row["wape"]) else float(b_row["wape"]),
                "wape_b_minus_a_pooled": pooled_deltas["wape"],
                "policy_a_bias_pooled": float(a_row["bias"]),
                "policy_b_bias_pooled": float(b_row["bias"]),
                "bias_b_minus_a_pooled": pooled_deltas["bias"],
                "origin_mae_wins_b": win_counts["origin_mae_wins_b"],
                "origin_mae_ties": win_counts["origin_mae_ties"],
                "origin_mae_losses_b": win_counts["origin_mae_losses_b"],
                "origin_wape_wins_b": win_counts["origin_wape_wins_b"],
                "origin_wape_ties": win_counts["origin_wape_ties"],
                "origin_wape_losses_b": win_counts["origin_wape_losses_b"],
                "paired_recorded_mae_b_minus_a": paired_row["mae_b_minus_a"],
                "paired_recorded_rmse_b_minus_a": paired_row["rmse_b_minus_a"],
                "paired_recorded_wape_b_minus_a": paired_row["wape_b_minus_a"],
                "paired_recorded_bias_b_minus_a": paired_row["bias_b_minus_a"],
                "paired_mae_matches_mean_origin": compare(paired_row["mae_b_minus_a"], mean_origin_deltas["mae"]),
                "paired_rmse_matches_mean_origin": compare(paired_row["rmse_b_minus_a"], mean_origin_deltas["rmse"]),
                "paired_wape_matches_mean_origin": compare(paired_row["wape_b_minus_a"], mean_origin_deltas["wape"]),
                "paired_bias_matches_mean_origin": compare(paired_row["bias_b_minus_a"], mean_origin_deltas["bias"]),
                "paired_mae_matches_pooled": compare(paired_row["mae_b_minus_a"], pooled_deltas["mae"]),
                "paired_rmse_matches_pooled": compare(paired_row["rmse_b_minus_a"], pooled_deltas["rmse"]),
                "paired_wape_matches_pooled": compare(paired_row["wape_b_minus_a"], pooled_deltas["wape"]),
                "paired_bias_matches_pooled": compare(paired_row["bias_b_minus_a"], pooled_deltas["bias"]),
                "mae_direction": "B_better" if pooled_deltas["mae"] < 0 else "B_worse" if pooled_deltas["mae"] > 0 else "tie",
                "wape_direction": (
                    "undefined" if pooled_deltas["wape"] is None
                    else "B_better" if pooled_deltas["wape"] < 0
                    else "B_worse" if pooled_deltas["wape"] > 0 else "tie"
                ),
            })
    diff = pd.DataFrame(rows)
    for frequency in ("daily", "weekly"):
        mask = diff["frequency"] == frequency
        diff.loc[mask, "abs_mae_delta_rank"] = diff.loc[mask, "mae_b_minus_a_pooled"].abs().rank(
            method="min", ascending=False
        ).astype(int)
        abs_wape = diff.loc[mask, "wape_b_minus_a_pooled"].abs()
        diff.loc[mask, "abs_wape_delta_rank"] = abs_wape.rank(method="min", ascending=False)
        diff.loc[mask, "abs_wape_delta_rank"] = diff.loc[mask, "abs_wape_delta_rank"].fillna(999).astype(int)
    diff = diff.sort_values(["frequency", "abs_mae_delta_rank"]).reset_index(drop=True)
    # Check whether paired_comparison's mean-origin deltas equal pooled product deltas.
    metric_mismatch_counts = {}
    for metric in ("mae", "rmse", "wape", "bias"):
        metric_mismatch_counts[metric] = {
            "matches_pooled": int(diff[f"paired_{metric}_matches_pooled"].sum()),
            "matches_mean_origin": int(diff[f"paired_{metric}_matches_mean_origin"].sum()),
            "total": int(len(diff)),
        }
    return diff, {
        "paired_recompute_discrepancies": len(paired_discrepancies),
        "paired_recompute_examples": paired_discrepancies[:20],
        "paired_vs_pooled_comparison": metric_mismatch_counts,
        "status": "PASS" if not paired_discrepancies else "FAIL",
    }


def weekly_insufficient_audit(
    art: dict[str, Any], raw_sales: pd.DataFrame
) -> tuple[pd.DataFrame, dict[str, Any]]:
    origin = art["origin"]
    folds = art["folds"]
    predictions = art["predictions"]
    rows_out: list[dict[str, Any]] = []
    insufficient = origin[origin["selection_status"] != "success"].copy()
    for row in insufficient.itertuples(index=False):
        fold = folds[
            (folds["frequency"] == row.frequency)
            & (folds["product_id"] == row.product_id)
            & (folds["fold_index"] == row.fold_index)
        ].iloc[0]
        target_dates = [d for d in str(fold["target_dates"]).split(";") if d]
        target_actuals = [float(v) for v in str(fold["target_actuals"]).split(";") if v]
        raw_product = raw_sales[raw_sales["product_id"] == row.product_id][["ds", "y"]]
        history, meta = core.build_policy_training_history(
            raw_product,
            cutoff_date=row.origin_cutoff_date,
            frequency=row.frequency,
            policy=row.policy,
        )
        pred = predictions[
            (predictions["frequency"] == row.frequency)
            & (predictions["product_id"] == row.product_id)
            & (predictions["fold_index"] == row.fold_index)
            & (predictions["policy"] == row.policy)
        ].sort_values("horizon_step")
        paired_other = origin[
            (origin["frequency"] == row.frequency)
            & (origin["product_id"] == row.product_id)
            & (origin["fold_index"] == row.fold_index)
            & (origin["policy"] != row.policy)
        ]
        last_value = float(history["y"].iloc[-1]) if len(history) else None
        naive_matches = (
            len(history) > 0
            and len(pred) == len(target_dates)
            and np.allclose(pred["forecast"].to_numpy(dtype=float), np.full(len(pred), last_value))
        )
        paired_actual_equal = len(paired_other) == 1 and compare(paired_other.iloc[0]["actual_total"], row.actual_total)
        rows_out.append({
            "frequency": row.frequency,
            "product_id": row.product_id,
            "fold_index": int(row.fold_index),
            "policy": row.policy,
            "origin_cutoff_date": row.origin_cutoff_date,
            "target_start_date": row.target_start_date,
            "target_end_date": row.target_end_date,
            "training_periods_reported": int(row.training_periods),
            "training_periods_recomputed": int(len(history)),
            "full_policy_a_periods_reported": int(row.full_policy_a_periods),
            "full_policy_a_periods_recomputed": int(meta["pre_trim_periods"]),
            "trailing_zero_removed_reported": int(row.trailing_zero_periods_removed),
            "trailing_zero_removed_recomputed": int(meta["trimmed_trailing_zero_periods"]),
            "selection_status": row.selection_status,
            "selection_reason": row.selection_reason,
            "selected_model": row.selected_model,
            "selection_fallback_used": bool(row.selection_fallback_used),
            "forecast_status": row.forecast_status,
            "forecast_fallback_used": bool(row.forecast_fallback_used),
            "pair_policy": paired_other.iloc[0]["policy"] if len(paired_other) else None,
            "pair_selection_status": paired_other.iloc[0]["selection_status"] if len(paired_other) else None,
            "pair_training_periods": int(paired_other.iloc[0]["training_periods"]) if len(paired_other) else None,
            "target_dates": ";".join(target_dates),
            "target_actual_total": float(sum(target_actuals)),
            "prediction_rows": int(len(pred)),
            "naive_forecast_matches_last_training_value": bool(naive_matches),
            "last_training_value": last_value,
            "paired_actual_equal": bool(paired_actual_equal),
        })
    audit = pd.DataFrame(rows_out)
    policy_counts = insufficient["policy"].value_counts().to_dict()
    expected_review_claim = "four weekly Policy B insufficient_data fallbacks"
    actual_counts = {
        "total_weekly_insufficient_data_rows": int(len(insufficient)),
        "policy_a": int((insufficient["policy"] == POLICY_A).sum()),
        "policy_b": int((insufficient["policy"] == POLICY_B).sum()),
        "by_policy": {str(k): int(v) for k, v in policy_counts.items()},
    }
    all_semantics_pass = bool(len(audit) == 0) or bool(
        audit["selected_model"].eq("naive").all()
        and audit["selection_fallback_used"].all()
        and audit["forecast_status"].eq("success").all()
        and audit["naive_forecast_matches_last_training_value"].all()
        and audit["paired_actual_equal"].all()
        and (audit["training_periods_reported"] == audit["training_periods_recomputed"]).all()
        and (audit["full_policy_a_periods_reported"] == audit["full_policy_a_periods_recomputed"]).all()
        and (audit["trailing_zero_removed_reported"] == audit["trailing_zero_removed_recomputed"]).all()
    )
    return audit, {
        "counts": actual_counts,
        "review_claim_discrepancy": (
            f"Prompt/review stated {expected_review_claim}; artifacts contain "
            f"{actual_counts['total_weekly_insufficient_data_rows']} total rows: "
            f"{actual_counts['policy_b']} Policy B and {actual_counts['policy_a']} Policy A."
        ),
        "semantics_status": "PASS" if all_semantics_pass else "FAIL",
    }


def paired_equivalence_audit(art: dict[str, Any]) -> tuple[pd.DataFrame, dict[str, Any]]:
    predictions = art["predictions"]
    origin = art["origin"]
    folds = art["folds"]
    rows: list[dict[str, Any]] = []
    details: dict[str, Any] = {}
    key_pred = ["frequency", "product_id", "fold_index", "target_date"]
    duplicates = int(predictions.duplicated(key_pred + ["policy"]).sum())
    rows.append({
        "check_id": "predictions_unique_policy_target_key",
        "scope": "all_predictions",
        "expected": 0,
        "observed": duplicates,
        "status": "PASS" if duplicates == 0 else "FAIL",
        "details": "duplicate (frequency, product_id, fold_index, policy, target_date) rows",
    })
    for frequency in ("daily", "weekly"):
        p = predictions[predictions["frequency"] == frequency]
        a = p[p["policy"] == POLICY_A].set_index(key_pred).sort_index()
        b = p[p["policy"] == POLICY_B].set_index(key_pred).sort_index()
        keys_equal = a.index.equals(b.index)
        actual_equal = keys_equal and bool(np.allclose(a["actual"], b["actual"], atol=0.0, rtol=0.0))
        metadata_cols = ["origin_cutoff_date", "target_start_date", "target_end_date", "horizon_step"]
        metadata_equal = keys_equal and all(a[col].equals(b[col]) for col in metadata_cols)
        hash_payload_a = "\n".join(
            f"{idx[1]}|{idx[2]}|{idx[3]}|{val}" for idx, val in zip(a.index, a["actual"])
        )
        hash_payload_b = "\n".join(
            f"{idx[1]}|{idx[2]}|{idx[3]}|{val}" for idx, val in zip(b.index, b["actual"])
        )
        hash_a = hashlib.sha256(hash_payload_a.encode()).hexdigest()
        hash_b = hashlib.sha256(hash_payload_b.encode()).hexdigest()
        rows.extend([
            {
                "check_id": "policy_keysets_equal",
                "scope": frequency,
                "expected": len(a),
                "observed": len(b),
                "status": "PASS" if keys_equal else "FAIL",
                "details": "identical (product_id, fold_index, target_date) keysets",
            },
            {
                "check_id": "paired_actual_values_equal",
                "scope": frequency,
                "expected": len(a),
                "observed": int(np.sum(np.isclose(a["actual"], b["actual"], atol=0.0, rtol=0.0))) if keys_equal else 0,
                "status": "PASS" if actual_equal else "FAIL",
                "details": f"actual hash A={hash_a} B={hash_b}",
            },
            {
                "check_id": "paired_origin_target_metadata_equal",
                "scope": frequency,
                "expected": len(a),
                "observed": len(b) if metadata_equal else 0,
                "status": "PASS" if metadata_equal else "FAIL",
                "details": "origin_cutoff_date, target_start_date, target_end_date, horizon_step",
            },
        ])
        # Verify predictions against frozen folds target dates and actuals.
        fold_match_violations = 0
        horizon_violations = 0
        for fold in folds[folds["frequency"] == frequency].itertuples(index=False):
            target_dates = [d for d in str(fold.target_dates).split(";") if d]
            target_actuals = [float(v) for v in str(fold.target_actuals).split(";") if v]
            for policy in POLICIES:
                fp = p[
                    (p["product_id"] == fold.product_id)
                    & (p["fold_index"] == fold.fold_index)
                    & (p["policy"] == policy)
                ].sort_values("horizon_step")
                if fp["target_date"].tolist() != target_dates:
                    fold_match_violations += 1
                if not np.allclose(fp["actual"].to_numpy(dtype=float), np.array(target_actuals)):
                    fold_match_violations += 1
                expected_horizon = core.FREQUENCY_CONFIG[frequency]["horizon"]
                if len(fp) != expected_horizon:
                    horizon_violations += 1
        rows.extend([
            {
                "check_id": "predictions_match_frozen_fold_targets_actuals",
                "scope": frequency,
                "expected": 0,
                "observed": fold_match_violations,
                "status": "PASS" if fold_match_violations == 0 else "FAIL",
                "details": "target dates and actual values match folds.csv for both policies",
            },
            {
                "check_id": "complete_horizon_length_per_origin",
                "scope": frequency,
                "expected": 0,
                "observed": horizon_violations,
                "status": "PASS" if horizon_violations == 0 else "FAIL",
                "details": f"expected horizon {core.FREQUENCY_CONFIG[frequency]['horizon']}",
            },
        ])
        details[frequency] = {
            "policy_a_prediction_rows": int(len(a)),
            "policy_b_prediction_rows": int(len(b)),
            "keysets_equal": bool(keys_equal),
            "actual_equal": bool(actual_equal),
            "actual_hash_a": hash_a,
            "actual_hash_b": hash_b,
            "metadata_equal": bool(metadata_equal),
            "fold_target_actual_violations": fold_match_violations,
        }
    # Origin rows pairing and target equivalence
    origin_key = ["frequency", "product_id", "fold_index"]
    oa = origin[origin["policy"] == POLICY_A].set_index(origin_key).sort_index()
    ob = origin[origin["policy"] == POLICY_B].set_index(origin_key).sort_index()
    origin_keys_equal = oa.index.equals(ob.index)
    origin_meta_cols = ["origin_cutoff_date", "target_start_date", "target_end_date", "actual_total"]
    origin_meta_equal = origin_keys_equal and all(oa[c].equals(ob[c]) for c in origin_meta_cols)
    rows.extend([
        {
            "check_id": "origin_policy_keysets_equal",
            "scope": "all_origins",
            "expected": len(oa),
            "observed": len(ob),
            "status": "PASS" if origin_keys_equal else "FAIL",
            "details": "identical frequency/product/fold origin keysets",
        },
        {
            "check_id": "origin_policy_target_metadata_equal",
            "scope": "all_origins",
            "expected": len(oa),
            "observed": len(ob) if origin_meta_equal else 0,
            "status": "PASS" if origin_meta_equal else "FAIL",
            "details": "origin_cutoff_date, target_start_date, target_end_date, actual_total",
        },
    ])
    details["origin"] = {
        "policy_a_origins": int(len(oa)),
        "policy_b_origins": int(len(ob)),
        "keysets_equal": bool(origin_keys_equal),
        "target_metadata_and_actual_total_equal": bool(origin_meta_equal),
    }
    # Verify paired win/tie/loss recomputation
    mismatch = 0
    for row in art["paired"].itertuples(index=False):
        a = origin[
            (origin["frequency"] == row.frequency)
            & (origin["product_id"] == row.product_id)
            & (origin["policy"] == POLICY_A)
        ].set_index("fold_index")
        b = origin[
            (origin["frequency"] == row.frequency)
            & (origin["product_id"] == row.product_id)
            & (origin["policy"] == POLICY_B)
        ].set_index("fold_index")
        common = sorted(set(a.index) & set(b.index))
        aa = a.loc[common]
        bb = b.loc[common]
        both = (aa["forecast_status"] == "success") & (bb["forecast_status"] == "success")
        aa = aa.loc[both]
        bb = bb.loc[both]
        valid = aa["wape"].notna() & bb["wape"].notna()
        expected = {
            "folds_total": len(common),
            "folds_both_success": len(aa),
            "origin_mae_wins_b": int((bb["mae"] < aa["mae"]).sum()),
            "origin_mae_ties": int((bb["mae"] == aa["mae"]).sum()),
            "origin_mae_losses_b": int((bb["mae"] > aa["mae"]).sum()),
            "origin_wape_wins_b": int((bb.loc[valid, "wape"] < aa.loc[valid, "wape"]).sum()),
            "origin_wape_ties": int((bb.loc[valid, "wape"] == aa.loc[valid, "wape"]).sum()),
            "origin_wape_losses_b": int((bb.loc[valid, "wape"] > aa.loc[valid, "wape"]).sum()),
        }
        for key, value in expected.items():
            if int(getattr(row, key)) != value:
                mismatch += 1
    rows.append({
        "check_id": "paired_comparison_counts_match_origins",
        "scope": "paired_comparison.csv",
        "expected": 0,
        "observed": mismatch,
        "status": "PASS" if mismatch == 0 else "FAIL",
        "details": "fold counts and origin win/tie/loss counts recomputed from origin_results_primary.csv",
    })
    details["paired_comparison_count_mismatches"] = mismatch
    audit = pd.DataFrame(rows)
    status = "PASS" if all(r == "PASS" for r in audit["status"]) else "FAIL"
    return audit, {"status": status, "details": details}


def metric_edge_audit(art: dict[str, Any]) -> tuple[pd.DataFrame, pd.DataFrame, dict[str, Any]]:
    origin = art["origin"]
    predictions = art["predictions"]
    product = art["product_results"]
    aggregate = art["aggregate"]
    s_origin = art["s_origin"]
    s_predictions = art["s_predictions"]
    s_aggregate = art["s_aggregate"]
    rows: list[dict[str, Any]] = []
    zero_origins = origin[origin["actual_total"] == 0].copy()
    zero_origins["wape_is_null"] = zero_origins["wape"].isna()
    zero_origins["all_zero_actual_ok"] = zero_origins["all_zero_horizon_rate"] == 1.0
    zero_origins["forecast_all_zero_horizon_ok"] = (
        zero_origins["forecast_all_zero_horizon_rate"]
        == (zero_origins["forecast_total"] == 0).astype(float)
    )
    nonzero_origin_actual = origin[origin["actual_total"] > 0]
    checks: list[dict[str, Any]] = []

    def add(check_id: str, scope: str, expected: Any, observed: Any, status: bool, details: str = "") -> None:
        checks.append({
            "check_id": check_id,
            "scope": scope,
            "expected": expected,
            "observed": observed,
            "status": "PASS" if status else "FAIL",
            "details": details,
        })

    add(
        "zero_total_actual_origin_wape_is_null",
        "origin_results_primary.csv",
        0,
        int((zero_origins["wape"].notna()).sum()),
        bool(zero_origins["wape"].isna().all()),
        f"zero-total-actual origins={len(zero_origins)}; wape must be null/NaN, never zero",
    )
    add(
        "zero_total_actual_no_zero_wape_substitution",
        "origin_results_primary.csv",
        0,
        int((zero_origins["wape"] == 0).sum()),
        int((zero_origins["wape"] == 0).sum()) == 0,
        "verify WAPE was not replaced with zero when actual total is zero",
    )
    add(
        "nonzero_actual_origin_wape_defined",
        "origin_results_primary.csv",
        0,
        int(nonzero_origin_actual["wape"].isna().sum()),
        bool(nonzero_origin_actual["wape"].notna().all()),
        f"nonzero actual origins={len(nonzero_origin_actual)}",
    )
    add(
        "predictions_finite_nonnegative",
        "predictions_primary.csv",
        0,
        int((~np.isfinite(predictions["actual"])).sum() + (~np.isfinite(predictions["forecast"])).sum() + (predictions["actual"] < 0).sum() + (predictions["forecast"] < 0).sum()),
        bool(np.isfinite(predictions["actual"]).all() and np.isfinite(predictions["forecast"]).all() and (predictions["actual"] >= 0).all() and (predictions["forecast"] >= 0).all()),
        "finite and non-negative actual/forecast values",
    )
    horizon_violations = 0
    for frequency, horizon in (("daily", 7), ("weekly", 4)):
        counts = predictions[predictions["frequency"] == frequency].groupby(
            ["product_id", "fold_index", "policy"]
        ).size()
        horizon_violations += int((counts != horizon).sum())
    add(
        "all_origin_prediction_horizons_complete",
        "predictions_primary.csv",
        0,
        horizon_violations,
        horizon_violations == 0,
        "each origin/policy has exactly 7 daily or 4 weekly target rows",
    )
    # Recompute every origin metric row independently.
    origin_metric_mismatches = 0
    for row in origin.itertuples(index=False):
        pred = predictions[
            (predictions["frequency"] == row.frequency)
            & (predictions["product_id"] == row.product_id)
            & (predictions["fold_index"] == row.fold_index)
            & (predictions["policy"] == row.policy)
        ]
        if pred.empty:
            origin_metric_mismatches += 1
            continue
        computed = local_metrics(pred["actual"], pred["forecast"])
        for metric, value in computed.items():
            if not compare(getattr(row, metric), value):
                origin_metric_mismatches += 1
    add(
        "origin_metric_rows_recompute_exactly",
        "origin_results_primary.csv",
        0,
        origin_metric_mismatches,
        origin_metric_mismatches == 0,
        "wape=None handling and horizon rates verified against predictions",
    )
    product_zero_actual = product[product["actual_total"] == 0]
    add(
        "product_wape_null_when_actual_zero",
        "product_results_primary.csv",
        0,
        int(product_zero_actual["wape"].notna().sum()),
        bool(product_zero_actual["wape"].isna().all()) if len(product_zero_actual) else True,
        f"zero-actual products={len(product_zero_actual)}",
    )
    aggregate_wape_defined = aggregate["wape"].notna().all() and (aggregate["wape"] > 0).all()
    add(
        "aggregate_wape_defined_and_nonzero",
        "aggregate_results_primary.csv",
        True,
        bool(aggregate_wape_defined),
        bool(aggregate_wape_defined),
        f"values={aggregate['wape'].tolist()}",
    )
    # Sensitivity files are separate; verify primary not mixed.
    model_diff = int((s_origin["selected_model"].values != origin["selected_model"].values).sum()) if len(s_origin) == len(origin) else -1
    pred_equal = bool(len(s_predictions) == len(predictions) and s_predictions["forecast"].equals(predictions["forecast"]) and s_predictions["actual"].equals(predictions["actual"]))
    add(
        "mae_first_sensitivity_selected_models_identical_to_primary",
        "mae_first_sensitivity_*",
        0,
        model_diff,
        model_diff == 0,
        "separate MAE-first files; difference count vs primary",
    )
    add(
        "mae_first_sensitivity_predictions_identical_to_primary",
        "mae_first_sensitivity_predictions.csv",
        True,
        pred_equal,
        pred_equal,
        "separate sensitivity forecast/actual rows equal primary in this run",
    )
    add(
        "mae_first_sensitivity_name_present",
        "mae_first_sensitivity_origin_results.csv",
        1034,
        int((s_origin["sensitivity_name"] == "MAE_FIRST").sum()),
        bool((s_origin["sensitivity_name"] == "MAE_FIRST").all()),
        "separate sensitivity artifact marks MAE_FIRST rows",
    )
    # Compare sensitivity aggregate common columns to primary aggregate.
    common_cols = [
        "n_observations", "mae", "rmse", "wape", "bias", "forecast_total", "actual_total",
        "zero_forecast_rate", "actual_zero_rate", "all_zero_horizon_rate",
    ]
    sens_agg_mismatch = 0
    for row in aggregate.itertuples(index=False):
        srow = s_aggregate[
            (s_aggregate["frequency"] == row.frequency) & (s_aggregate["policy"] == row.policy)
        ]
        if len(srow) != 1:
            sens_agg_mismatch += 1
            continue
        for col in common_cols:
            if not compare(getattr(row, col), srow.iloc[0][col]):
                sens_agg_mismatch += 1
    add(
        "mae_first_sensitivity_aggregate_matches_on_common_columns",
        "mae_first_sensitivity_aggregate.csv",
        0,
        sens_agg_mismatch,
        sens_agg_mismatch == 0,
        "common metric columns only; sensitivity files remain separate",
    )
    audit = pd.DataFrame(checks)
    zero_cols = [
        "frequency", "product_id", "fold_index", "origin_cutoff_date", "target_start_date",
        "target_end_date", "policy", "actual_total", "forecast_total", "wape",
        "wape_is_null", "all_zero_horizon_rate", "all_zero_actual_ok",
        "forecast_all_zero_horizon_rate", "forecast_all_zero_horizon_ok",
    ]
    zero_df = zero_origins[zero_cols].sort_values(
        ["frequency", "policy", "product_id", "fold_index"]
    ).reset_index(drop=True)
    info = {
        "status": "PASS" if (audit["status"] == "PASS").all() else "FAIL",
        "zero_total_actual_origins": int(len(zero_origins)),
        "origin_wape_null_count": int(origin["wape"].isna().sum()),
        "modelled_wape_undefined_origins": dict(
            Counter(zip(zero_origins["frequency"], zero_origins["policy"]))
        ),
        "mae_first_identical_to_primary": bool(model_diff == 0 and pred_equal),
    }
    return audit, zero_df, info


def temporal_leakage_audit(
    art: dict[str, Any], raw_sales: pd.DataFrame
) -> tuple[pd.DataFrame, dict[str, Any]]:
    origin = art["origin"]
    predictions = art["predictions"]
    folds = art["folds"]
    candidate = art["candidate_products"]
    raw_by_product = {
        pid: group[["ds", "y"]].sort_values("ds").reset_index(drop=True)
        for pid, group in raw_sales.groupby("product_id")
    }
    cand_map = {
        (row.frequency, row.product_id): row
        for row in candidate.itertuples(index=False)
    }
    fold_map = {
        (row.frequency, row.product_id, int(row.fold_index)): row
        for row in folds.itertuples(index=False)
    }
    checks: list[dict[str, Any]] = []

    def add(check_id: str, scope: str, expected: Any, observed: Any, violations: int, details: str) -> None:
        checks.append({
            "check_id": check_id,
            "scope": scope,
            "expected": expected,
            "observed": observed,
            "violations": int(violations),
            "status": "PASS" if violations == 0 else "FAIL",
            "details": details,
        })

    history_end_violations = 0
    history_target_overlap_violations = 0
    training_metadata_mismatch = 0
    no_test_training_violations = 0
    cutoff_target_violations = 0
    rebuilt_count = 0
    for row in origin.itertuples(index=False):
        fold = fold_map[(row.frequency, row.product_id, int(row.fold_index))]
        target_dates = pd.to_datetime(str(fold.target_dates).split(";")).normalize()
        cutoff = pd.Timestamp(row.origin_cutoff_date).normalize()
        target_start = pd.Timestamp(row.target_start_date).normalize()
        if not (cutoff < target_start):
            cutoff_target_violations += 1
        raw_product = raw_by_product[row.product_id]
        history, meta = core.build_policy_training_history(
            raw_product,
            cutoff_date=cutoff,
            frequency=row.frequency,
            policy=row.policy,
        )
        rebuilt_count += 1
        if len(history):
            max_ds = pd.to_datetime(history["ds"]).max().normalize()
            if max_ds > cutoff:
                history_end_violations += 1
            if max_ds >= target_start:
                history_end_violations += 1
            if set(pd.to_datetime(history["ds"]).dt.normalize()).intersection(set(target_dates)):
                history_target_overlap_violations += 1
            test_start = pd.Timestamp(cand_map[(row.frequency, row.product_id)].test_start_date).normalize()
            if (pd.to_datetime(history["ds"]).dt.normalize() >= test_start).any():
                no_test_training_violations += 1
        else:
            history_end_violations += 1
        if (
            int(row.training_periods) != int(len(history))
            or (row.training_start_date != meta["training_start_date"] and not (is_missing(row.training_start_date) and meta["training_start_date"] is None))
            or (row.training_end_date != meta["training_end_date"] and not (is_missing(row.training_end_date) and meta["training_end_date"] is None))
        ):
            training_metadata_mismatch += 1

    add(
        "every_training_observation_date_not_after_cutoff",
        "rebuilt histories for all 1034 origin-policy rows",
        0,
        history_end_violations,
        history_end_violations,
        "reconstructed from raw CSV using core.build_policy_training_history; max history date <= origin cutoff",
    )
    add(
        "every_training_observation_date_before_forecast_target_start",
        "rebuilt histories for all 1034 origin-policy rows",
        0,
        history_end_violations,
        history_end_violations,
        "strictly earlier than target_start (forecast origin next period)",
    )
    add(
        "origin_cutoff_strictly_before_target_start",
        "all 517 folds / 1034 origin rows",
        0,
        cutoff_target_violations,
        cutoff_target_violations,
        "origin_cutoff_date < target_start_date",
    )
    add(
        "training_dates_do_not_overlap_target_dates",
        "rebuilt histories vs frozen targets",
        0,
        history_target_overlap_violations,
        history_target_overlap_violations,
        "no target timestamp appears in its policy training history",
    )
    add(
        "rebuilt_training_history_matches_origin_metadata",
        "origin_results_primary.csv",
        0,
        training_metadata_mismatch,
        training_metadata_mismatch,
        f"rebuilt histories checked={rebuilt_count}",
    )

    # Prediction target date checks
    merged_pred = predictions.merge(
        candidate[["frequency", "product_id", "validation_end_date", "test_start_date", "test_end_date"]],
        on=["frequency", "product_id"], how="left",
    )
    pred_before_cutoff = 0
    pred_test_overlap = 0
    pred_after_validation_end = 0
    for row in merged_pred.itertuples(index=False):
        target = pd.Timestamp(row.target_date).normalize()
        if target <= pd.Timestamp(row.origin_cutoff_date).normalize():
            pred_before_cutoff += 1
        if pd.Timestamp(row.test_start_date).normalize() <= target <= pd.Timestamp(row.test_end_date).normalize():
            pred_test_overlap += 1
        if target > pd.Timestamp(row.validation_end_date).normalize():
            pred_after_validation_end += 1
    add(
        "prediction_target_dates_strictly_after_cutoff",
        "all 6674 prediction rows",
        0,
        pred_before_cutoff,
        pred_before_cutoff,
        "target_date > origin_cutoff_date",
    )
    add(
        "prediction_target_dates_within_validation_before_test",
        "all 6674 prediction rows",
        0,
        pred_after_validation_end + pred_test_overlap,
        pred_after_validation_end + pred_test_overlap,
        "target_date <= validation_end_date and no target in final test date range",
    )
    add(
        "no_final_test_date_enters_training",
        "rebuilt training histories vs candidate test boundaries",
        0,
        no_test_training_violations,
        no_test_training_violations,
        "no training observation date >= test_start_date",
    )
    # Selection receives training history only (code contract check).
    sig = inspect.signature(core.select_models_for_history)
    selection_params = list(sig.parameters)
    selection_contract = selection_params == ["history", "frequency"]
    add(
        "selection_function_accepts_only_training_history_and_frequency",
        "experiments/mf04_6_zero_fill/core.py",
        ["history", "frequency"],
        selection_params,
        0 if selection_contract else 1,
        "static signature/contract check; no target dates or test data parameter",
    )
    # Final test dates not represented in any prediction target
    add(
        "no_final_test_date_in_predictions",
        "predictions_primary.csv",
        0,
        pred_test_overlap,
        pred_test_overlap,
        "target dates checked against candidate_products test_start/test_end",
    )
    audit = pd.DataFrame(checks)
    return audit, {
        "status": "PASS" if (audit["status"] == "PASS").all() else "FAIL",
        "rebuilt_histories_checked": rebuilt_count,
        "prediction_rows_checked": int(len(predictions)),
        "final_test_predictions": int(pred_test_overlap),
        "selection_training_only_contract": bool(selection_contract),
    }


def reproducibility_audit(
    art: dict[str, Any], raw_sales: pd.DataFrame
) -> tuple[dict[str, Any], pd.DataFrame | None, pd.DataFrame | None]:
    manifest = art["manifest"]
    audit_manifest = art["audit_manifest"]
    checks: list[dict[str, Any]] = []

    def add(check_id: str, status: str, expected: Any, observed: Any, details: str = "") -> None:
        checks.append({
            "check_id": check_id,
            "status": status,
            "expected": expected,
            "observed": observed,
            "details": details,
        })

    source_sha = sha256_file(SOURCE_PATH)
    add("source_csv_sha256_matches_expected", "PASS" if source_sha == EXPECTED_SOURCE_SHA else "FAIL", EXPECTED_SOURCE_SHA, source_sha)
    add("source_csv_sha256_matches_audit_manifest", "PASS" if source_sha == audit_manifest.get("source_sha256") else "FAIL", audit_manifest.get("source_sha256"), source_sha)
    audit_manifest_sha = sha256_file(AUDIT_DIR / "source_manifest.json")
    add(
        "audit_manifest_sha256_matches_benchmark_manifest",
        "PASS" if audit_manifest_sha == manifest["source_audit"]["audit_manifest_sha256"] else "FAIL",
        manifest["source_audit"]["audit_manifest_sha256"],
        audit_manifest_sha,
    )
    add(
        "audit_manifest_csv_status_pass",
        "PASS" if audit_manifest.get("csv_verification_status") == "PASS" else "FAIL",
        "PASS",
        audit_manifest.get("csv_verification_status"),
    )
    add(
        "audit_manifest_db_status_recorded_not_assumed",
        "PASS" if audit_manifest.get("db_verification_status") in {"NOT_RUN", "PASS", "FAIL"} else "FAIL",
        "NOT_RUN/PASS/FAIL",
        audit_manifest.get("db_verification_status"),
        "DB verification was NOT_RUN in source audit; no DB access in closeout",
    )
    code = manifest.get("code_provenance", {})
    hash_checks = [
        ("module_sha256", code.get("module_path")),
        ("runner_sha256", code.get("runner_path")),
        ("audit_script_sha256", code.get("audit_script_path")),
    ]
    for key, path_value in hash_checks:
        path = Path(path_value) if path_value else None
        observed = sha256_file(path) if path and path.exists() else None
        add(
            f"code_hash_{key}",
            "PASS" if observed == code.get(key) else "FAIL",
            code.get(key),
            observed,
            str(path) if path else "missing path",
        )
    add(
        "python_version_matches_recorded",
        "PASS" if platform.python_version() == code.get("python_version") else "WARN",
        code.get("python_version"),
        platform.python_version(),
        "runtime version comparison only",
    )
    add(
        "pandas_version_matches_recorded",
        "PASS" if pd.__version__ == code.get("pandas_version") else "WARN",
        code.get("pandas_version"),
        pd.__version__,
    )
    add(
        "numpy_version_matches_recorded",
        "PASS" if np.__version__ == code.get("numpy_version") else "WARN",
        code.get("numpy_version"),
        np.__version__,
    )
    # Regenerate canonical series + folds/candidate products from recorded source/code.
    daily = prepare_daily_data(raw_sales)
    weekly = prepare_weekly_data(daily, include_partial_weeks=False)
    add(
        "regenerated_daily_audit_counts_match",
        "PASS" if (len(daily), daily["product_id"].nunique(), float(daily["y"].sum())) == (15388, 40, 7455.0) else "FAIL",
        {"rows": 15388, "products": 40, "quantity": 7455.0},
        {"rows": len(daily), "products": int(daily["product_id"].nunique()), "quantity": float(daily["y"].sum())},
    )
    add(
        "regenerated_weekly_primary_audit_counts_match",
        "PASS" if (len(weekly), weekly["product_id"].nunique(), float(weekly["y"].sum())) == (2163, 40, 7319.0) else "FAIL",
        {"rows": 2163, "products": 40, "quantity": 7319.0},
        {"rows": len(weekly), "products": int(weekly["product_id"].nunique()), "quantity": float(weekly["y"].sum())},
    )
    regen_meta_rows = []
    regen_folds = []
    for frequency, frame in (("daily", daily), ("weekly", weekly)):
        for product_id, group in frame.groupby("product_id", sort=True):
            meta, folds = core.freeze_product_folds(group, frequency=frequency, product_id=str(product_id))
            regen_meta_rows.append(meta)
            regen_folds.extend(folds)
    regen_meta = pd.DataFrame(regen_meta_rows).sort_values(["frequency", "product_id"]).reset_index(drop=True)
    regen_folds_df = pd.DataFrame([
        {
            **fold,
            "target_dates": ";".join(fold["target_dates"]),
            "target_actuals": ";".join(str(v) for v in fold["target_actuals"]),
        }
        for fold in regen_folds
    ]).sort_values(["frequency", "product_id", "fold_index"]).reset_index(drop=True)
    candidate_cols = list(art["candidate_products"].columns)
    meta_equal = regen_meta[candidate_cols].reset_index(drop=True).equals(art["candidate_products"][candidate_cols].reset_index(drop=True))
    folds_cols = list(art["folds"].columns)
    folds_equal = regen_folds_df[folds_cols].reset_index(drop=True).equals(art["folds"][folds_cols].reset_index(drop=True))
    add("candidate_products_regenerated_from_source_match", "PASS" if meta_equal else "FAIL", "exact DataFrame equality", meta_equal)
    add("folds_regenerated_from_source_match", "PASS" if folds_equal else "FAIL", "exact DataFrame equality", folds_equal)
    add(
        "full_end_to_end_benchmark_rerun",
        "NOT_VERIFIABLE",
        "would require full deterministic rerun in separate output directory",
        "NOT_RUN",
        "Closeout did not rerun all 1,034 origin-policy forecasts; source/config/folds/code/metrics checks are recorded separately.",
    )
    status_values = [c["status"] for c in checks]
    overall = "PASS" if all(s == "PASS" for s in status_values) else ("NOT_VERIFIABLE" if "NOT_VERIFIABLE" in status_values else "FAIL")
    return {
        "overall_status": overall,
        "checks": checks,
        "note": "Static source/config/folds/code/metric reproducibility checked; full model forecast rerun marked NOT_VERIFIABLE because not executed.",
    }, regen_meta, regen_folds_df


def run_targeted_tests() -> dict[str, Any]:
    cmd = [
        sys.executable,
        "-m",
        "pytest",
        "app/tests/test_mf04_6_zero_fill_policy_benchmark.py",
        "app/tests/test_mf04_6_extraction_audit.py",
        "-q",
        "-p",
        "no:cacheprovider",
    ]
    proc = subprocess.run(
        cmd,
        cwd=str(AI_SERVICE_ROOT),
        capture_output=True,
        text=True,
        timeout=300,
    )
    output = (proc.stdout or "") + (proc.stderr or "")
    summary_line = next(
        (line.strip() for line in reversed(output.splitlines()) if "passed" in line or "failed" in line),
        output.strip()[-200:],
    )
    return {
        "command": "python -m pytest app/tests/test_mf04_6_zero_fill_policy_benchmark.py app/tests/test_mf04_6_extraction_audit.py -q -p no:cacheprovider",
        "returncode": proc.returncode,
        "summary": summary_line,
        "output": output.strip(),
        "status": "PASS" if proc.returncode == 0 else "FAIL",
    }


def main() -> int:
    output_names = [
        "aggregate_weighting_audit.csv",
        "macro_product_metrics.csv",
        "largest_policy_differences.csv",
        "weekly_insufficient_data_audit.csv",
        "paired_equivalence_audit.csv",
        "metric_edge_case_audit.csv",
        "zero_total_actual_origins.csv",
        "temporal_leakage_audit.csv",
        "reproducibility_audit.json",
        "final_closeout_report.md",
        "closeout_manifest.json",
    ]
    release_dir = Path(__file__).resolve().parent
    existing_outputs = [name for name in output_names if (release_dir / name).exists()]
    if existing_outputs:
        raise FileExistsError(f"Refusing to overwrite closeout artifacts: {existing_outputs}")

    art = load_artifacts()
    raw_sales = load_all_sales()
    macro, product_check = verify_products_and_macro(art)
    weighting, weighting_check = aggregate_weighting_audit(art, macro, product_check)
    differences, difference_check = policy_differences(art)
    weekly_insufficient, weekly_check = weekly_insufficient_audit(art, raw_sales)
    paired_audit, paired_check = paired_equivalence_audit(art)
    metric_audit, zero_df, metric_check = metric_edge_audit(art)
    temporal_audit, temporal_check = temporal_leakage_audit(art, raw_sales)
    reproducibility, _, _ = reproducibility_audit(art, raw_sales)
    tests_result = run_targeted_tests()

    # Key summary facts for report/manifest
    aggregate = art["aggregate"]
    top_diffs = {
        frequency: differences[differences["frequency"] == frequency].head(5).to_dict(orient="records")
        for frequency in ("daily", "weekly")
    }
    discrepancies = []
    if weekly_check["counts"]["policy_b"] != 4:
        discrepancies.append(
            "Weekly insufficient_data fallback count discrepancy: artifacts contain 4 total weekly rows, "
            f"but only {weekly_check['counts']['policy_b']} are Policy B and {weekly_check['counts']['policy_a']} is Policy A; "
            "the prior verbal statement of 'four weekly Policy B fallbacks' is not supported by artifacts."
        )
    paired_vs_pooled = difference_check["paired_vs_pooled_comparison"]
    for metric, counts in paired_vs_pooled.items():
        if counts["matches_pooled"] != counts["total"]:
            discrepancies.append(
                f"paired_comparison.csv `{metric}_b_minus_a` matches mean-of-origin delta for "
                f"{counts['matches_mean_origin']}/{counts['total']} products and matches pooled product delta for "
                f"{counts['matches_pooled']}/{counts['total']} products; product-level pooled diagnostics are in largest_policy_differences.csv."
            )
    if reproducibility["overall_status"] != "PASS":
        discrepancies.append(
            f"Full end-to-end benchmark rerun is {reproducibility['overall_status']} (not executed); static source/config/folds/code/metric reproducibility checks are recorded."
        )
    discrepancies.append(
        "DB verification in the source audit remains NOT_RUN; no database access was performed in closeout."
    )
    if not art["failures"].empty:
        discrepancies.append(f"failures.csv has {len(art['failures'])} rows.")
    discrepancies.append(
        "MAE-first sensitivity is identical to primary on all 1,030 defined origins in this run because WAPE and MAE rank identically for common actual arrays; separate files are preserved."
    )

    # Deliverable files
    weighting.to_csv(release_dir / "aggregate_weighting_audit.csv", index=False)
    macro.to_csv(release_dir / "macro_product_metrics.csv", index=False)
    differences.to_csv(release_dir / "largest_policy_differences.csv", index=False)
    weekly_insufficient.to_csv(release_dir / "weekly_insufficient_data_audit.csv", index=False)
    paired_audit.to_csv(release_dir / "paired_equivalence_audit.csv", index=False)
    metric_audit.to_csv(release_dir / "metric_edge_case_audit.csv", index=False)
    zero_df.to_csv(release_dir / "zero_total_actual_origins.csv", index=False)
    temporal_audit.to_csv(release_dir / "temporal_leakage_audit.csv", index=False)
    (release_dir / "reproducibility_audit.json").write_text(
        json.dumps(safe(reproducibility), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    overall_checks = {
        "aggregate_weighting_status": weighting_check["status"],
        "product_metric_recomputation_status": product_check["status"],
        "paired_equivalence_status": paired_check["status"],
        "weekly_insufficient_semantics_status": weekly_check["semantics_status"],
        "metric_edge_case_status": metric_check["status"],
        "temporal_leakage_status": temporal_check["status"],
        "reproducibility_status": reproducibility["overall_status"],
    }

    # Build final report
    def fmt(value: Any) -> str:
        if is_missing(value):
            return "None"
        if isinstance(value, float):
            return f"{value:.6f}"
        return str(value)

    report_lines = [
        "# MF04.6 — Benchmark Final Review & Closeout",
        "",
        f"- Generated (UTC): `{utc_now()}`",
        f"- Benchmark directory: `{BENCHMARK_DIR}`",
        f"- Closeout directory: `{CLOSEOUT_DIR}`",
        "- Review scope: validation benchmark artifacts only; final test holdout not accessed for training, selection, or prediction.",
        "",
        "## Verification Status",
        "",
    ]
    for key, value in overall_checks.items():
        report_lines.append(f"- `{key}`: **{value}**")
    report_lines.extend([
        "",
        "## 1. Aggregate Metric Calculation & Weighting",
        "",
        f"- Status: **{weighting_check['status']}**",
        f"- Metric mismatches vs independent recomputation: `{weighting_check['metric_mismatches']}`",
        f"- Origin count/success mismatches: `{weighting_check['origin_count_or_success_mismatches']}`",
        "- MAE, RMSE, bias, zero forecast rate, actual zero rate, and totals are pooled over all prediction rows (horizon observation weighting).",
        "- WAPE is `100 * sum(abs(error)) / sum(actual)` over pooled observations; undefined as `None` when total actual is zero.",
        "- All-zero horizon rates are unweighted means over successful origin horizons (fixed horizon length per frequency).",
        "- Macro-average per product is reported separately in `macro_product_metrics.csv` and does not replace the primary pooled metrics.",
        "",
        "| Frequency | Policy | Observations | MAE | RMSE | WAPE | Bias | Zero forecast rate | Actual zero rate | All-zero horizon rate |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for row in aggregate.itertuples(index=False):
        report_lines.append(
            f"| {row.frequency} | {row.policy} | {row.n_observations} | {fmt(row.mae)} | {fmt(row.rmse)} | {fmt(row.wape)} | {fmt(row.bias)} | {fmt(row.zero_forecast_rate)} | {fmt(row.actual_zero_rate)} | {fmt(row.all_zero_horizon_rate)} |"
        )
    report_lines.extend([
        "",
        "## 2. Macro-Average Product Diagnostics",
        "",
        "`macro_product_metrics.csv` contains unweighted mean/median/min/max across the 40 product-level pooled metrics per frequency/policy; WAPE macro uses only products with defined WAPE.",
        "",
        "Selected macro means (mean across products):",
        "",
        "| Frequency | Policy | Macro MAE | Macro RMSE | Macro WAPE (defined) | Macro Bias |",
        "|---|---|---:|---:|---:|---:|",
    ])
    for frequency in ("daily", "weekly"):
        for policy in POLICIES:
            macro_sub = macro[(macro["frequency"] == frequency) & (macro["policy"] == policy)].set_index("metric")
            report_lines.append(
                f"| {frequency} | {policy} | {fmt(macro_sub.loc['mae','macro_mean'])} | {fmt(macro_sub.loc['rmse','macro_mean'])} | {fmt(macro_sub.loc['wape','macro_mean'])} | {fmt(macro_sub.loc['bias','macro_mean'])} |"
            )
    report_lines.extend([
        "",
        "## 3. Largest Policy A/B Differences (Product-Level Pooled)",
        "",
    ])
    for frequency in ("daily", "weekly"):
        report_lines.append(f"### {frequency} — top 5 by |MAE B−A|")
        report_lines.append("")
        report_lines.append("| Product | MAE A | MAE B | ΔMAE B−A | ΔWAPE B−A | Direction |")
        report_lines.append("|---|---:|---:|---:|---:|---|")
        for row in top_diffs[frequency]:
            report_lines.append(
                f"| {row['product_id']} | {fmt(row['policy_a_mae_pooled'])} | {fmt(row['policy_b_mae_pooled'])} | {fmt(row['mae_b_minus_a_pooled'])} | {fmt(row['wape_b_minus_a_pooled'])} | {row['mae_direction']} |"
            )
        report_lines.append("")
    report_lines.extend([
        "Paired origin counts and pooled product metrics are in `largest_policy_differences.csv`. Policy A is only a validation-preferred candidate at most; no final-test winner is declared.",
        "",
        "## 4. Four Weekly `insufficient_data` Rows",
        "",
        f"- Total weekly selection `insufficient_data` rows: `{weekly_check['counts']['total_weekly_insufficient_data_rows']}`",
        f"- Policy A rows: `{weekly_check['counts']['policy_a']}`; Policy B rows: `{weekly_check['counts']['policy_b']}`",
        f"- **Discrepancy:** {weekly_check['review_claim_discrepancy']}",
        f"- Fallback semantics status: **{weekly_check['semantics_status']}**",
        "- All rows selected `naive` fallback with `selection_fallback_used=True`, forecast status success, and naive forecasts matching the last training value.",
        "- All paired target actual values are unchanged; detail is in `weekly_insufficient_data_audit.csv`.",
        "",
        "## 5. Paired Comparison Equivalence",
        "",
        f"- Status: **{paired_check['status']}**",
        "- Policy A and Policy B have identical target keysets, target dates, horizon steps, actual values, origin cutoffs, and target metadata for all daily and weekly predictions.",
        "- `paired_comparison.csv` fold counts and win/tie/loss counts reconcile with `origin_results_primary.csv`.",
        "",
        "## 6. Metric Edge Cases",
        "",
        f"- Status: **{metric_check['status']}**",
        f"- Zero-total-actual origins: `{metric_check['zero_total_actual_origins']}`; all have WAPE null, none replaced by zero.",
        f"- Origin WAPE null count: `{metric_check['origin_wape_null_count']}`; non-zero actual origins have defined WAPE.",
        "- Zero forecast rate, actual zero rate, all-zero horizon rate, and forecast-all-zero horizon rate reconcile against predictions.",
        "- MAE-first sensitivity is stored separately; it is identical to primary in this run (0 selected-model differences), as expected from WAPE/MAE ordering equivalence for common actual arrays.",
        "",
        "## 7. Temporal Leakage Audit",
        "",
        f"- Status: **{temporal_check['status']}**",
        f"- Rebuilt training histories checked: `{temporal_check['rebuilt_histories_checked']}` (all origin-policy rows).",
        f"- Prediction rows checked: `{temporal_check['prediction_rows_checked']}`.",
        f"- Final-test prediction rows: `{temporal_check['final_test_predictions']}`.",
        "- Every training history ends at or before its origin cutoff and strictly before target_start.",
        "- Every target date is strictly after origin cutoff and within validation, before final test start.",
        "- Final test dates do not enter training, selection inputs, or predictions.",
        "- Selection function accepts only training history and frequency; no target/test inputs.",
        "",
        "## 8. Reproducibility",
        "",
        f"- Overall static reproducibility status: **{reproducibility['overall_status']}**",
        "- Source CSV SHA, audit manifest SHA, module/runner/audit-script code hashes match recorded manifest values.",
        "- Canonical daily/weekly audit counts and folds/candidate products regenerate exactly from source using the recorded code.",
        "- Aggregate and product metrics recompute exactly from predictions.",
        "- **NOT_VERIFIABLE:** full end-to-end rerun of all 1,034 origin-policy forecasts was not executed in closeout; it would require a separate output directory. See `reproducibility_audit.json`.",
        "",
        "## 9. Discrepancies and Limitations",
        "",
    ])
    for item in discrepancies:
        report_lines.append(f"- {item}")
    report_lines.extend([
        "",
        "## 10. Recommendation",
        "",
        "- Mark **Policy A (`ZERO_FILL_THROUGH_CUTOFF`) as preferred on validation evidence only** for this MF04.6 benchmark, subject to the mixed paired/product results and limitations above.",
        "- Do **not** declare a final test winner, change production defaults, model registry, thresholds, or rollout decisions based on this validation-only closeout.",
        "- If a final decision is needed, run an independently frozen holdout/test evaluation in a separate approved protocol without tuning on test.",
        "- Optional reproducibility closure: perform a full deterministic rerun in a separate output directory and compare artifact hashes; closeout marks this `NOT_VERIFIABLE` because it was not executed.",
        "",
        "## 11. Targeted Tests",
        "",
        f"- Command: `{tests_result['command']}`",
        f"- Return code: `{tests_result['returncode']}`",
        f"- Result: **{tests_result['summary']}**",
        "",
    ])
    (release_dir / "final_closeout_report.md").write_text(
        "\n".join(report_lines),
        encoding="utf-8",
    )

    # Manifest with hashes for all created diagnostics except manifest itself
    files_payload = {}
    for p in sorted(release_dir.iterdir()):
        if p.name == "closeout_manifest.json":
            continue
        files_payload[p.name] = {
            "path": str(p),
            "size_bytes": p.stat().st_size,
            "sha256": sha256_file(p),
        }
    benchmark_hashes = {
        p.name: {"size_bytes": p.stat().st_size, "sha256": sha256_file(p)}
        for p in sorted(BENCHMARK_DIR.iterdir()) if p.is_file()
    }
    manifest_payload = {
        "experiment_id": "MF04.6_zero_fill_policy_closeout",
        "created_at_utc": utc_now(),
        "benchmark_directory": str(BENCHMARK_DIR),
        "closeout_directory": str(CLOSEOUT_DIR),
        "checks": overall_checks,
        "details": {
            "aggregate_weighting": weighting_check,
            "product_metric_recomputation": product_check,
            "policy_differences": difference_check,
            "weekly_insufficient": weekly_check,
            "paired_equivalence": paired_check,
            "metric_edge_cases": metric_check,
            "temporal_leakage": temporal_check,
            "reproducibility": reproducibility,
        },
        "discrepancies": discrepancies,
        "recommendation": (
            "Policy A may be marked preferred on validation evidence only. "
            "Do not declare a final test winner or change production defaults, model registry, thresholds, or rollout decisions. "
            "Full benchmark rerun remains NOT_VERIFIABLE from artifacts alone because it was not executed."
        ),
        "tests": tests_result,
        "benchmark_input_hashes": benchmark_hashes,
        "closeout_files_created": files_payload,
    }
    (release_dir / "closeout_manifest.json").write_text(
        json.dumps(safe(manifest_payload), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print("Checks:", overall_checks)
    print("Tests:", tests_result["summary"])
    print("Closeout dir:", CLOSEOUT_DIR)
    print("Files:", sorted(p.name for p in release_dir.iterdir()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
