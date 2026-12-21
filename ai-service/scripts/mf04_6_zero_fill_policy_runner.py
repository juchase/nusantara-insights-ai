#!/usr/bin/env python3
"""MF04.6 Policy A/B zero-fill benchmark runner (isolated, read-only)."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import sys
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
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
AUDIT_MANIFEST_PATH = AUDIT_DIR / "source_manifest.json"
OUTPUT_DIR = AUDIT_DIR / "benchmark"
SOURCE_PATH = AI_SERVICE_ROOT / "data" / "olist_dataset_final.csv"
EXPECTED_SOURCE_SHA256 = "85ed0610bcf841909efa0b8ba8be6699c9a8c6110f5ea5f0950cee55eb7401ef"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def json_safe(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    if isinstance(value, np.ndarray):
        return [json_safe(v) for v in value.tolist()]
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        numeric = float(value)
        return None if not math.isfinite(numeric) else numeric
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if value is pd.NA or value is pd.NaT:
        return None
    if isinstance(value, (pd.Timestamp, datetime)):
        return value.isoformat()
    if isinstance(value, (np.bool_,)):
        return bool(value)
    if isinstance(value, (str, int, bool)) or value is None:
        return value
    return str(value)


def dataframe_to_records(df: pd.DataFrame) -> list[dict[str, Any]]:
    return [json_safe(row) for row in df.to_dict(orient="records")]


def verify_audit_baseline() -> dict[str, Any]:
    if not AUDIT_MANIFEST_PATH.exists():
        raise FileNotFoundError(f"Audit manifest not found: {AUDIT_MANIFEST_PATH}")
    if not SOURCE_PATH.exists():
        raise FileNotFoundError(f"Source CSV not found: {SOURCE_PATH}")
    manifest = json.loads(AUDIT_MANIFEST_PATH.read_text(encoding="utf-8"))
    source_sha = sha256_file(SOURCE_PATH)
    if manifest.get("csv_verification_status") != "PASS":
        raise RuntimeError("Audit manifest CSV verification is not PASS.")
    if manifest.get("source_sha256") != source_sha:
        raise RuntimeError("Source CSV SHA-256 differs from audit manifest.")
    if source_sha != EXPECTED_SOURCE_SHA256:
        raise RuntimeError("Source CSV SHA-256 differs from approved baseline.")
    if manifest.get("aggregate_counts", {}).get("products") != 40:
        raise RuntimeError("Audit manifest does not describe 40 products.")
    return {
        "audit_manifest_path": str(AUDIT_MANIFEST_PATH),
        "audit_manifest_sha256": sha256_file(AUDIT_MANIFEST_PATH),
        "audit_manifest_csv_status": manifest.get("csv_verification_status"),
        "audit_manifest_db_status": manifest.get("db_verification_status"),
        "source_path": str(SOURCE_PATH),
        "source_sha256": source_sha,
        "audit_aggregate_counts": manifest.get("aggregate_counts"),
    }


def freeze_experiment() -> dict[str, Any]:
    raw_sales = load_all_sales()
    daily = prepare_daily_data(raw_sales)
    weekly = prepare_weekly_data(daily, include_partial_weeks=False)
    if daily["product_id"].nunique() != 40 or weekly["product_id"].nunique() != 40:
        raise RuntimeError("Canonical Policy A series do not contain 40 products.")
    if len(daily) != 15388 or len(weekly) != 2163:
        raise RuntimeError(
            f"Canonical Policy A audit counts differ: daily={len(daily)}, weekly={len(weekly)}"
        )
    if float(daily["y"].sum()) != 7455.0 or float(weekly["y"].sum()) != 7319.0:
        raise RuntimeError("Canonical Policy A quantities differ from approved audit.")

    product_meta_rows: list[dict[str, Any]] = []
    all_folds: list[dict[str, Any]] = []
    for frequency, frame in (("daily", daily), ("weekly", weekly)):
        for product_id, group in frame.groupby("product_id", sort=True):
            meta, folds = core.freeze_product_folds(
                group,
                frequency=frequency,
                product_id=str(product_id),
            )
            product_meta_rows.append(meta)
            all_folds.extend(folds)

    product_meta = pd.DataFrame(product_meta_rows).sort_values(
        ["frequency", "product_id"]
    ).reset_index(drop=True)
    folds_df = pd.DataFrame([
        {
            **fold,
            "target_dates": ";".join(fold["target_dates"]),
            "target_actuals": ";".join(
                str(value) for value in fold["target_actuals"]
            ),
        }
        for fold in all_folds
    ]).sort_values(["frequency", "product_id", "fold_index"]).reset_index(drop=True)

    if len(product_meta) != 80 or product_meta.groupby("frequency")["product_id"].nunique().to_dict() != {
        "daily": 40,
        "weekly": 40,
    }:
        raise RuntimeError("Frozen candidate product universe is invalid.")
    return {
        "raw_sales": raw_sales,
        "daily": daily,
        "weekly": weekly,
        "product_meta": product_meta,
        "folds_df": folds_df,
        "folds": all_folds,
    }


def _run_task_payload(task: dict[str, Any]) -> dict[str, Any]:
    return core.process_product_frequency_task(task)


def run_benchmark(frozen: dict[str, Any], workers: int) -> dict[str, Any]:
    raw_sales = frozen["raw_sales"]
    folds_by_product_freq: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for fold in frozen["folds"]:
        key = (fold["frequency"], fold["product_id"])
        folds_by_product_freq.setdefault(key, []).append(fold)

    tasks: list[dict[str, Any]] = []
    for frequency in ("daily", "weekly"):
        for product_id in sorted(raw_sales["product_id"].unique()):
            product_raw = raw_sales.loc[
                raw_sales["product_id"] == product_id, ["ds", "y"]
            ].sort_values("ds")
            raw_records = [
                (row.ds.strftime("%Y-%m-%d"), float(row.y))
                for row in product_raw.itertuples(index=False)
            ]
            key = (frequency, str(product_id))
            tasks.append({
                "frequency": frequency,
                "product_id": str(product_id),
                "raw_sales": raw_records,
                "folds": folds_by_product_freq.get(key, []),
            })

    results: list[dict[str, Any]] = []
    if workers > 1:
        with ProcessPoolExecutor(max_workers=workers) as executor:
            for result in executor.map(_run_task_payload, tasks):
                results.append(result)
    else:
        for task in tasks:
            results.append(_run_task_payload(task))

    results.sort(key=lambda item: (item["frequency"], item["product_id"]))
    primary_origin_rows: list[dict[str, Any]] = []
    primary_prediction_rows: list[dict[str, Any]] = []
    sensitivity_origin_rows: list[dict[str, Any]] = []
    sensitivity_prediction_rows: list[dict[str, Any]] = []
    for item in results:
        primary_origin_rows.extend(item["primary_origin_rows"])
        primary_prediction_rows.extend(item["primary_prediction_rows"])
        sensitivity_origin_rows.extend(item["sensitivity_origin_rows"])
        sensitivity_prediction_rows.extend(item["sensitivity_prediction_rows"])

    origin_results = pd.DataFrame(primary_origin_rows).sort_values(
        ["frequency", "product_id", "fold_index", "policy"]
    ).reset_index(drop=True)
    predictions = pd.DataFrame(primary_prediction_rows).sort_values(
        ["frequency", "product_id", "fold_index", "policy", "horizon_step"]
    ).reset_index(drop=True)
    sensitivity_origin = pd.DataFrame(sensitivity_origin_rows).sort_values(
        ["frequency", "product_id", "fold_index", "policy"]
    ).reset_index(drop=True)
    sensitivity_predictions = pd.DataFrame(sensitivity_prediction_rows).sort_values(
        ["frequency", "product_id", "fold_index", "policy", "horizon_step"]
    ).reset_index(drop=True)

    product_results, aggregate = core.summarize_by_product_and_aggregate(
        origin_results, predictions
    )
    sensitivity_aggregate = core.build_mae_first_aggregate(
        sensitivity_origin, sensitivity_predictions
    )
    paired = core.build_paired_comparison(origin_results, product_results)
    failures = origin_results.loc[
        (origin_results["forecast_status"] != "success")
        | (origin_results["selection_status"] == "failed")
    ].copy()
    return {
        "origin_results": origin_results,
        "predictions": predictions,
        "sensitivity_origin": sensitivity_origin,
        "sensitivity_predictions": sensitivity_predictions,
        "product_results": product_results,
        "aggregate": aggregate,
        "sensitivity_aggregate": sensitivity_aggregate,
        "paired": paired,
        "failures": failures,
    }


def _aggregate_markdown_table(df: pd.DataFrame) -> str:
    columns = [
        "frequency",
        "policy",
        "expected_origins",
        "successful_origins",
        "failed_origins",
        "products_with_predictions",
        "n_observations",
        "mae",
        "rmse",
        "wape",
        "bias",
        "zero_forecast_rate",
        "actual_zero_rate",
        "all_zero_horizon_rate",
        "forecast_all_zero_horizon_rate",
    ]
    lines = [
        "| " + " | ".join(columns) + " |",
        "| " + " | ".join(["---"] * len(columns)) + " |",
    ]
    for row in df.to_dict(orient="records"):
        values = []
        for column in columns:
            value = row.get(column)
            if value is None or (isinstance(value, float) and not math.isfinite(value)):
                values.append("None")
            elif isinstance(value, float):
                values.append(f"{value:.6f}")
            else:
                values.append(str(value))
        lines.append("| " + " | ".join(values) + " |")
    return "\n".join(lines)


def write_outputs(
    *,
    audit_info: dict[str, Any],
    frozen: dict[str, Any],
    results: dict[str, Any],
    workers: int,
) -> None:
    if OUTPUT_DIR.exists():
        raise FileExistsError(f"Refusing to overwrite existing benchmark output: {OUTPUT_DIR}")
    OUTPUT_DIR.mkdir(parents=True, exist_ok=False)

    product_meta = frozen["product_meta"]
    folds_df = frozen["folds_df"]
    origin = results["origin_results"]
    predictions = results["predictions"]
    s_origin = results["sensitivity_origin"]
    s_predictions = results["sensitivity_predictions"]
    product_results = results["product_results"]
    aggregate = results["aggregate"]
    s_aggregate = results["sensitivity_aggregate"]
    paired = results["paired"]
    failures = results["failures"]

    product_meta.to_csv(OUTPUT_DIR / "candidate_products.csv", index=False)
    folds_df.to_csv(OUTPUT_DIR / "folds.csv", index=False)
    origin.to_csv(OUTPUT_DIR / "origin_results_primary.csv", index=False)
    predictions.to_csv(OUTPUT_DIR / "predictions_primary.csv", index=False)
    product_results.to_csv(OUTPUT_DIR / "product_results_primary.csv", index=False)
    aggregate.to_csv(OUTPUT_DIR / "aggregate_results_primary.csv", index=False)
    s_origin.to_csv(OUTPUT_DIR / "mae_first_sensitivity_origin_results.csv", index=False)
    s_predictions.to_csv(OUTPUT_DIR / "mae_first_sensitivity_predictions.csv", index=False)
    s_aggregate.to_csv(OUTPUT_DIR / "mae_first_sensitivity_aggregate.csv", index=False)
    paired.to_csv(OUTPUT_DIR / "paired_comparison.csv", index=False)
    failures.to_csv(OUTPUT_DIR / "failures.csv", index=False)

    origin_cutoffs = sorted(origin["origin_cutoff_date"].dropna().unique().tolist())
    folds_by_frequency = {
        frequency: int((folds_df["frequency"] == frequency).sum())
        for frequency in ("daily", "weekly")
    }
    origin_rows_by_frequency_policy = (
        origin.groupby(["frequency", "policy"]).size().reset_index(name="count")
        .to_dict(orient="records")
    )
    code_provenance = {
        "module_path": str(AI_SERVICE_ROOT / "experiments" / "mf04_6_zero_fill" / "core.py"),
        "module_sha256": sha256_file(
            AI_SERVICE_ROOT / "experiments" / "mf04_6_zero_fill" / "core.py"
        ),
        "runner_path": str(Path(__file__).resolve()),
        "runner_sha256": sha256_file(Path(__file__).resolve()),
        "audit_script_path": str(
            AI_SERVICE_ROOT / "scripts" / "run_mf04_6_zero_fill_policy_audit.py"
        ),
        "audit_script_sha256": sha256_file(
            AI_SERVICE_ROOT / "scripts" / "run_mf04_6_zero_fill_policy_audit.py"
        ),
        "python_version": platform.python_version(),
        "pandas_version": pd.__version__,
        "numpy_version": np.__version__,
        "workers_used": int(workers),
    }

    manifest = {
        "experiment_id": "MF04.6_zero_fill_policy_benchmark",
        "artifact_version": "mf04_6_zero_fill_policy_v1",
        "created_at_utc": utc_now(),
        "output_directory": str(OUTPUT_DIR),
        "source_audit": audit_info,
        "policies": {
            core.POLICY_A: "Zero-fill every period through origin cutoff in training history.",
            core.POLICY_B: "Zero-fill through cutoff then remove only trailing zero periods from training; internal zeros preserved.",
        },
        "scope": {
            "policy_ab_benchmark_executed": True,
            "production_changes": False,
            "db_access": False,
            "policy_winner_claimed": False,
        },
        "candidate_universe": {
            "products": int(frozen["raw_sales"]["product_id"].nunique()),
            "products_by_frequency": product_meta.groupby("frequency")["product_id"].nunique().to_dict(),
            "frozen_with_canonical_policy_a_history": True,
        },
        "split_and_folds": {
            "method": "per-product chronological 60/20/20 split; rolling-origin complete horizons inside validation only",
            "ratios": core.SPLIT_RATIOS,
            "daily_horizon": 7,
            "weekly_horizon": 4,
            "folds_by_frequency": folds_by_frequency,
            "total_folds": int(len(folds_df)),
            "origin_cutoff_min": origin_cutoffs[0] if origin_cutoffs else None,
            "origin_cutoff_max": origin_cutoffs[-1] if origin_cutoffs else None,
            "test_holdout_used_for_training_or_evaluation": False,
            "folds_file": "folds.csv",
        },
        "preprocessing": {
            "source_csv": audit_info["source_path"],
            "source_sha256": audit_info["source_sha256"],
            "daily": "Raw sales <= cutoff; prepare_daily_history with data_through_date=cutoff for Policy A; Policy B trims trailing zero days only.",
            "weekly": "Raw sales <= cutoff; daily Policy A history to cutoff then aggregate_weekly_history(include_partial_weeks=False); Policy B trims trailing zero weeks only.",
            "training_history_built_independently_per_origin": True,
            "audit_series_not_reused_as_training_input": True,
        },
        "model_selection": {
            "candidate_models": list(core.CANDIDATE_MODELS),
            "primary_ordering": "WAPE (defined first; undefined last) -> MAE -> RMSE -> model name",
            "primary_implementation": "existing selection_core.rank_production_evaluations",
            "internal_validation_window": "last two complete horizons inside policy training history only",
            "min_internal_train_points": {"daily": 21, "weekly": 8},
            "internal_validation_folds": 2,
            "mae_first_sensitivity": "separate artifact files only; ordering MAE -> RMSE -> WAPE -> model name; never used for primary decision",
            "candidate_extensions_excluded": ["holt_winters_7", "sarima_7", "arima"],
            "exclusion_reason": "expensive statistical extensions omitted from isolated zero-fill policy benchmark; fixed common candidate set used for both policies",
        },
        "metrics_definitions": {
            "wape": "100 * sum(abs(actual - forecast)) / sum(actual); None when sum(actual) == 0, never replaced by zero",
            "mae": "mean(abs(actual - forecast))",
            "rmse": "sqrt(mean((actual - forecast)^2))",
            "bias": "mean(forecast - actual); positive = over-forecast",
            "zero_forecast_rate": "fraction of individual forecasts equal to zero",
            "actual_zero_rate": "fraction of individual actual values equal to zero",
            "all_zero_horizon_rate": "fraction of origin horizons where all actual values are zero (WAPE undefined horizon)",
            "forecast_all_zero_horizon_rate": "fraction of origin horizons where all forecast values are zero",
        },
        "aggregate_primary": dataframe_to_records(aggregate),
        "aggregate_mae_first_sensitivity": dataframe_to_records(s_aggregate),
        "origin_result_counts": origin_rows_by_frequency_policy,
        "failures": {
            "count": int(len(failures)),
            "file": "failures.csv",
        },
        "paired_comparison": {
            "file": "paired_comparison.csv",
            "note": "Descriptive B minus A deltas and paired origin win/tie/loss counts; no automatic policy winner declared.",
        },
        "artifacts": [
            "benchmark_manifest.json",
            "candidate_products.csv",
            "folds.csv",
            "origin_results_primary.csv",
            "predictions_primary.csv",
            "product_results_primary.csv",
            "aggregate_results_primary.csv",
            "mae_first_sensitivity_origin_results.csv",
            "mae_first_sensitivity_predictions.csv",
            "mae_first_sensitivity_aggregate.csv",
            "paired_comparison.csv",
            "failures.csv",
            "report.md",
        ],
        "limitations": [
            "Benchmark uses per-product validation rolling-origin folds only; final 20% chronological test holdout is not used for training, model selection, or evaluation.",
            "Per-origin models are selected using internal last-two-complete-horizon walk-forward validation from the policy-specific training history only.",
            "Candidate set is fixed to eight production base models; seasonal/ARIMA extensions are excluded for tractability.",
            "No policy winner is claimed automatically; inspect paired results and limitations before interpretation.",
        ],
        "code_provenance": code_provenance,
    }
    (OUTPUT_DIR / "benchmark_manifest.json").write_text(
        json.dumps(json_safe(manifest), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    lines = [
        "# MF04.6 — Policy A/B Zero-Fill Benchmark Report",
        "",
        f"- Generated (UTC): `{manifest['created_at_utc']}`",
        f"- Output directory: `{OUTPUT_DIR}`",
        "- Policy A: `ZERO_FILL_THROUGH_CUTOFF`",
        "- Policy B: `EXCLUDE_TRAILING_ZERO_PERIODS`",
        "- Policy A/B benchmark executed: **YES**",
        "- Production changes / DB access: **NO**",
        "- Policy winner claimed: **NO** (descriptive paired results only)",
        "",
        "## Frozen Universe and Folds",
        "",
        f"- Products: `{manifest['candidate_universe']['products']}`",
        f"- Fold counts: `{json.dumps(folds_by_frequency)}`",
        f"- Total folds: `{len(folds_df)}`",
        f"- Primary origins rows: `{len(origin)}`",
        f"- Primary prediction rows: `{len(predictions)}`",
        f"- Failures: `{len(failures)}`",
        "",
        "## Primary Aggregate Metrics",
        "",
        _aggregate_markdown_table(aggregate),
        "",
        "## Separate MAE-First Sensitivity Aggregate",
        "",
        _aggregate_markdown_table(s_aggregate),
        "",
        "## Failures",
        "",
        f"- Failure rows: `{len(failures)}`",
    ]
    if len(failures):
        lines.append("- See `failures.csv` for exact per-origin failure rows.")
    lines.extend([
        "",
        "## Limitations",
        "",
    ])
    for limitation in manifest["limitations"]:
        lines.append(f"- {limitation}")
    lines.append("")
    (OUTPUT_DIR / "report.md").write_text("\n".join(lines), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Run MF04.6 Policy A/B benchmark.")
    parser.add_argument("--workers", type=int, default=1)
    args = parser.parse_args()
    if args.workers < 1:
        raise ValueError("--workers must be >= 1")
    if OUTPUT_DIR.exists():
        print(f"ERROR: benchmark output already exists: {OUTPUT_DIR}", file=sys.stderr)
        return 2
    audit_info = verify_audit_baseline()
    frozen = freeze_experiment()
    results = run_benchmark(frozen, args.workers)
    write_outputs(
        audit_info=audit_info,
        frozen=frozen,
        results=results,
        workers=args.workers,
    )
    print("Output:", OUTPUT_DIR)
    print("Folds:", dict(frozen["folds_df"].groupby("frequency").size()))
    print("Origin rows:", len(results["origin_results"]))
    print("Prediction rows:", len(results["predictions"]))
    print("Failures:", len(results["failures"]))
    print(results["aggregate"].to_string(index=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
