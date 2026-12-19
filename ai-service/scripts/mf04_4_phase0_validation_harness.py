"""MF-04.4 Phase 0 validation-only baseline and comparator harness.

This harness intentionally uses only the deterministic synthetic
train/validation fixture in ``tests/fixtures/mf04_4_phase0_validation_histories.json``.
It never loads the Olist dataset, the Phase 36 final test split, historical
Phase 36 artifacts, or production persistence. It does not choose or tune any
``robust_v2`` threshold.

Default output directory:
``ai-service/backtesting_results/mf04_4_phase0_baseline_v1``
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import math
import os
import platform
import re
import subprocess
import sys
import tempfile
from datetime import date, datetime
from pathlib import Path
from typing import Any

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = AI_SERVICE_ROOT.parent
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

import numpy as np
import pandas as pd

from app.services.backtesting.holdout_backtest_engine import (
    run_holdout_rolling_origin_backtest,
)
from app.services.backtesting.validation_selection import select_validation_models
from app.services.forecasting_v2.adaptive_selection.evaluator import (
    run_adaptive_evaluation,
)
from app.services.forecasting_v2.adaptive_selection.validation import (
    get_candidate_models,
)
from app.services.forecasting_v2.forecast_engine import HORIZONS
from app.services.forecasting_v2.model_registry import (
    WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE,
    get_daily_model,
)
from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    STATIC_REGISTRY_EVALUATION_VERSION,
)
from scripts import run_phase36_validation as phase36_validation

DEFAULT_FIXTURE = (
    AI_SERVICE_ROOT
    / "tests"
    / "fixtures"
    / "mf04_4_phase0_validation_histories.json"
)
DEFAULT_OUTPUT_DIR = (
    AI_SERVICE_ROOT
    / "backtesting_results"
    / "mf04_4_phase0_baseline_v1"
)
HISTORICAL_PHASE36_DIR = AI_SERVICE_ROOT / "backtesting_results" / "phase36"
PACKAGE_NAMES = (
    "numpy",
    "pandas",
    "statsmodels",
    "prophet",
    "scikit-learn",
    "scipy",
    "pytest",
)
DATE_ONLY_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SOURCE_FILE_PATHS = (
    "ai-service/scripts/run_phase36_validation.py",
    "ai-service/scripts/run_phase36_test.py",
    "ai-service/scripts/mf04_4_phase0_validation_harness.py",
    "ai-service/app/services/backtesting/validation_selection.py",
    "ai-service/app/services/backtesting/holdout_backtest_engine.py",
    "ai-service/app/services/backtesting/temporal_split.py",
    "ai-service/app/services/backtesting/preprocessing.py",
    "ai-service/app/services/backtesting/evaluation/metrics.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/validation.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/evaluator.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/selection_service.py",
    "ai-service/app/services/forecasting_v2/selection_policy.py",
    "ai-service/app/services/forecasting_v2/model_registry.py",
    "ai-service/app/services/forecasting_v2/forecast_engine.py",
    "ai-service/app/services/forecasting_v2/model_runner.py",
    "ai-service/tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py",
    "ai-service/app/tests/test_mf04_4_phase0_legacy_production_golden.py",
    "ai-service/tests/backtesting/test_mf04_4_phase0_harness.py",
    "ai-service/tests/fixtures/mf04_4_phase0_validation_histories.json",
)


class BaselineExistsError(FileExistsError):
    """Raised when a baseline already exists and --force was not provided."""


def json_safe(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(key): json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(item) for item in value]
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        return None if pd.isna(value) else float(value)
    if isinstance(value, (np.bool_,)):
        return bool(value)
    if isinstance(value, (pd.Timestamp, datetime, date)):
        return value.isoformat()
    if value is pd.NA or value is pd.NaT:
        return None
    if isinstance(value, float):
        return None if pd.isna(value) else value
    if isinstance(value, (str, int, bool)) or value is None:
        return value
    return str(value)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def git_metadata() -> dict[str, Any]:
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


def package_versions() -> dict[str, str | None]:
    versions: dict[str, str | None] = {}
    for package in PACKAGE_NAMES:
        try:
            versions[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            versions[package] = None
    return versions


def collect_source_hashes(
    source_paths: tuple[str, ...] = SOURCE_FILE_PATHS,
) -> dict[str, dict[str, str | None]]:
    hashes: dict[str, dict[str, str | None]] = {}
    for relative_path in source_paths:
        source_path = REPO_ROOT / relative_path
        if not source_path.is_file():
            hashes[relative_path] = {"sha256": None, "status": "missing"}
            continue
        hashes[relative_path] = {
            "sha256": sha256_file(source_path),
            "status": "present",
        }
    return hashes


def _validate_fixture_values(values: Any, label: str) -> None:
    if not isinstance(values, list) or not values:
        raise ValueError(f"{label} must be a non-empty list of y values.")
    for index, value in enumerate(values):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{label}[{index}] must be a numeric value.")
        numeric = float(value)
        if not math.isfinite(numeric):
            raise ValueError(f"{label}[{index}] must be finite.")
        if numeric < 0:
            raise ValueError(f"{label}[{index}] must be non-negative.")


def _validate_fixture_dates(dates: Any, label: str) -> pd.Series:
    if not isinstance(dates, list) or not dates:
        raise ValueError(f"{label} must be a non-empty list of dates.")
    parsed = []
    for index, value in enumerate(dates):
        if not isinstance(value, str) or not DATE_ONLY_PATTERN.fullmatch(value):
            raise ValueError(f"{label}[{index}] must use YYYY-MM-DD format.")
        try:
            timestamp = pd.Timestamp(datetime.strptime(value, "%Y-%m-%d"))
        except ValueError as exc:
            raise ValueError(f"{label}[{index}] is not a valid date: {value}") from exc
        parsed.append(timestamp)
    series = pd.Series(parsed)
    if series.duplicated().any():
        raise ValueError(f"{label} contains duplicate dates.")
    if not series.is_monotonic_increasing:
        raise ValueError(f"{label} dates must be strictly monotonically increasing.")
    return series


def load_validation_fixture(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise FileNotFoundError(f"Validation fixture not found: {path}")
    payload = json.loads(path.read_text(encoding="utf-8"))
    if payload.get("fixture_version") != "mf04-4-phase0-v1":
        raise ValueError("Unexpected validation fixture version.")
    if set(payload) != {"fixture_version", "description", "daily", "weekly"}:
        raise ValueError("Fixture must contain only daily/weekly validation histories.")
    for frequency in ("daily", "weekly"):
        frequency_data = payload[frequency]
        if set(frequency_data) != {"frequency", "horizon", "products"}:
            raise ValueError(f"Unexpected fixture keys for {frequency}.")
        if frequency_data["frequency"] != frequency:
            raise ValueError(f"Frequency mismatch for {frequency}.")
        if frequency_data["horizon"] != HORIZONS["D" if frequency == "daily" else "W"]:
            raise ValueError(f"Horizon mismatch for {frequency}.")
        if not frequency_data["products"]:
            raise ValueError(f"No fixture products for {frequency}.")
        for product_id, product in frequency_data["products"].items():
            if set(product) != {"train", "validation"}:
                raise ValueError(
                    f"Product {product_id} must contain only train/validation (no test)."
                )
            parsed_dates: dict[str, pd.Series] = {}
            for split_name in ("train", "validation"):
                split = product[split_name]
                if set(split) != {"dates", "y"}:
                    raise ValueError(f"Invalid split keys: {product_id}/{split_name}")
                if len(split["dates"]) != len(split["y"]):
                    raise ValueError(f"Date/value length mismatch: {product_id}/{split_name}")
                parsed_dates[split_name] = _validate_fixture_dates(
                    split["dates"], f"{product_id}/{split_name}/dates"
                )
                _validate_fixture_values(
                    split["y"], f"{product_id}/{split_name}/y"
                )
            train_dates = parsed_dates["train"]
            validation_dates = parsed_dates["validation"]
            if train_dates.max() >= validation_dates.min():
                raise ValueError(f"Train/validation overlap detected: {product_id}")
            combined_dates = pd.concat([train_dates, validation_dates], ignore_index=True)
            if combined_dates.duplicated().any():
                raise ValueError(f"Duplicate dates across splits: {product_id}")
            if not combined_dates.is_monotonic_increasing:
                raise ValueError(f"Combined dates are not monotonic: {product_id}")
            if frequency == "daily":
                diffs = combined_dates.diff().dropna()
                if not (diffs == pd.Timedelta(days=1)).all():
                    raise ValueError(
                        f"Daily dates must follow a consecutive one-day interval: {product_id}"
                    )
            else:
                if any(timestamp.weekday() != 0 for timestamp in combined_dates):
                    raise ValueError(
                        f"Weekly dates must be ISO Monday boundaries: {product_id}"
                    )
                diffs = combined_dates.diff().dropna()
                if not (diffs == pd.Timedelta(days=7)).all():
                    raise ValueError(
                        f"Weekly dates must follow a seven-day interval: {product_id}"
                    )
    return payload


def fixture_frames(product: dict[str, Any]):
    train = pd.DataFrame(product["train"]).rename(columns={"dates": "ds"})
    validation = pd.DataFrame(product["validation"]).rename(
        columns={"dates": "ds"}
    )
    for frame in (train, validation):
        frame["ds"] = pd.to_datetime(frame["ds"])
        frame["y"] = frame["y"].astype(float)
    return train, validation


def assert_safe_output_dir(output_dir: Path) -> Path:
    resolved = output_dir.resolve()
    historical = HISTORICAL_PHASE36_DIR.resolve()
    if resolved == historical or resolved.is_relative_to(historical):
        raise ValueError(
            "Phase 0 harness output must not be written inside backtesting_results/phase36."
        )
    if resolved.exists() and not resolved.is_dir():
        raise ValueError(f"Output path is not a directory: {resolved}")
    return resolved


def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    file_descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    temporary_path = Path(temporary_name)
    try:
        with os.fdopen(file_descriptor, "w", encoding="utf-8", newline="\n") as handle:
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


def run_phase36_offline_comparator(fixture: dict[str, Any]) -> dict[str, Any]:
    results: dict[str, Any] = {}
    for frequency in ("daily", "weekly"):
        config = phase36_validation.CONFIGS[frequency]
        horizon = config["horizon"]
        min_train_size = config["min_train_size"]
        models = config["models"]
        frequency_results: dict[str, Any] = {
            "candidate_models": list(models.keys()),
            "horizon": horizon,
            "min_train_size": min_train_size,
            "products": {},
        }
        for product_id, product in fixture[frequency]["products"].items():
            train, validation = fixture_frames(product)
            predictions, fold_metrics = run_holdout_rolling_origin_backtest(
                history_df=train[["ds", "y"]],
                evaluation_df=validation[["ds", "y"]],
                models=models,
                horizon=horizon,
                min_train_size=min_train_size,
                step_size=horizon,
            )
            if not predictions.empty:
                predictions["product_id"] = product_id
                predictions["frequency"] = frequency
            if not fold_metrics.empty:
                fold_metrics["product_id"] = product_id
                fold_metrics["frequency"] = frequency
            expected_folds = len(validation) // horizon
            expected_observations = expected_folds * horizon
            eligible_models: list[str] = []
            for model_name in models:
                model_folds = fold_metrics[fold_metrics["model"] == model_name]
                model_predictions = (
                    predictions[predictions["model"] == model_name]
                    if not predictions.empty
                    else pd.DataFrame()
                )
                successful_folds = (
                    int(model_folds["status"].eq("success").sum())
                    if not model_folds.empty
                    else 0
                )
                complete_coverage = (
                    successful_folds == expected_folds
                    and len(model_predictions) == expected_observations
                    and model_predictions["ds"].nunique() == expected_observations
                )
                if complete_coverage:
                    eligible_models.append(model_name)
            eligible_predictions = (
                predictions[predictions["model"].isin(eligible_models)].copy()
                if not predictions.empty
                else pd.DataFrame()
            )
            selection_row: dict[str, Any]
            if eligible_predictions.empty:
                selection_row = {
                    "selected_model": None,
                    "selection_reason": "no_complete_model",
                    "fallback_applied": False,
                    "validation_mae": None,
                    "validation_rmse": None,
                    "validation_wape": None,
                    "n_predictions": 0,
                }
            else:
                selection, _ = select_validation_models(
                    eligible_predictions,
                    naive_model="naive",
                )
                selection_row = json_safe(
                    selection.drop(columns=["product_id", "frequency"]).iloc[0].to_dict()
                )
            frequency_results["products"][product_id] = {
                "expected_folds": expected_folds,
                "expected_observations": expected_observations,
                "eligible_models": eligible_models,
                "selection": selection_row,
                "fold_status_counts": {
                    f"{model}:{status}": int(count)
                    for (model, status), count in fold_metrics.groupby(
                        ["model", "status"]
                    ).size().items()
                },
            }
        results[frequency] = frequency_results
    return results


def run_production_adaptive_comparator(fixture: dict[str, Any]) -> dict[str, Any]:
    results: dict[str, Any] = {}
    for frequency in ("daily", "weekly"):
        code = "D" if frequency == "daily" else "W"
        frequency_results: dict[str, Any] = {}
        for product_id, product in fixture[frequency]["products"].items():
            train, validation = fixture_frames(product)
            combined = (
                pd.concat([train[["ds", "y"]], validation[["ds", "y"]]], ignore_index=True)
                .sort_values("ds")
                .reset_index(drop=True)
            )
            values = combined["y"].to_numpy(dtype=float)
            resolution = run_adaptive_evaluation(values, code)
            frequency_results[product_id] = {
                "data_points": int(len(values)),
                "candidate_models": get_candidate_models(code, len(values)),
                "selected_model": resolution.selected_model,
                "selection_reason": resolution.selection_reason,
                "evaluation_status": resolution.evaluation_status,
                "validation_mae": resolution.validation_mae,
                "validation_rmse": resolution.validation_rmse,
                "validation_wape": resolution.validation_wape,
                "n_predictions": resolution.n_predictions,
                "folds": resolution.folds,
                "candidate_results": [
                    {
                        "model_name": item.model_name,
                        "mae": item.mae,
                        "rmse": item.rmse,
                        "wape": item.wape,
                        "n_predictions": item.n_predictions,
                        "folds": item.folds,
                    }
                    for item in resolution.candidate_results
                ],
            }
        results[frequency] = frequency_results
    return results


def build_production_parity_fixtures() -> dict[str, Any]:
    daily_static = get_daily_model("06edb72f1e0c64b14c5b79353f7abea3")
    return {
        "candidate_registry": {
            f"{frequency}:{n_points}": get_candidate_models(frequency, n_points)
            for frequency in ("D", "W")
            for n_points in (34, 35, 49, 50)
        },
        "horizons": HORIZONS,
        "evaluation_versions": {
            "adaptive": ADAPTIVE_EVALUATION_VERSION,
            "static_registry": STATIC_REGISTRY_EVALUATION_VERSION,
        },
        "weekly_static_registry_enabled": WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE,
        "daily_static_registry_sample": (
            {
                "product_id": daily_static.product_id,
                "frequency": daily_static.frequency,
                "model_name": daily_static.model_name,
                "selection_reason": daily_static.selection_reason,
                "validation_mae": daily_static.validation_mae,
                "validation_rmse": daily_static.validation_rmse,
                "validation_wape": daily_static.validation_wape,
                "n_predictions": daily_static.n_predictions,
            }
            if daily_static is not None
            else None
        ),
    }


def build_provenance(
    *,
    fixture_path: Path,
    output_dir: Path,
    fixture: dict[str, Any],
    test_results: dict[str, Any] | None,
) -> dict[str, Any]:
    phase36_config = {
        frequency: {
            "candidate_models": list(
                phase36_validation.CONFIGS[frequency]["models"].keys()
            ),
            "horizon": phase36_validation.CONFIGS[frequency]["horizon"],
            "min_train_size": phase36_validation.CONFIGS[frequency]["min_train_size"],
        }
        for frequency in ("daily", "weekly")
    }
    production_config = {}
    for frequency in ("daily", "weekly"):
        code = "D" if frequency == "daily" else "W"
        for product_id, product in fixture[frequency]["products"].items():
            points = len(product["train"]["y"]) + len(product["validation"]["y"])
            production_config[f"{frequency}:{product_id}:n={points}"] = {
                "candidate_models": get_candidate_models(code, points),
                "horizon": HORIZONS[code],
                "min_history_points_required": (
                    (21 if code == "D" else 8) + 2 * HORIZONS[code]
                ),
            }
    provenance_path = output_dir / "provenance.json"
    source_hashes = collect_source_hashes()
    missing_source_files = [
        path for path, details in source_hashes.items()
        if details.get("status") != "present"
    ]
    return {
        "phase": "mf04-4-phase0",
        "baseline_version": "mf04_4_phase0_baseline_v1",
        "git": git_metadata(),
        "python": {
            "version": sys.version,
            "executable": sys.executable,
            "platform": platform.platform(),
        },
        "packages": package_versions(),
        "source_hashes": source_hashes,
        "missing_source_files": missing_source_files,
        "source_hash_note": (
            "SHA-256 values track the actual repository source contents used by this "
            "baseline, including untracked Phase 0 files. They supplement and do not "
            "replace the recorded Git commit SHA."
        ),
        "inputs": {
            "dataset_used": False,
            "dataset_sha256": None,
            "fixture_path": str(fixture_path),
            "fixture_sha256": sha256_file(fixture_path),
            "fixture_version": fixture["fixture_version"],
            "random_seed": None,
            "determinism_note": (
                "Deterministic synthetic train/validation fixture; no RNG and no final "
                "test split or Olist dataset are read."
            ),
        },
        "command": [sys.executable, *sys.argv],
        "candidate_configuration": {
            "legacy_phase36": phase36_config,
            "legacy_production": production_config,
        },
        "frequency_horizon": {
            "daily": {"horizon": HORIZONS["D"], "production_min_points": 35},
            "weekly": {"horizon": HORIZONS["W"], "production_min_points": 16},
        },
        "output_artifact_paths": [str(provenance_path)],
        "test_results": test_results,
        "final_test_access": False,
        "database_access": False,
        "historical_phase36_artifacts_modified": False,
    }


def run_harness(
    *,
    fixture_path: Path,
    output_dir: Path,
    test_results: dict[str, Any] | None = None,
    force: bool = False,
) -> dict[str, Any]:
    safe_output = assert_safe_output_dir(output_dir)
    output_path = safe_output / "provenance.json"
    if output_path.exists() and not force:
        raise BaselineExistsError(
            f"Baseline already exists at {output_path}; use --force to regenerate explicitly."
        )

    fixture = load_validation_fixture(fixture_path)
    provenance = build_provenance(
        fixture_path=fixture_path,
        output_dir=safe_output,
        fixture=fixture,
        test_results=test_results,
    )
    results = {
        "provenance": provenance,
        "comparators": {
            "legacy_phase36_offline_protocol": run_phase36_offline_comparator(fixture),
            "legacy_production_adaptive_behavior": run_production_adaptive_comparator(
                fixture
            ),
            "production_parity_fixtures": build_production_parity_fixtures(),
        },
    }
    serialized = json.dumps(json_safe(results), indent=2, ensure_ascii=False)
    write_text_atomic(output_path, serialized)
    return results


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run MF-04.4 Phase 0 validation-only comparator harness."
    )
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument(
        "--test-results-json",
        type=Path,
        default=None,
        help="Optional JSON file containing actual test commands/results.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Explicitly replace an existing baseline provenance.json atomically.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    test_results = (
        json.loads(args.test_results_json.read_text(encoding="utf-8"))
        if args.test_results_json
        else None
    )
    try:
        run_harness(
            fixture_path=args.fixture.resolve(),
            output_dir=args.output_dir,
            test_results=test_results,
            force=args.force,
        )
    except BaselineExistsError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    print(f"MF-04.4 Phase 0 harness wrote: {(args.output_dir / 'provenance.json').resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
