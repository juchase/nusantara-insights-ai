"""MF-04.4 Phase 5 final independent evaluation runner.

Stages are separated on purpose:
1. ``freeze`` writes a verifiable policy/config/source freeze manifest without
   opening the final dataset contents.
2. ``evaluate`` verifies the freeze, then reads the canonical raw dataset once,
   evaluates frozen ``legacy_production`` and ``robust_v2`` on the Phase 36
   final chronological test split, and writes immutable versioned artifacts.
3. ``audit`` verifies artifact hashes, freeze integrity, source stability,
   historical artifact integrity, production default, and shadow default.

The production selector, formulas, thresholds, API, DB, and historical
artifacts are never modified by this script.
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
import uuid
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = AI_SERVICE_ROOT.parent
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

import importlib.metadata

import numpy as np
import pandas as pd

from app.services.backtesting.evaluation.metrics import evaluate_forecast
from app.services.backtesting.holdout_backtest_engine import (
    run_holdout_rolling_origin_backtest,
)
from app.services.backtesting.preprocessing import (
    prepare_daily_data,
    prepare_weekly_data,
)
from app.services.backtesting.temporal_split import split_chronologically
from app.services.forecasting_v2 import model_registry
from app.services.forecasting_v2.adaptive_selection import (
    selection_core as core,
)
from app.services.forecasting_v2.adaptive_selection import shadow_evaluation
from app.services.forecasting_v2.adaptive_selection.evaluator import (
    run_adaptive_evaluation,
)
from app.services.forecasting_v2.adaptive_selection import validation as adaptive_validation
from app.services.forecasting_v2.forecast_engine import HORIZONS
from app.services.forecasting_v2.model_runner import run_forecast_model
from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    ROBUST_V2_EVALUATION_VERSION,
    STATIC_REGISTRY_EVALUATION_VERSION,
)

DEFAULT_DATASET = AI_SERVICE_ROOT / "data" / "olist_dataset_final.csv"
DEFAULT_OUTPUT_DIR = (
    AI_SERVICE_ROOT / "backtesting_results" / "mf04_4_phase5_final_v1"
)
ARTIFACT_VERSION = "mf04_4_phase5_final_v1"
FREEZE_MANIFEST_NAME = "freeze_manifest.json"
RESULTS_NAME = "final_evaluation_results.json"
REPORT_NAME = "final_comparison_report.md"
PROVENANCE_NAME = "provenance.json"
INTEGRITY_NAME = "integrity_report.json"
EXPECTED_ARTIFACT_NAMES = (
    FREEZE_MANIFEST_NAME,
    RESULTS_NAME,
    REPORT_NAME,
    PROVENANCE_NAME,
    INTEGRITY_NAME,
)

PHASE36_DIR = AI_SERVICE_ROOT / "backtesting_results" / "phase36"
PHASE0_DIR = AI_SERVICE_ROOT / "backtesting_results" / "mf04_4_phase0_baseline_v1"
PHASE3_DIR = AI_SERVICE_ROOT / "backtesting_results" / "mf04_4_phase3_validation_v1"
PROTECTED_DIRS = (PHASE36_DIR, PHASE0_DIR, PHASE3_DIR)

PHASE5_SOURCE_PATHS = (
    "ai-service/app/services/forecasting_v2/adaptive_selection/selection_core.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/validation.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/evaluator.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/selection_service.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/shadow_evaluation.py",
    "ai-service/app/services/forecasting_v2/selection_policy.py",
    "ai-service/app/services/forecasting_v2/model_registry.py",
    "ai-service/app/services/forecasting_v2/model_runner.py",
    "ai-service/app/services/forecasting_v2/forecast_engine.py",
    "ai-service/app/services/forecasting_v2/prediction_repository.py",
    "ai-service/app/services/forecasting_v2/model_selection/daily_validation_selection.csv",
    "ai-service/app/services/forecasting_v2/model_selection/weekly_validation_selection.csv",
    "ai-service/app/services/backtesting/validation_selection.py",
    "ai-service/app/services/backtesting/preprocessing.py",
    "ai-service/app/services/backtesting/temporal_split.py",
    "ai-service/app/services/backtesting/holdout_backtest_engine.py",
    "ai-service/app/services/backtesting/data_loader.py",
    "ai-service/app/services/backtesting/evaluation/metrics.py",
    "ai-service/app/services/backtesting/evaluation/intermittency.py",
    "ai-service/app/services/backtesting/models/baseline.py",
    "ai-service/app/services/backtesting/models/exponential_smoothing.py",
    "ai-service/app/services/backtesting/models/intermittent.py",
    "ai-service/app/services/backtesting/models/statistical.py",
    "ai-service/scripts/run_phase36_validation.py",
    "ai-service/scripts/run_phase36_test.py",
    "ai-service/scripts/mf04_4_phase5_final_evaluation.py",
)

PRODUCTION_PACKAGE_NAMES = (
    "numpy",
    "pandas",
    "statsmodels",
    "prophet",
    "scipy",
    "scikit-learn",
    "pytest",
)

FREQUENCY_CONFIG = {
    "daily": {"code": "D", "horizon": 7, "min_train_size": 28},
    "weekly": {"code": "W", "horizon": 4, "min_train_size": 12},
}

POST_AUDIT_EXPECTED_SPLIT = {
    "daily": {
        "total_dates": 590,
        "train_dates": 354,
        "validation_dates": 118,
        "test_dates": 118,
        "train_rows": 7321,
        "validation_rows": 4570,
        "test_rows": 3497,
        "train_start": "2017-01-15",
        "train_end": "2018-01-03",
        "validation_start": "2018-01-04",
        "validation_end": "2018-05-01",
        "test_start": "2018-05-02",
        "test_end": "2018-08-27",
    },
    "weekly": {
        "total_dates": 84,
        "train_dates": 50,
        "validation_dates": 17,
        "test_dates": 17,
        "train_rows": 1013,
        "validation_rows": 654,
        "test_rows": 496,
        "train_start": "2017-01-16",
        "train_end": "2017-12-25",
        "validation_start": "2018-01-01",
        "validation_end": "2018-04-23",
        "test_start": "2018-04-30",
        "test_end": "2018-08-20",
    },
}

BOOTSTRAP_SEED = 20261219
BOOTSTRAP_SAMPLES = 1000

DECISION_CATEGORY = "INSUFFICIENT_EVIDENCE"


class ArtifactExistsError(FileExistsError):
    """Raised when a Phase 5 artifact already exists."""


class FreezeVerificationError(RuntimeError):
    """Raised when freeze manifest integrity or source hashes do not match."""


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def json_safe(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {str(key): json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(item) for item in value]
    if isinstance(value, np.ndarray):
        return [json_safe(item) for item in value.tolist()]
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        numeric = float(value)
        return None if not math.isfinite(numeric) else numeric
    if isinstance(value, (np.bool_,)):
        return bool(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (pd.Timestamp, datetime, date)):
        return value.isoformat()
    if value is pd.NA or value is pd.NaT:
        return None
    if isinstance(value, (str, int, bool)) or value is None:
        return value
    return str(value)


def _write_text_atomic(path: Path, text: str) -> None:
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


def _write_json_atomic(path: Path, payload: Mapping[str, Any]) -> None:
    serialized = json.dumps(
        json_safe(payload),
        indent=2,
        sort_keys=False,
        ensure_ascii=False,
        allow_nan=False,
    )
    _write_text_atomic(path, serialized + "\n")


def _assert_safe_output_dir(output_dir: Path) -> Path:
    resolved = output_dir.resolve()
    for protected in PROTECTED_DIRS:
        protected_resolved = protected.resolve()
        if resolved == protected_resolved or resolved.is_relative_to(protected_resolved):
            raise ValueError(
                f"Phase 5 output must not be written inside protected directory: {protected_resolved}"
            )
    if resolved.exists() and not resolved.is_dir():
        raise ValueError(f"Output path is not a directory: {resolved}")
    return resolved


def _assert_no_existing_artifacts(output_dir: Path, names: Sequence[str] = EXPECTED_ARTIFACT_NAMES) -> None:
    existing = [name for name in names if (output_dir / name).exists()]
    if existing:
        raise ArtifactExistsError(
            f"Phase 5 artifact already exists under {output_dir}: {existing}; refusing overwrite."
        )
    if output_dir.exists() and any(output_dir.iterdir()):
        raise ArtifactExistsError(
            f"Phase 5 output directory is not empty: {output_dir}; refusing to write into it."
        )


def _git_metadata() -> dict[str, Any]:
    metadata: dict[str, Any] = {
        "commit_sha": None,
        "branch": None,
        "dirty": None,
        "tracked_modified": [],
        "staged": [],
        "untracked": [],
    }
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
        tracked = subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "diff", "--name-only"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        staged = subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "diff", "--cached", "--name-only"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        untracked = subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "ls-files", "--others", "--exclude-standard"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        metadata["tracked_modified"] = sorted(
            line.strip() for line in tracked.splitlines() if line.strip()
        )
        metadata["staged"] = sorted(
            line.strip() for line in staged.splitlines() if line.strip()
        )
        metadata["untracked"] = sorted(
            line.strip() for line in untracked.splitlines() if line.strip()
        )
        metadata["dirty"] = bool(
            metadata["tracked_modified"] or metadata["staged"] or metadata["untracked"]
        )
    except Exception:
        pass
    return metadata


def _package_versions() -> dict[str, str | None]:
    versions: dict[str, str | None] = {}
    for package in PRODUCTION_PACKAGE_NAMES:
        try:
            versions[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            versions[package] = None
    return versions


def collect_source_hashes(
    source_paths: Sequence[str] = PHASE5_SOURCE_PATHS,
) -> dict[str, dict[str, str | None]]:
    hashes: dict[str, dict[str, str | None]] = {}
    for relative_path in source_paths:
        path = REPO_ROOT / relative_path
        if not path.is_file():
            hashes[relative_path] = {"sha256": None, "status": "missing"}
        else:
            hashes[relative_path] = {
                "sha256": sha256_file(path),
                "status": "present",
            }
    return hashes


def _collect_tree_hashes(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    result: dict[str, str] = {}
    for path in sorted(root.rglob("*")):
        if path.is_file() and "__pycache__" not in path.parts:
            relative = path.relative_to(REPO_ROOT).as_posix()
            result[relative] = sha256_file(path)
    return result


def _protected_artifact_snapshot() -> dict[str, dict[str, str]]:
    return {
        "phase36": _collect_tree_hashes(PHASE36_DIR),
        "phase0_baseline": _collect_tree_hashes(PHASE0_DIR),
        "phase3_validation": _collect_tree_hashes(PHASE3_DIR),
    }


def _serialize_policy_config(config: core.RobustV2PolicyConfig) -> dict[str, Any]:
    return {
        "frequency": config.frequency,
        "sba_min_history_observations": config.sba_min_history_observations,
        "sba_min_positive_demand_events": config.sba_min_positive_demand_events,
        "sba_allowed_demand_patterns": (
            list(config.sba_allowed_demand_patterns)
            if config.sba_allowed_demand_patterns is not None
            else None
        ),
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


def _frozen_robust_v2_configs() -> dict[str, core.RobustV2PolicyConfig]:
    return {
        "D": core.RobustV2PolicyConfig(frequency="D"),
        "W": core.RobustV2PolicyConfig(frequency="W"),
    }


def _dataset_identity_metadata(dataset_path: Path) -> dict[str, Any]:
    resolved = dataset_path.resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"Final dataset not found: {resolved}")
    stat = resolved.stat()
    try:
        display_path = resolved.relative_to(REPO_ROOT).as_posix()
    except ValueError:
        display_path = str(resolved)
    return {
        "path": display_path,
        "absolute_path_at_freeze": str(resolved),
        "size_bytes": int(stat.st_size),
        "content_read_before_freeze": False,
        "content_hash_recorded_at": "after freeze verification in evaluation/provenance",
    }


def _decision_rule_description() -> list[str]:
    return [
        "INSUFFICIENT_EVIDENCE is forced when robust_v2 has no approved thresholds/evidence for either frequency, as required by the frozen policy.",
        "ROBUST_V2_NOT_SUPPORTED may be considered only for a calibrated frozen policy with adequate coverage and clear disadvantage vs legacy_production.",
        "ROBUST_V2_SUPPORTED_FOR_ROLLOUT_REVIEW may be considered only for a calibrated frozen policy with adequate coverage, acceptable bias/stability, and clear advantage vs legacy_production.",
        "No decision in Phase 5 authorizes automatic rollout; production default remains legacy_production.",
    ]


def build_freeze_manifest(
    *,
    dataset_path: Path = DEFAULT_DATASET,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    source_paths: Sequence[str] = PHASE5_SOURCE_PATHS,
    expected_split_metadata: Mapping[str, Any] | None = None,
    protected_snapshot: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    dataset_identity = _dataset_identity_metadata(dataset_path)
    configs = _frozen_robust_v2_configs()
    source_hashes = collect_source_hashes(source_paths)
    missing_sources = sorted(
        path for path, details in source_hashes.items() if details["status"] != "present"
    )
    if missing_sources:
        raise FileNotFoundError(f"Required source files missing: {missing_sources}")
    snapshot = (
        _protected_artifact_snapshot()
        if protected_snapshot is None
        else dict(protected_snapshot)
    )
    expected = (
        POST_AUDIT_EXPECTED_SPLIT
        if expected_split_metadata is None
        else expected_split_metadata
    )
    return {
        "phase": "mf04-4-phase5",
        "artifact_version": ARTIFACT_VERSION,
        "created_at": _utc_now(),
        "output_directory": str(output_dir.resolve()),
        "git": _git_metadata(),
        "policy_freeze": {
            "production_default": core.PRODUCTION_DEFAULT_POLICY_MODE,
            "production_default_unchanged": core.PRODUCTION_DEFAULT_POLICY_MODE
            == "legacy_production",
            "production_policy_mode": core.POLICY_MODE_LEGACY_PRODUCTION,
            "candidate_policies": ["legacy_production", "robust_v2"],
            "legacy_phase36_role": "offline_phase36_compatibility_only_not_evaluated_as_production_policy",
            "robust_v2_role": "evaluation_only_shadow_opt_in_no_rollout",
            "policy_versions": {
                "legacy_production_adaptive": ADAPTIVE_EVALUATION_VERSION,
                "legacy_production_static": STATIC_REGISTRY_EVALUATION_VERSION,
                "robust_v2": ROBUST_V2_EVALUATION_VERSION,
                "legacy_phase36": core.LEGACY_PHASE36_EVALUATION_VERSION,
            },
            "auto_rollout_authorized": False,
            "decision_rule": _decision_rule_description(),
        },
        "configuration": {
            "legacy_production": {
                "candidate_registry": "existing production_candidates(D/W, n_points); no Prophet; daily extensions n>=35; arima n>=50",
                "daily_static_registry_enabled": True,
                "daily_static_registry_path": "ai-service/app/services/forecasting_v2/model_selection/daily_validation_selection.csv",
                "weekly_static_registry_enabled": False,
                "ranking": "WAPE if defined -> MAE -> RMSE -> model name (existing legacy_production behavior)",
                "validation_window": "last two complete horizons of pre-test history when adaptive evaluation runs (existing production behavior)",
                "fallback": "existing naive candidate / insufficient_data / failed fallback; unchanged",
            },
            "robust_v2": {
                "configs": {
                    code: _serialize_policy_config(config)
                    for code, config in sorted(configs.items())
                },
                "thresholds_approved": False,
                "threshold_evidence_approved": False,
                "note": "No validation-only approved thresholds exist; all threshold/evidence fields remain None and selection must report insufficient_evidence.",
                "candidate_registry": "same production candidate registry at pretest history length",
                "selection_implementation": "canonical selection_core.select_robust_v2_candidate via existing shadow_evaluation.evaluate_shadow_candidates",
                "validation_window": "last two complete horizons of pre-test history (existing production shadow window)",
                "fallback": "deterministic naive fallback with explicit reasons when thresholds/evidence are insufficient",
            },
        },
        "protocol": {
            "frequency_config": FREQUENCY_CONFIG,
            "split": {
                "method": "shared unique chronological dates",
                "train_ratio": 0.60,
                "validation_ratio": 0.20,
                "test_ratio": 0.20,
                "preprocessing": "prepare_daily_data then prepare_weekly_data(include_partial_weeks=False)",
            },
            "selection_input": "train + validation only; final test is never read during model selection, eligibility, threshold choice, or fallback design",
            "product_universe": "all product IDs present in prepared data for the frequency; common eligibility requirements recorded with explicit skip reasons",
            "common_product_requirements": {
                "train_observations_min": {"daily": 28, "weekly": 12},
                "validation_observations_min": {"daily": 7, "weekly": 4},
                "history_train_plus_validation_min": {
                    "daily": core.MIN_TRAIN_POINTS["D"]
                    + core.MIN_VALIDATION_FOLDS * HORIZONS["D"],
                    "weekly": core.MIN_TRAIN_POINTS["W"]
                    + core.MIN_VALIDATION_FOLDS * HORIZONS["W"],
                },
                "test_observations_min": {"daily": 7, "weekly": 4},
            },
            "final_test_evaluation": {
                "initial_history": "train + validation",
                "evaluation_period": "chronological test split",
                "method": "expanding_window_rolling_origin",
                "step_size": "horizon",
                "min_train_size_for_rolling_origin": "Phase 36 min_train_size (daily 28, weekly 12)",
                "models_executed": "frozen selected model and naive baseline, unique",
                "coverage_rule": "complete expected folds and observations required for metrics; missing/failed is recorded as null, never zero",
                "selection_changed_using_test": False,
            },
            "metrics": [
                "MAE",
                "RMSE",
                "WAPE",
                "bias = mean(predicted - actual)",
                "absolute_mean_bias = abs(bias)",
                "relative_bias_to_demand_scale = bias / mean(actual)",
                "fold-level metrics and fold stability vs naive",
                "horizon-step bias and counts",
                "coverage, eligibility, fallback, selection reasons",
            ],
            "uncertainty": {
                "method": "deterministic product-level bootstrap (exploratory, not a significance claim)",
                "seed": BOOTSTRAP_SEED,
                "samples": BOOTSTRAP_SAMPLES,
            },
        },
        "data_source": {
            "identity": dataset_identity,
            "role": "canonical read-only Olist-derived dataset from which the Phase 36 deterministic chronological final test split is recomputed",
            "expected_split_metadata": expected,
            "post_audit_expected_authority": "docs/mf04-3-forecast-performance-analysis.md and docs/mf04-4-forecast-selection-design.md",
            "raw_dataset_copy_in_artifact": False,
            "hash_policy": "dataset SHA-256 is computed after freeze verification and recorded in results/provenance/integrity",
        },
        "validation_evidence_reference": {
            "phase0_baseline": "ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json",
            "phase3_validation": "ai-service/backtesting_results/mf04_4_phase3_validation_v1/validation_results.json",
            "phase4_shadow_runbook": "docs/mf04-4-phase4-shadow-rollback.md",
            "approved_robust_v2_thresholds": None,
            "approved_threshold_evidence": None,
            "reason_no_thresholds": "No validation-only threshold evidence package was approved in Phases 0-4; inventing thresholds is prohibited.",
        },
        "historical_artifacts_snapshot": snapshot,
        "source_hashes": source_hashes,
        "dependency_versions": {
            "python": sys.version,
            "python_executable": sys.executable,
            "packages": _package_versions(),
        },
        "independence_limitations": [
            "The Phase 36 final test window and historical test artifacts already existed and were analyzed in MF-04.3; absolute independence from prior knowledge cannot be claimed.",
            "Phase 5 does not tune thresholds, models, eligibility, fallback, or formulas on the final test set; frozen robust_v2 config has no approved thresholds/evidence.",
            "The final dataset is read-only and is not copied into artifacts; only aggregate/per-product metrics and provenance hashes are recorded.",
        ],
        "artifact_names": list(EXPECTED_ARTIFACT_NAMES),
    }


def freeze_artifacts(
    *,
    dataset_path: Path = DEFAULT_DATASET,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    source_paths: Sequence[str] = PHASE5_SOURCE_PATHS,
    expected_split_metadata: Mapping[str, Any] | None = None,
    protected_snapshot: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    safe_output = _assert_safe_output_dir(output_dir)
    _assert_no_existing_artifacts(safe_output)
    manifest = build_freeze_manifest(
        dataset_path=dataset_path,
        output_dir=safe_output,
        source_paths=source_paths,
        expected_split_metadata=expected_split_metadata,
        protected_snapshot=protected_snapshot,
    )
    manifest_path = safe_output / FREEZE_MANIFEST_NAME
    _write_json_atomic(manifest_path, manifest)
    return manifest


def load_freeze_manifest(output_dir: Path = DEFAULT_OUTPUT_DIR) -> dict[str, Any]:
    path = output_dir / FREEZE_MANIFEST_NAME
    if not path.is_file():
        raise FreezeVerificationError(f"Freeze manifest not found: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def freeze_manifest_hash(output_dir: Path = DEFAULT_OUTPUT_DIR) -> str:
    path = output_dir / FREEZE_MANIFEST_NAME
    if not path.is_file():
        raise FreezeVerificationError(f"Freeze manifest not found: {path}")
    return sha256_file(path)


def verify_freeze(
    *,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    dataset_path: Path = DEFAULT_DATASET,
    source_paths: Sequence[str] = PHASE5_SOURCE_PATHS,
    expected_split_metadata: Mapping[str, Any] | None = None,
    protected_snapshot: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    manifest = load_freeze_manifest(output_dir)
    if manifest.get("phase") != "mf04-4-phase5":
        raise FreezeVerificationError("Unexpected freeze phase.")
    if manifest.get("artifact_version") != ARTIFACT_VERSION:
        raise FreezeVerificationError("Unexpected freeze artifact version.")
    if core.PRODUCTION_DEFAULT_POLICY_MODE != "legacy_production":
        raise FreezeVerificationError("Production default is not legacy_production.")
    if manifest["policy_freeze"]["production_default"] != "legacy_production":
        raise FreezeVerificationError("Freeze manifest production default mismatch.")

    current_sources = collect_source_hashes(source_paths)
    frozen_sources = manifest.get("source_hashes", {})
    if set(current_sources) != set(frozen_sources):
        raise FreezeVerificationError("Frozen source file set changed.")
    for relative_path, details in current_sources.items():
        if details["status"] != "present":
            raise FreezeVerificationError(f"Source missing after freeze: {relative_path}")
        if frozen_sources[relative_path].get("sha256") != details["sha256"]:
            raise FreezeVerificationError(
                f"Source changed after freeze: {relative_path}"
            )

    dataset_identity = manifest["data_source"]["identity"]
    current_dataset = _dataset_identity_metadata(dataset_path)
    if int(current_dataset["size_bytes"]) != int(dataset_identity["size_bytes"]):
        raise FreezeVerificationError("Dataset size changed after freeze.")
    if current_dataset["path"] != dataset_identity["path"]:
        # Temporary synthetic datasets can have different absolute paths; only
        # enforce path equality for the canonical repo dataset.
        if dataset_path.resolve() == DEFAULT_DATASET.resolve():
            raise FreezeVerificationError("Dataset path mismatch after freeze.")

    configs = _frozen_robust_v2_configs()
    serialized_configs = {
        code: _serialize_policy_config(config)
        for code, config in sorted(configs.items())
    }
    frozen_configs = manifest["configuration"]["robust_v2"]["configs"]
    if serialized_configs != frozen_configs:
        raise FreezeVerificationError("Frozen robust_v2 config changed.")

    snapshot = (
        _protected_artifact_snapshot()
        if protected_snapshot is None
        else dict(protected_snapshot)
    )
    if snapshot != manifest.get("historical_artifacts_snapshot", {}):
        raise FreezeVerificationError("Protected historical artifacts changed after freeze.")

    expected_split = (
        manifest["data_source"].get("expected_split_metadata")
        if expected_split_metadata is None
        else expected_split_metadata
    )
    return {
        "manifest": manifest,
        "freeze_manifest_hash": freeze_manifest_hash(output_dir),
        "expected_split_metadata": expected_split,
    }


def _load_raw_dataset(dataset_path: Path, dataset_loader: Callable | None = None) -> pd.DataFrame:
    if dataset_loader is not None:
        return dataset_loader(dataset_path)
    from app.services.backtesting import data_loader

    original_path = data_loader.DATASET_PATH
    data_loader.DATASET_PATH = dataset_path.resolve()
    try:
        return data_loader.load_all_sales()
    finally:
        data_loader.DATASET_PATH = original_path


def _serialize_split_metadata(metadata: Mapping[str, Any]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in metadata.items():
        if isinstance(value, (pd.Timestamp, datetime, date)):
            result[key] = pd.Timestamp(value).strftime("%Y-%m-%d")
        else:
            result[key] = json_safe(value)
    return result


def _verify_expected_split(
    frequency: str,
    actual: Mapping[str, Any],
    expected: Mapping[str, Any] | None,
) -> None:
    if not expected or frequency not in expected:
        return
    expected_frequency = expected[frequency]
    if not isinstance(expected_frequency, Mapping):
        raise FreezeVerificationError("Expected split metadata malformed.")
    for key, expected_value in expected_frequency.items():
        actual_value = actual.get(key)
        if isinstance(expected_value, str) and isinstance(actual_value, str):
            if actual_value != expected_value:
                raise FreezeVerificationError(
                    f"Split metadata mismatch for {frequency}.{key}: "
                    f"expected={expected_value} actual={actual_value}"
                )
        elif actual_value != expected_value:
            raise FreezeVerificationError(
                f"Split metadata mismatch for {frequency}.{key}: "
                f"expected={expected_value} actual={actual_value}"
            )


def _model_runner_wrapper(
    model_name: str,
    train_values,
    horizon: int,
    code: str,
    forecast_runner: Callable,
):
    return forecast_runner(model_name, train_values, horizon, code)


def _serialize_assessment(
    assessment: core.RobustCandidateAssessment,
    evaluation: core.RobustCandidateEvaluation | None,
) -> dict[str, Any]:
    return {
        "model_name": assessment.model_name,
        "eligibility": {
            "eligible": assessment.eligibility.eligible,
            "status": assessment.eligibility.status,
            "reasons": list(assessment.eligibility.reasons),
        },
        "stability": {
            "status": assessment.stability.status,
            "folds_compared": assessment.stability.folds_compared,
            "improved_folds": assessment.stability.improved_folds,
            "tied_folds": assessment.stability.tied_folds,
            "worse_folds": assessment.stability.worse_folds,
            "improvement_fraction": assessment.stability.improvement_fraction,
            "mean_relative_improvement": assessment.stability.mean_relative_improvement,
            "reasons": list(assessment.stability.reasons),
        },
        "bias_risk": {
            "status": assessment.bias_risk.status,
            "persistent_positive_bias": assessment.bias_risk.persistent_positive_bias,
            "candidate_mean_bias": assessment.bias_risk.candidate_mean_bias,
            "naive_mean_bias": assessment.bias_risk.naive_mean_bias,
            "bias_excess_vs_naive": assessment.bias_risk.bias_excess_vs_naive,
            "candidate_bias_relative_to_scale": assessment.bias_risk.candidate_bias_relative_to_scale,
            "naive_bias_relative_to_scale": assessment.bias_risk.naive_bias_relative_to_scale,
            "relative_bias_excess_vs_naive": assessment.bias_risk.relative_bias_excess_vs_naive,
            "n_observations": assessment.bias_risk.n_observations,
            "n_folds": assessment.bias_risk.n_folds,
            "reasons": list(assessment.bias_risk.reasons),
        },
        "rejection_reasons": list(assessment.rejection_reasons),
        "pooled_metrics": (
            {
                "mae": evaluation.mae,
                "rmse": evaluation.rmse,
                "wape": evaluation.wape,
                "n_predictions": evaluation.n_predictions,
                "n_folds": evaluation.n_folds,
            }
            if evaluation is not None
            else None
        ),
        "bias_diagnostics": (
            {
                "mean_bias": evaluation.bias.mean_bias,
                "absolute_bias": evaluation.bias.absolute_bias,
                "demand_scale": evaluation.bias.demand_scale,
                "bias_relative_to_scale": evaluation.bias.bias_relative_to_scale,
                "n_observations": evaluation.bias.n_observations,
                "n_folds": evaluation.bias.n_folds,
                "bias_by_fold": [
                    {"fold_index": index, "bias": value}
                    for index, value in evaluation.bias.bias_by_fold
                ],
                "bias_by_horizon_step": [
                    {"horizon_step": step, "bias": value}
                    for step, value in evaluation.bias.bias_by_horizon_step
                ],
            }
            if evaluation is not None
            else None
        ),
    }


def _selection_status_from_robust(
    selection: core.RobustSelectionResult,
    evaluations: Sequence[core.RobustCandidateEvaluation],
    failures: Sequence[Mapping[str, Any]],
    status_reason: str | None,
) -> str:
    if status_reason and status_reason.startswith("insufficient_history"):
        return "insufficient_evidence"
    if not evaluations and failures:
        return "failed"
    if not selection.fallback_applied:
        return "selected"
    if any(
        status == "insufficient_evidence"
        for assessment in selection.assessments
        for status in (
            assessment.eligibility.status,
            assessment.stability.status,
            assessment.bias_risk.status,
        )
    ):
        return "insufficient_evidence"
    tokens = (
        "insufficient_evidence",
        "threshold_missing",
        "threshold_evidence_missing",
        "training_diagnostics_missing",
        "bias_diagnostics_missing",
        "fold_diagnostics_missing",
        "fold_diagnostics_invalid",
        "naive_candidate_missing",
        "no_candidate_evaluations",
        "insufficient_history",
    )
    fallback_reason = selection.fallback_reason or ""
    if any(token in fallback_reason for token in tokens):
        return "insufficient_evidence"
    return "completed_safeguard_fallback"


def select_legacy_production(
    product_id: str,
    code: str,
    history_df: pd.DataFrame,
) -> dict[str, Any]:
    if code == "D":
        try:
            static = model_registry.get_daily_model(product_id)
        except (FileNotFoundError, ValueError):
            static = None
        if static is not None:
            return {
                "policy_mode": core.POLICY_MODE_LEGACY_PRODUCTION,
                "policy_version": STATIC_REGISTRY_EVALUATION_VERSION,
                "selected_model": static.model_name,
                "selection_reason": static.selection_reason,
                "strategy": "static_registry",
                "fallback_required": False,
                "evaluation_status": "success",
                "validation_mae": static.validation_mae,
                "validation_rmse": static.validation_rmse,
                "validation_wape": static.validation_wape,
                "n_predictions": static.n_predictions,
                "folds": core.MIN_VALIDATION_FOLDS,
                "data_points": int(len(history_df)),
                "candidate_results": [],
            }
    values = history_df["y"].to_numpy(dtype=float)
    result = run_adaptive_evaluation(values, code)
    return {
        "policy_mode": core.POLICY_MODE_LEGACY_PRODUCTION,
        "policy_version": ADAPTIVE_EVALUATION_VERSION,
        "selected_model": result.selected_model,
        "selection_reason": result.selection_reason,
        "strategy": "adaptive_selection",
        "fallback_required": result.evaluation_status != "success",
        "evaluation_status": result.evaluation_status,
        "validation_mae": result.validation_mae,
        "validation_rmse": result.validation_rmse,
        "validation_wape": result.validation_wape,
        "n_predictions": result.n_predictions,
        "folds": result.folds,
        "data_points": result.data_points,
        "candidate_results": [
            {
                "model_name": item.model_name,
                "mae": item.mae,
                "rmse": item.rmse,
                "wape": item.wape,
                "n_predictions": item.n_predictions,
                "folds": item.folds,
            }
            for item in result.candidate_results
        ],
    }


def select_robust_v2(
    code: str,
    history_df: pd.DataFrame,
    config: core.RobustV2PolicyConfig,
    forecast_runner: Callable,
) -> dict[str, Any]:
    values = history_df["y"].to_numpy(dtype=float)
    evaluation = shadow_evaluation.evaluate_shadow_candidates(
        values,
        code,
        config,
        forecast_runner=forecast_runner,
    )
    selection = evaluation["selection"]
    evaluations = evaluation["evaluations"]
    failures = evaluation["candidate_failures"]
    diagnostics = evaluation["training_diagnostics"]
    evaluations_by_name = {item.model_name: item for item in evaluations}
    status = _selection_status_from_robust(
        selection,
        evaluations,
        failures,
        evaluation.get("status_reason"),
    )
    return {
        "policy_mode": selection.policy_mode,
        "policy_version": selection.policy_version,
        "selected_model": selection.selected_model,
        "selection_reason": selection.selection_reason,
        "fallback_applied": selection.fallback_applied,
        "fallback_reason": selection.fallback_reason,
        "evaluation_status": status,
        "strategy": "robust_v2_evaluation",
        "candidate_count": len(core.production_candidates(code, len(history_df))),
        "evaluated_candidate_count": len(evaluations),
        "candidate_failures": list(failures),
        "training_diagnostics": {
            "n_observations": diagnostics.n_observations,
            "positive_demand_events": diagnostics.positive_demand_events,
            "zero_demand_periods": diagnostics.zero_demand_periods,
            "adi": diagnostics.adi,
            "cv2": diagnostics.cv2,
            "demand_pattern": diagnostics.demand_pattern,
        },
        "assessments": [
            _serialize_assessment(
                assessment,
                evaluations_by_name.get(assessment.model_name),
            )
            for assessment in selection.assessments
        ],
        "insufficient_evidence": status == "insufficient_evidence",
        "policy_config": _serialize_policy_config(config),
    }


def _fold_records_from_metrics(fold_metrics: pd.DataFrame, model_name: str) -> list[dict[str, Any]]:
    if fold_metrics.empty:
        return []
    subset = fold_metrics[fold_metrics["model"] == model_name].sort_values("fold")
    records = []
    for row in subset.itertuples(index=False):
        records.append(
            {
                "fold": int(row.fold),
                "train_size": int(row.train_size),
                "status": str(row.status),
                "mae": None if pd.isna(row.mae) else float(row.mae),
                "rmse": None if pd.isna(row.rmse) else float(row.rmse),
                "wape": None if pd.isna(row.wape) else float(row.wape),
                "bias": None if pd.isna(row.bias) else float(row.bias),
                "error": None if pd.isna(row.error) else str(row.error)[:160],
            }
        )
    return records


def _horizon_step_diagnostics(predictions: pd.DataFrame) -> dict[str, Any]:
    if predictions.empty:
        return {"bias_by_step": [], "observations_by_step": []}
    ordered = predictions.sort_values(["fold", "ds"]).copy()
    ordered["horizon_step"] = ordered.groupby("fold").cumcount() + 1
    ordered["error"] = ordered["y_pred"] - ordered["y_true"]
    bias_by_step = []
    observations_by_step = []
    for step, group in ordered.groupby("horizon_step", sort=True):
        bias_by_step.append(
            {"horizon_step": int(step), "bias": float(group["error"].mean())}
        )
        observations_by_step.append(
            {"horizon_step": int(step), "n_observations": int(len(group))}
        )
    return {
        "bias_by_step": bias_by_step,
        "observations_by_step": observations_by_step,
    }


def evaluate_model_on_test(
    *,
    selected_model: str,
    history_df: pd.DataFrame,
    test_df: pd.DataFrame,
    frequency: str,
    horizon: int,
    min_train_size: int,
    forecast_runner: Callable,
) -> dict[str, Any]:
    code = FREQUENCY_CONFIG[frequency]["code"]
    model_names = list(dict.fromkeys([selected_model, "naive"]))
    models = {
        name: (
            lambda train_values, forecast_horizon, model_name=name: _model_runner_wrapper(
                model_name,
                train_values,
                forecast_horizon,
                code,
                forecast_runner,
            )
        )
        for name in model_names
    }
    predictions, fold_metrics = run_holdout_rolling_origin_backtest(
        history_df=history_df[["ds", "y"]],
        evaluation_df=test_df[["ds", "y"]],
        models=models,
        horizon=horizon,
        min_train_size=min_train_size,
        step_size=horizon,
    )
    expected_folds = len(test_df) // horizon
    expected_observations = expected_folds * horizon

    model_results: dict[str, dict[str, Any]] = {}
    internal_arrays: dict[str, dict[str, Any]] = {}
    for name in model_names:
        model_folds = (
            fold_metrics[fold_metrics["model"] == name]
            if not fold_metrics.empty
            else pd.DataFrame()
        )
        model_predictions = (
            predictions[predictions["model"] == name].copy()
            if not predictions.empty
            else pd.DataFrame()
        )
        successful_folds = (
            int(model_folds["status"].eq("success").sum())
            if not model_folds.empty
            else 0
        )
        failed_folds = (
            int(model_folds["status"].eq("failed").sum())
            if not model_folds.empty
            else 0
        )
        complete = (
            successful_folds == expected_folds
            and failed_folds == 0
            and len(model_predictions) == expected_observations
            and model_predictions["ds"].nunique() == expected_observations
        )
        fold_records = _fold_records_from_metrics(fold_metrics, name)
        if complete:
            metrics = evaluate_forecast(
                model_predictions["y_true"].to_numpy(dtype=float),
                model_predictions["y_pred"].to_numpy(dtype=float),
            )
            actual = model_predictions["y_true"].to_numpy(dtype=float)
            predicted = model_predictions["y_pred"].to_numpy(dtype=float)
            demand_scale = float(np.mean(actual)) if len(actual) else None
            bias = float(metrics["bias"])
            relative_bias = (
                float(bias / demand_scale) if demand_scale is not None and demand_scale > 0 else None
            )
            horizon_diagnostics = _horizon_step_diagnostics(model_predictions)
            model_results[name] = {
                "model": name,
                "is_selected_model": name == selected_model,
                "is_naive_baseline": name == "naive",
                "status": "success",
                "eligible_for_final_comparison": True,
                "expected_folds": expected_folds,
                "successful_folds": successful_folds,
                "failed_folds": failed_folds,
                "expected_observations": expected_observations,
                "prediction_observations": len(model_predictions),
                "metrics": {
                    "mae": float(metrics["mae"]),
                    "rmse": float(metrics["rmse"]),
                    "wape": None if metrics["wape"] is None else float(metrics["wape"]),
                    "bias": bias,
                    "absolute_mean_bias": abs(bias),
                    "demand_scale_mean_actual": demand_scale,
                    "relative_bias_to_demand_scale": relative_bias,
                    "n_observations": int(len(actual)),
                },
                "bias_diagnostics": horizon_diagnostics,
                "folds": fold_records,
            }
            internal_arrays[name] = {
                "actual": actual,
                "predicted": predicted,
                "horizon_diagnostics": horizon_diagnostics,
                "fold_metrics": [
                    {
                        "fold": record["fold"],
                        "mae": record["mae"],
                    }
                    for record in fold_records
                    if record["status"] == "success"
                ],
            }
        else:
            model_results[name] = {
                "model": name,
                "is_selected_model": name == selected_model,
                "is_naive_baseline": name == "naive",
                "status": "incomplete_or_failed",
                "eligible_for_final_comparison": False,
                "expected_folds": expected_folds,
                "successful_folds": successful_folds,
                "failed_folds": failed_folds,
                "expected_observations": expected_observations,
                "prediction_observations": len(model_predictions),
                "metrics": None,
                "missing_metric_reason": "complete_fold_coverage_required; missing metrics are not zero",
                "bias_diagnostics": None,
                "folds": fold_records,
            }
            internal_arrays[name] = None

    selected_result = model_results[selected_model]
    naive_result = model_results["naive"]
    if selected_model == "naive":
        stability = {
            "status": "identical_to_naive",
            "folds_compared": 0,
            "improved_folds": 0,
            "tied_folds": 0,
            "worse_folds": 0,
            "improvement_fraction": None,
            "mean_relative_improvement": None,
            "selected_fold_mae_variation": None,
            "naive_fold_mae_variation": None,
            "reasons": ["selected_model_is_naive_baseline"],
        }
    elif (
        selected_result["status"] == "success"
        and naive_result["status"] == "success"
    ):
        selected_internal = internal_arrays[selected_model]
        naive_internal = internal_arrays["naive"]
        selected_folds = {
            item["fold"]: item["mae"] for item in selected_internal["fold_metrics"]
        }
        naive_folds = {
            item["fold"]: item["mae"] for item in naive_internal["fold_metrics"]
        }
        common = sorted(set(selected_folds) & set(naive_folds))
        improved = tied = worse = 0
        relative_values = []
        for fold_index in common:
            candidate_mae = selected_folds[fold_index]
            naive_mae = naive_folds[fold_index]
            if candidate_mae < naive_mae:
                improved += 1
            elif candidate_mae == naive_mae:
                tied += 1
            else:
                worse += 1
            if naive_mae > 0:
                relative_values.append((naive_mae - candidate_mae) / naive_mae)
        selected_maes = [value for value in selected_folds.values() if value is not None]
        naive_maes = [value for value in naive_folds.values() if value is not None]
        stability = {
            "status": "descriptive_only" if common else "insufficient_evidence",
            "folds_compared": len(common),
            "improved_folds": improved,
            "tied_folds": tied,
            "worse_folds": worse,
            "improvement_fraction": improved / len(common) if common else None,
            "mean_relative_improvement": float(np.mean(relative_values)) if relative_values else None,
            "selected_fold_mae_variation": float(np.std(selected_maes)) if selected_maes else None,
            "naive_fold_mae_variation": float(np.std(naive_maes)) if naive_maes else None,
            "reasons": ["no_approved_fold_stability_threshold; descriptive counts only"],
        }
    else:
        stability = {
            "status": "insufficient_evidence",
            "folds_compared": 0,
            "improved_folds": 0,
            "tied_folds": 0,
            "worse_folds": 0,
            "improvement_fraction": None,
            "mean_relative_improvement": None,
            "selected_fold_mae_variation": None,
            "naive_fold_mae_variation": None,
            "reasons": ["selected_or_naive_forecast_incomplete"],
        }

    paired_comparison = {
        "paired_available": (
            selected_result["status"] == "success"
            and naive_result["status"] == "success"
        ),
        "selected_minus_naive_mae": None,
        "selected_minus_naive_rmse": None,
        "selected_minus_naive_wape": None,
        "selected_minus_naive_bias": None,
    }
    if paired_comparison["paired_available"]:
        paired_comparison["selected_minus_naive_mae"] = (
            selected_result["metrics"]["mae"] - naive_result["metrics"]["mae"]
        )
        paired_comparison["selected_minus_naive_rmse"] = (
            selected_result["metrics"]["rmse"] - naive_result["metrics"]["rmse"]
        )
        if (
            selected_result["metrics"]["wape"] is not None
            and naive_result["metrics"]["wape"] is not None
        ):
            paired_comparison["selected_minus_naive_wape"] = (
                selected_result["metrics"]["wape"] - naive_result["metrics"]["wape"]
            )
        paired_comparison["selected_minus_naive_bias"] = (
            selected_result["metrics"]["bias"] - naive_result["metrics"]["bias"]
        )

    return {
        "selected_model_result": selected_result,
        "naive_result": naive_result,
        "stability_vs_naive": stability,
        "paired_vs_naive": paired_comparison,
        "internal_arrays": internal_arrays,
    }


def _product_skip_reasons(
    *,
    frequency: str,
    train_df: pd.DataFrame | None,
    validation_df: pd.DataFrame | None,
    test_df: pd.DataFrame | None,
) -> list[str]:
    config = FREQUENCY_CONFIG[frequency]
    code = config["code"]
    horizon = config["horizon"]
    min_train_size = config["min_train_size"]
    production_required = core.MIN_TRAIN_POINTS[code] + core.MIN_VALIDATION_FOLDS * horizon
    reasons = []
    if train_df is None or train_df.empty:
        reasons.append("no_train_observations")
    elif len(train_df) < min_train_size:
        reasons.append(f"train_below_phase36_min:{len(train_df)}<{min_train_size}")
    if validation_df is None or validation_df.empty:
        reasons.append("no_validation_observations")
    elif len(validation_df) < horizon:
        reasons.append(f"validation_below_one_horizon:{len(validation_df)}<{horizon}")
    if test_df is None or test_df.empty:
        reasons.append("no_test_observations")
    elif len(test_df) < horizon:
        reasons.append(f"test_below_one_horizon:{len(test_df)}<{horizon}")
    if (
        train_df is not None
        and validation_df is not None
        and not train_df.empty
        and not validation_df.empty
        and len(train_df) + len(validation_df) < production_required
    ):
        reasons.append(
            "history_below_production_min:"
            f"{len(train_df) + len(validation_df)}<{production_required}"
        )
    return reasons


def _bootstrap_ci(values: Sequence[float]) -> dict[str, Any] | None:
    clean = [float(value) for value in values if value is not None and math.isfinite(float(value))]
    if len(clean) < 2:
        return None
    rng = np.random.default_rng(BOOTSTRAP_SEED)
    array = np.asarray(clean, dtype=float)
    means = []
    for _ in range(BOOTSTRAP_SAMPLES):
        sample = rng.choice(array, size=len(array), replace=True)
        means.append(float(np.mean(sample)))
    return {
        "seed": BOOTSTRAP_SEED,
        "samples": BOOTSTRAP_SAMPLES,
        "mean": float(np.mean(array)),
        "median": float(np.median(array)),
        "std": float(np.std(array)),
        "ci95_low": float(np.percentile(means, 2.5)),
        "ci95_high": float(np.percentile(means, 97.5)),
        "n": int(len(array)),
        "note": "deterministic product-level bootstrap; exploratory uncertainty interval, not a significance claim",
    }


def _aggregate_policy_frequency(
    product_records: Mapping[str, dict[str, Any]],
    policy_name: str,
) -> dict[str, Any]:
    total_products = len(product_records)
    eligible_records = [
        record
        for record in product_records.values()
        if record["eligible_for_final_evaluation"]
    ]
    skipped = [
        record
        for record in product_records.values()
        if not record["eligible_for_final_evaluation"]
    ]
    skip_reason_counts = Counter(
        reason for record in skipped for reason in record["skip_reasons"]
    )
    selection_status_counts = Counter()
    selected_model_counts = Counter()
    strategy_counts = Counter()
    policy_version_counts = Counter()
    fallback_count = 0
    insufficient_evidence_count = 0
    candidate_failure_count = 0
    rejection_reason_counts = Counter()
    fallback_reason_counts = Counter()
    selected_success_count = 0
    selected_failure_count = 0
    naive_success_count = 0
    paired_actual = []
    paired_pred = []
    paired_naive_actual = []
    paired_naive_pred = []
    product_metric_rows: list[dict[str, Any]] = []
    paired_product_count = 0
    analyzed_product_count = 0
    undefined_wape_products = []
    paired_vs_naive_improved = tied = worse = 0
    excluded_paired_products = []
    fold_improved = fold_tied = fold_worse = 0
    fold_relative_values = []
    fold_status_counts = Counter()
    selected_fold_variations = []
    naive_fold_variations = []
    selection_fallback_reason_counts = Counter()
    horizon_step_errors: dict[int, list[float]] = {}

    for record in eligible_records:
        policy = record[policy_name]
        selection = policy["selection"]
        selection_status = selection.get("evaluation_status") or selection.get(
            "selection_reason"
        )
        selection_status_counts[str(selection_status)] += 1
        selected_model_counts[str(selection["selected_model"])] += 1
        strategy_counts[str(selection.get("strategy"))] += 1
        policy_version_counts[str(selection.get("policy_version"))] += 1
        fallback = bool(
            selection.get("fallback_applied")
            if "fallback_applied" in selection
            else selection.get("fallback_required", False)
        )
        if fallback:
            fallback_count += 1
        if selection.get("insufficient_evidence") or selection_status == "insufficient_evidence":
            insufficient_evidence_count += 1
        if selection.get("candidate_failures"):
            candidate_failure_count += len(selection["candidate_failures"])
        for assessment in selection.get("assessments", []):
            for reason in assessment.get("rejection_reasons", []):
                rejection_reason_counts[reason] += 1
        if selection.get("fallback_reason"):
            fallback_reason_counts[selection["fallback_reason"]] += 1
        if selection.get("selection_reason"):
            selection_fallback_reason_counts[str(selection["selection_reason"])] += 1

        forecast = policy["test_forecast"]
        selected_result = forecast["selected_model_result"]
        naive_result = forecast["naive_result"]
        if selected_result["status"] == "success":
            selected_success_count += 1
        else:
            selected_failure_count += 1
        if naive_result["status"] == "success":
            naive_success_count += 1
        if forecast["paired_vs_naive"]["paired_available"]:
            paired_product_count += 1
            analyzed_product_count += 1
            selected_metrics = selected_result["metrics"]
            naive_metrics = naive_result["metrics"]
            product_metric_rows.append(
                {
                    "product_id": record["product_id"],
                    "selected_model": selection["selected_model"],
                    "mae": selected_metrics["mae"],
                    "rmse": selected_metrics["rmse"],
                    "wape": selected_metrics["wape"],
                    "bias": selected_metrics["bias"],
                    "naive_mae": naive_metrics["mae"],
                    "naive_rmse": naive_metrics["rmse"],
                    "naive_wape": naive_metrics["wape"],
                    "naive_bias": naive_metrics["bias"],
                }
            )
            if selected_metrics["wape"] is None:
                undefined_wape_products.append(record["product_id"])
            actual = forecast["_internal_arrays"][selection["selected_model"]]["actual"]
            predicted = forecast["_internal_arrays"][selection["selected_model"]]["predicted"]
            naive_actual = forecast["_internal_arrays"]["naive"]["actual"]
            naive_predicted = forecast["_internal_arrays"]["naive"]["predicted"]
            paired_actual.append(actual)
            paired_pred.append(predicted)
            paired_naive_actual.append(naive_actual)
            paired_naive_pred.append(naive_predicted)
            if selected_metrics["mae"] < naive_metrics["mae"]:
                paired_vs_naive_improved += 1
            elif selected_metrics["mae"] == naive_metrics["mae"]:
                tied += 1
            else:
                worse += 1
            stability = forecast["stability_vs_naive"]
            fold_status_counts[stability["status"]] += 1
            fold_improved += int(stability.get("improved_folds") or 0)
            fold_tied += int(stability.get("tied_folds") or 0)
            fold_worse += int(stability.get("worse_folds") or 0)
            if stability.get("mean_relative_improvement") is not None:
                fold_relative_values.append(
                    float(stability["mean_relative_improvement"])
                )
            if stability.get("selected_fold_mae_variation") is not None:
                selected_fold_variations.append(
                    float(stability["selected_fold_mae_variation"])
                )
            if stability.get("naive_fold_mae_variation") is not None:
                naive_fold_variations.append(
                    float(stability["naive_fold_mae_variation"])
                )
            selected_internal = forecast["_internal_arrays"][selection["selected_model"]]
            for step_item in selected_internal["horizon_diagnostics"]["bias_by_step"]:
                horizon_step_errors.setdefault(step_item["horizon_step"], []).append(
                    float(step_item["bias"])
                )
        else:
            excluded_paired_products.append(
                {
                    "product_id": record["product_id"],
                    "selected_status": selected_result["status"],
                    "naive_status": naive_result["status"],
                }
            )

    pooled_metrics = None
    pooled_naive_metrics = None
    if paired_actual:
        actual_all = np.concatenate(paired_actual)
        pred_all = np.concatenate(paired_pred)
        naive_actual_all = np.concatenate(paired_naive_actual)
        naive_pred_all = np.concatenate(paired_naive_pred)
        selected_eval = evaluate_forecast(actual_all, pred_all)
        naive_eval = evaluate_forecast(naive_actual_all, naive_pred_all)
        demand_scale = float(np.mean(actual_all))
        naive_demand_scale = float(np.mean(naive_actual_all))
        pooled_metrics = {
            **selected_eval,
            "absolute_mean_bias": abs(float(selected_eval["bias"])),
            "demand_scale_mean_actual": demand_scale,
            "relative_bias_to_demand_scale": (
                float(selected_eval["bias"]) / demand_scale
                if demand_scale > 0
                else None
            ),
            "n_observations": int(len(actual_all)),
            "paired_product_count": int(paired_product_count),
        }
        pooled_naive_metrics = {
            **naive_eval,
            "absolute_mean_bias": abs(float(naive_eval["bias"])),
            "demand_scale_mean_actual": naive_demand_scale,
            "relative_bias_to_demand_scale": (
                float(naive_eval["bias"]) / naive_demand_scale
                if naive_demand_scale > 0
                else None
            ),
            "n_observations": int(len(naive_actual_all)),
            "paired_product_count": int(paired_product_count),
        }

    def product_metric_summary(metric_name: str) -> dict[str, Any] | None:
        values = [
            float(row[metric_name])
            for row in product_metric_rows
            if row.get(metric_name) is not None
        ]
        if not values:
            return None
        return {
            "mean": float(np.mean(values)),
            "median": float(np.median(values)),
            "min": float(np.min(values)),
            "max": float(np.max(values)),
            "n": len(values),
        }

    horizon_bias = []
    for step in sorted(horizon_step_errors):
        values = horizon_step_errors[step]
        horizon_bias.append(
            {
                "horizon_step": step,
                "mean_product_bias": float(np.mean(values)),
                "n_products": len(values),
            }
        )

    return {
        "policy_mode": policy_name,
        "products_total": total_products,
        "products_eligible": len(eligible_records),
        "products_skipped": len(skipped),
        "skip_reason_counts": dict(sorted(skip_reason_counts.items())),
        "selection_status_counts": dict(sorted(selection_status_counts.items())),
        "selected_model_counts": dict(sorted(selected_model_counts.items())),
        "strategy_counts": dict(sorted(strategy_counts.items())),
        "policy_version_counts": dict(sorted(policy_version_counts.items())),
        "fallback_count": fallback_count,
        "insufficient_evidence_product_count": insufficient_evidence_count,
        "candidate_failure_count": candidate_failure_count,
        "selection_reason_counts": dict(sorted(selection_fallback_reason_counts.items())),
        "fallback_reason_counts": dict(sorted(fallback_reason_counts.items())),
        "rejection_reason_counts": dict(sorted(rejection_reason_counts.items())),
        "forecast_issued_count": len(eligible_records),
        "selected_forecast_success_count": selected_success_count,
        "selected_forecast_failed_count": selected_failure_count,
        "naive_forecast_success_count": naive_success_count,
        "paired_success_product_count": paired_product_count,
        "paired_observations": (
            pooled_metrics["n_observations"] if pooled_metrics else None
        ),
        "pooled_selected_metrics": pooled_metrics,
        "pooled_naive_metrics_same_paired_products": pooled_naive_metrics,
        "product_metrics_summary": {
            "selected": {
                "mae": product_metric_summary("mae"),
                "rmse": product_metric_summary("rmse"),
                "wape": product_metric_summary("wape"),
                "bias": product_metric_summary("bias"),
            },
            "naive": {
                "mae": product_metric_summary("naive_mae"),
                "rmse": product_metric_summary("naive_rmse"),
                "wape": product_metric_summary("naive_wape"),
                "bias": product_metric_summary("naive_bias"),
            },
        },
        "undefined_wape_products": sorted(undefined_wape_products),
        "selected_vs_naive_product_counts": {
            "improved": paired_vs_naive_improved,
            "tied": tied,
            "worse": worse,
            "excluded_no_paired_metric": len(excluded_paired_products),
        },
        "excluded_paired_products": excluded_paired_products,
        "fold_stability_summary": {
            "status_counts": dict(sorted(fold_status_counts.items())),
            "improved_folds": fold_improved,
            "tied_folds": fold_tied,
            "worse_folds": fold_worse,
            "mean_product_relative_improvement": (
                float(np.mean(fold_relative_values)) if fold_relative_values else None
            ),
            "mean_product_fold_mae_std_selected": (
                float(np.mean(selected_fold_variations))
                if selected_fold_variations
                else None
            ),
            "mean_product_fold_mae_std_naive": (
                float(np.mean(naive_fold_variations))
                if naive_fold_variations
                else None
            ),
            "note": "descriptive fold counts/variation only; no approved robust_v2 stability threshold is configured",
        },
        "horizon_step_bias": horizon_bias,
        "paired_product_mae_delta_vs_naive_summary": _bootstrap_ci(
            [
                float(row["mae"] - row["naive_mae"])
                for row in product_metric_rows
            ]
        ),
        "per_product_metrics": product_metric_rows,
    }


def _compare_policies_frequency(
    product_records: Mapping[str, dict[str, Any]],
    frequency: str,
) -> dict[str, Any]:
    common_product_deltas = []
    legacy_actual = []
    legacy_pred = []
    robust_actual = []
    robust_pred = []
    paired_products = []
    excluding_naive_robust_ties = []
    for product_id, record in sorted(product_records.items()):
        if not record["eligible_for_final_evaluation"]:
            continue
        legacy = record["legacy_production"]
        robust = record["robust_v2"]
        legacy_sel = legacy["test_forecast"]["selected_model_result"]
        robust_sel = robust["test_forecast"]["selected_model_result"]
        if legacy_sel["status"] != "success" or robust_sel["status"] != "success":
            continue
        legacy_metrics = legacy_sel["metrics"]
        robust_metrics = robust_sel["metrics"]
        product_id_value = record["product_id"]
        paired_products.append(product_id_value)
        legacy_internal = legacy["test_forecast"]["_internal_arrays"][
            legacy["selection"]["selected_model"]
        ]
        robust_internal = robust["test_forecast"]["_internal_arrays"][
            robust["selection"]["selected_model"]
        ]
        legacy_actual.append(legacy_internal["actual"])
        legacy_pred.append(legacy_internal["predicted"])
        robust_actual.append(robust_internal["actual"])
        robust_pred.append(robust_internal["predicted"])
        delta = {
            "product_id": product_id_value,
            "legacy_selected_model": legacy["selection"]["selected_model"],
            "robust_selected_model": robust["selection"]["selected_model"],
            "mae_delta_robust_minus_legacy": robust_metrics["mae"]
            - legacy_metrics["mae"],
            "rmse_delta_robust_minus_legacy": robust_metrics["rmse"]
            - legacy_metrics["rmse"],
            "wape_delta_robust_minus_legacy": (
                robust_metrics["wape"] - legacy_metrics["wape"]
                if robust_metrics["wape"] is not None
                and legacy_metrics["wape"] is not None
                else None
            ),
            "bias_delta_robust_minus_legacy": robust_metrics["bias"]
            - legacy_metrics["bias"],
        }
        common_product_deltas.append(delta)
        if legacy["selection"]["selected_model"] != "naive":
            excluding_naive_robust_ties.append(
                product_id_value
            )

    def pooled(actual_list, pred_list):
        if not actual_list:
            return None
        actual = np.concatenate(actual_list)
        pred = np.concatenate(pred_list)
        metrics = evaluate_forecast(actual, pred)
        demand_scale = float(np.mean(actual))
        return {
            **metrics,
            "absolute_mean_bias": abs(float(metrics["bias"])),
            "demand_scale_mean_actual": demand_scale,
            "relative_bias_to_demand_scale": (
                float(metrics["bias"]) / demand_scale if demand_scale > 0 else None
            ),
            "n_observations": int(len(actual)),
            "paired_product_count": len(actual_list),
        }

    improved = sum(
        1
        for item in common_product_deltas
        if item["mae_delta_robust_minus_legacy"] < 0
    )
    tied = sum(
        1
        for item in common_product_deltas
        if item["mae_delta_robust_minus_legacy"] == 0
    )
    worse = sum(
        1
        for item in common_product_deltas
        if item["mae_delta_robust_minus_legacy"] > 0
    )
    delta_mae_summary = _bootstrap_ci(
        [item["mae_delta_robust_minus_legacy"] for item in common_product_deltas]
    )
    delta_rmse_summary = _bootstrap_ci(
        [item["rmse_delta_robust_minus_legacy"] for item in common_product_deltas]
    )
    return {
        "frequency": frequency,
        "paired_success_product_count": len(paired_products),
        "paired_products": paired_products,
        "legacy_non_naive_product_count": len(excluding_naive_robust_ties),
        "pooled_legacy_production_on_common_products": pooled(legacy_actual, legacy_pred),
        "pooled_robust_v2_on_common_products": pooled(robust_actual, robust_pred),
        "product_level_robust_vs_legacy_mae_counts": {
            "robust_better": improved,
            "tied": tied,
            "robust_worse": worse,
            "excluded_no_common_metric": 0,
        },
        "bootstrap_product_delta_robust_minus_legacy": {
            "mae": delta_mae_summary,
            "rmse": delta_rmse_summary,
            "note": "negative delta means robust_v2 lower error than legacy_production; exploratory interval, not a significance claim",
        },
        "per_product_deltas": common_product_deltas,
    }


def _evaluate_policy_frequency(
    *,
    frequency: str,
    prepared: pd.DataFrame,
    split,
    robust_config: core.RobustV2PolicyConfig,
    forecast_runner: Callable,
) -> dict[str, Any]:
    config = FREQUENCY_CONFIG[frequency]
    code = config["code"]
    horizon = config["horizon"]
    min_train_size = config["min_train_size"]

    product_ids = sorted(
        str(value)
        for value in prepared["product_id"].dropna().unique()
    )
    train_groups = {
        str(product_id): group.sort_values("ds").reset_index(drop=True)
        for product_id, group in split.train.groupby("product_id")
    }
    validation_groups = {
        str(product_id): group.sort_values("ds").reset_index(drop=True)
        for product_id, group in split.validation.groupby("product_id")
    }
    test_groups = {
        str(product_id): group.sort_values("ds").reset_index(drop=True)
        for product_id, group in split.test.groupby("product_id")
    }

    product_records: dict[str, dict[str, Any]] = {}
    for product_id in product_ids:
        train_df = train_groups.get(product_id)
        validation_df = validation_groups.get(product_id)
        test_df = test_groups.get(product_id)
        skip_reasons = _product_skip_reasons(
            frequency=frequency,
            train_df=train_df,
            validation_df=validation_df,
            test_df=test_df,
        )
        if skip_reasons:
            product_records[product_id] = {
                "product_id": product_id,
                "frequency": frequency,
                "eligible_for_final_evaluation": False,
                "skip_reasons": skip_reasons,
                "legacy_production": None,
                "robust_v2": None,
            }
            continue

        history_df = (
            pd.concat(
                [train_df[["ds", "y"]], validation_df[["ds", "y"]]],
                ignore_index=True,
            )
            .sort_values("ds")
            .reset_index(drop=True)
        )
        legacy_selection = select_legacy_production(product_id, code, history_df)
        robust_selection = select_robust_v2(
            code,
            history_df,
            robust_config,
            forecast_runner,
        )
        legacy_forecast = evaluate_model_on_test(
            selected_model=legacy_selection["selected_model"],
            history_df=history_df,
            test_df=test_df,
            frequency=frequency,
            horizon=horizon,
            min_train_size=min_train_size,
            forecast_runner=forecast_runner,
        )
        robust_forecast = evaluate_model_on_test(
            selected_model=robust_selection["selected_model"],
            history_df=history_df,
            test_df=test_df,
            frequency=frequency,
            horizon=horizon,
            min_train_size=min_train_size,
            forecast_runner=forecast_runner,
        )
        product_records[product_id] = {
            "product_id": product_id,
            "frequency": frequency,
            "eligible_for_final_evaluation": True,
            "skip_reasons": [],
            "legacy_production": {
                "selection": legacy_selection,
                "test_forecast": legacy_forecast,
            },
            "robust_v2": {
                "selection": robust_selection,
                "test_forecast": robust_forecast,
            },
        }

    # Build public records and aggregate using in-memory internal arrays.
    public_product_records = {}
    for product_id, record in product_records.items():
        if not record["eligible_for_final_evaluation"]:
            public_product_records[product_id] = record
            continue
        public_product_records[product_id] = {
            "product_id": product_id,
            "frequency": frequency,
            "eligible_for_final_evaluation": True,
            "skip_reasons": [],
            "legacy_production": {
                "selection": record["legacy_production"]["selection"],
                "test_forecast": {
                    key: value
                    for key, value in record["legacy_production"]["test_forecast"].items()
                    if key != "internal_arrays"
                },
            },
            "robust_v2": {
                "selection": record["robust_v2"]["selection"],
                "test_forecast": {
                    key: value
                    for key, value in record["robust_v2"]["test_forecast"].items()
                    if key != "internal_arrays"
                },
            },
        }

    # The aggregation helpers expect _internal_arrays; provide a lightweight
    # internal copy without mutating public records.
    internal_records = {}
    for product_id, record in product_records.items():
        if not record["eligible_for_final_evaluation"]:
            internal_records[product_id] = record
            continue
        internal_records[product_id] = {
            "product_id": product_id,
            "eligible_for_final_evaluation": True,
            "legacy_production": {
                "selection": record["legacy_production"]["selection"],
                "test_forecast": {
                    **{
                        key: value
                        for key, value in record["legacy_production"]["test_forecast"].items()
                        if key != "internal_arrays"
                    },
                    "_internal_arrays": record["legacy_production"]["test_forecast"]["internal_arrays"],
                },
            },
            "robust_v2": {
                "selection": record["robust_v2"]["selection"],
                "test_forecast": {
                    **{
                        key: value
                        for key, value in record["robust_v2"]["test_forecast"].items()
                        if key != "internal_arrays"
                    },
                    "_internal_arrays": record["robust_v2"]["test_forecast"]["internal_arrays"],
                },
            },
        }

    aggregates = {
        "legacy_production": _aggregate_policy_frequency(
            internal_records, "legacy_production"
        ),
        "robust_v2": _aggregate_policy_frequency(internal_records, "robust_v2"),
    }
    comparison = _compare_policies_frequency(internal_records, frequency)
    return {
        "frequency": frequency,
        "code": code,
        "horizon": horizon,
        "min_train_size": min_train_size,
        "split_metadata": _serialize_split_metadata(split.metadata),
        "product_universe_count": len(product_ids),
        "products": public_product_records,
        "aggregates": aggregates,
        "comparison_robust_v2_vs_legacy_production": comparison,
    }


def _decision_for_results(policy_results: Mapping[str, Any]) -> dict[str, Any]:
    robust_has_complete_evidence = True
    robust_configs = policy_results["robust_v2"]["configuration"]["configs"]
    required_thresholds = (
        "sba_min_history_observations",
        "sba_min_positive_demand_events",
        "sba_allowed_demand_patterns",
        "sba_min_complete_folds",
        "min_fold_improvement_fraction",
        "min_mean_relative_improvement",
        "max_positive_bias_relative_to_scale",
        "max_positive_bias_excess_vs_naive",
    )
    for config in robust_configs.values():
        if any(config.get(field) is None for field in required_thresholds):
            robust_has_complete_evidence = False
        if config.get("evidence") is None:
            robust_has_complete_evidence = False
    if not robust_has_complete_evidence:
        return {
            "category": "INSUFFICIENT_EVIDENCE",
            "status": "PASS",
            "rollout_review_supported": False,
            "rollout_authorized": False,
            "reasons": [
                "robust_v2 has no approved thresholds/evidence for daily and/or weekly; the frozen canonical selector reports insufficient_evidence and falls back to naive.",
                "No policy change or threshold tuning is permitted after final-test freeze.",
            ],
            "next_recommendation": "Close MF-04.4 Phase 5 as INSUFFICIENT_EVIDENCE; do not pursue rollout without a separately approved validation-only calibration package and a new independent evaluation.",
        }
    return {
        "category": "INSUFFICIENT_EVIDENCE",
        "status": "PASS",
        "rollout_review_supported": False,
        "rollout_authorized": False,
        "reasons": [
            "Calibrated robust_v2 evidence decision logic was not reached in this frozen run; conservative decision retained.",
        ],
        "next_recommendation": "Manual review required.",
    }


def run_final_evaluation(
    *,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    dataset_path: Path = DEFAULT_DATASET,
    source_paths: Sequence[str] = PHASE5_SOURCE_PATHS,
    expected_split_metadata: Mapping[str, Any] | None = None,
    protected_snapshot: Mapping[str, Any] | None = None,
    dataset_loader: Callable | None = None,
    forecast_runner: Callable | None = None,
) -> dict[str, Any]:
    safe_output = _assert_safe_output_dir(output_dir)
    # Verify freeze before reading dataset and before writing any evaluation artifact.
    verification = verify_freeze(
        output_dir=safe_output,
        dataset_path=dataset_path,
        source_paths=source_paths,
        expected_split_metadata=expected_split_metadata,
        protected_snapshot=protected_snapshot,
    )
    manifest = verification["manifest"]
    frozen_hash = verification["freeze_manifest_hash"]
    for artifact_name in (RESULTS_NAME, REPORT_NAME, PROVENANCE_NAME, INTEGRITY_NAME):
        if (safe_output / artifact_name).exists():
            raise ArtifactExistsError(
                f"Phase 5 evaluation artifact already exists: {safe_output / artifact_name}"
            )

    evaluation_started_at = _utc_now()
    dataset_sha_before = sha256_file(dataset_path)
    raw_df = _load_raw_dataset(dataset_path, dataset_loader)
    daily_df = prepare_daily_data(raw_df)
    weekly_df = prepare_weekly_data(daily_df)
    if daily_df.empty or weekly_df.empty:
        raise RuntimeError("Prepared daily/weekly data is empty.")

    configs = _frozen_robust_v2_configs()
    runner = forecast_runner or run_forecast_model
    policy_frequency_results: dict[str, Any] = {
        "legacy_production": {
            "policy_mode": core.POLICY_MODE_LEGACY_PRODUCTION,
            "policy_versions": {
                "adaptive": ADAPTIVE_EVALUATION_VERSION,
                "static": STATIC_REGISTRY_EVALUATION_VERSION,
            },
            "configuration": manifest["configuration"]["legacy_production"],
        },
        "robust_v2": {
            "policy_mode": core.POLICY_MODE_ROBUST_V2,
            "policy_version": ROBUST_V2_EVALUATION_VERSION,
            "configuration": manifest["configuration"]["robust_v2"],
        },
    }
    split_metadata_by_frequency = {}
    for frequency in ("daily", "weekly"):
        prepared = daily_df if frequency == "daily" else weekly_df
        config = FREQUENCY_CONFIG[frequency]
        split = split_chronologically(
            prepared,
            train_ratio=0.60,
            validation_ratio=0.20,
            min_train_size=config["min_train_size"],
        )
        serialized_split = _serialize_split_metadata(split.metadata)
        _verify_expected_split(
            frequency,
            serialized_split,
            verification["expected_split_metadata"],
        )
        split_metadata_by_frequency[frequency] = serialized_split
        frequency_result = _evaluate_policy_frequency(
            frequency=frequency,
            prepared=prepared,
            split=split,
            robust_config=configs[config["code"]],
            forecast_runner=runner,
        )
        for policy_name in ("legacy_production", "robust_v2"):
            policy_frequency_results[policy_name][frequency] = {
                **frequency_result_without_duplicate_products(
                    frequency_result, policy_name
                )
            }

    dataset_sha_after = sha256_file(dataset_path)
    if dataset_sha_before != dataset_sha_after:
        raise RuntimeError("Dataset hash changed during evaluation.")
    policy_frequency_results["legacy_production"]["frequency_split_metadata"] = split_metadata_by_frequency
    policy_frequency_results["robust_v2"]["frequency_split_metadata"] = split_metadata_by_frequency
    decision = _decision_for_results(policy_frequency_results)
    run_id = f"mf04-4-phase5-{uuid.uuid4().hex[:12]}"
    results = {
        "run_id": run_id,
        "timestamp": _utc_now(),
        "phase": "mf04-4-phase5",
        "artifact_version": ARTIFACT_VERSION,
        "evaluation_started_at": evaluation_started_at,
        "evaluation_completed_at": _utc_now(),
        "freeze_manifest_hash": frozen_hash,
        "dataset": {
            "path": manifest["data_source"]["identity"]["path"],
            "sha256_before": dataset_sha_before,
            "sha256_after": dataset_sha_after,
            "size_bytes_before": _dataset_identity_metadata(dataset_path)["size_bytes"],
            "raw_dataset_copied": False,
            "final_test_split_metadata": split_metadata_by_frequency,
        },
        "policies": policy_frequency_results,
        "decision": decision,
        "limitations": manifest["independence_limitations"] + [
            "Final-test results are descriptive evidence for the frozen code/config only; no post-test policy change is allowed.",
            "robust_v2 has no approved numeric thresholds/evidence and therefore reports insufficient_evidence with naive fallback on every eligible product.",
            "The Phase 36 final test window was historically observed in MF-04.3; no claim of absolute blinded independence is made.",
            "Bootstrap intervals are exploratory product-level intervals, not significance tests.",
        ],
    }
    # Verify no source or historical artifact changed during evaluation before writing artifacts.
    post_verify = verify_freeze(
        output_dir=safe_output,
        dataset_path=dataset_path,
        source_paths=source_paths,
        expected_split_metadata=expected_split_metadata,
        protected_snapshot=protected_snapshot,
    )
    if post_verify["freeze_manifest_hash"] != frozen_hash:
        raise RuntimeError("Freeze manifest changed during evaluation.")
    if sha256_file(dataset_path) != dataset_sha_after:
        raise RuntimeError("Dataset changed after evaluation.")

    report_text = render_final_report(results, manifest)
    results_path = safe_output / RESULTS_NAME
    report_path = safe_output / REPORT_NAME
    provenance_path = safe_output / PROVENANCE_NAME
    _write_json_atomic(results_path, results)
    _write_text_atomic(report_path, report_text)
    provenance = {
        "run_id": run_id,
        "timestamp": _utc_now(),
        "phase": "mf04-4-phase5",
        "artifact_version": ARTIFACT_VERSION,
        "freeze_manifest_path": str(safe_output / FREEZE_MANIFEST_NAME),
        "freeze_manifest_hash": frozen_hash,
        "git": manifest["git"],
        "source_hashes": manifest["source_hashes"],
        "source_hashes_verified_before_and_after_evaluation": True,
        "historical_artifacts_snapshot_verified_before_and_after_evaluation": True,
        "dataset": results["dataset"],
        "policy_versions": manifest["policy_freeze"]["policy_versions"],
        "configuration": manifest["configuration"],
        "protocol": manifest["protocol"],
        "dependency_versions": manifest["dependency_versions"],
        "validation_evidence_reference": manifest["validation_evidence_reference"],
        "frequency_product_counts": {
            frequency: policy_frequency_results["legacy_production"][frequency][
                "product_universe_count"
            ]
            for frequency in ("daily", "weekly")
        },
        "success_failure_counts": {
            policy: {
                frequency: {
                    "selected_forecast_success_count": policy_frequency_results[policy][frequency]["aggregate"]["selected_forecast_success_count"],
                    "selected_forecast_failed_count": policy_frequency_results[policy][frequency]["aggregate"]["selected_forecast_failed_count"],
                    "products_skipped": policy_frequency_results[policy][frequency]["aggregate"]["products_skipped"],
                    "insufficient_evidence_product_count": policy_frequency_results[policy][frequency]["aggregate"]["insufficient_evidence_product_count"],
                }
                for frequency in ("daily", "weekly")
            }
            for policy in ("legacy_production", "robust_v2")
        },
        "decision": decision,
        "limitations": results["limitations"],
        "artifact_hashes": {
            RESULTS_NAME: sha256_file(results_path),
            REPORT_NAME: sha256_file(report_path),
        },
        "production_default": core.PRODUCTION_DEFAULT_POLICY_MODE,
        "shadow_default_enabled": shadow_evaluation.shadow_flag_state({})[0],
        "final_test_access_after_freeze_only": True,
        "artifact_overwrite_protected": True,
    }
    _write_json_atomic(provenance_path, provenance)
    return results


def frequency_result_without_duplicate_products(
    frequency_result: Mapping[str, Any],
    policy_name: str,
) -> dict[str, Any]:
    """Build per-policy frequency slice from common frequency result."""

    products_for_policy = {}
    for product_id, record in frequency_result["products"].items():
        if not record["eligible_for_final_evaluation"]:
            products_for_policy[product_id] = {
                "product_id": product_id,
                "frequency": record["frequency"],
                "eligible_for_final_evaluation": False,
                "skip_reasons": record["skip_reasons"],
                policy_name: None,
            }
            continue
        products_for_policy[product_id] = {
            "product_id": product_id,
            "frequency": record["frequency"],
            "eligible_for_final_evaluation": True,
            "skip_reasons": [],
            policy_name: record[policy_name],
        }
    return {
        "frequency": frequency_result["frequency"],
        "code": frequency_result["code"],
        "horizon": frequency_result["horizon"],
        "min_train_size": frequency_result["min_train_size"],
        "split_metadata": frequency_result["split_metadata"],
        "product_universe_count": frequency_result["product_universe_count"],
        "products": products_for_policy,
        "aggregate": frequency_result["aggregates"][policy_name],
        "comparison_robust_v2_vs_legacy_production": (
            frequency_result["comparison_robust_v2_vs_legacy_production"]
            if policy_name == "robust_v2"
            else None
        ),
    }


def _fmt_number(value: Any, digits: int = 6) -> str:
    if value is None:
        return "N/A"
    if isinstance(value, float):
        if not math.isfinite(value):
            return "N/A"
        return f"{value:.{digits}f}"
    return str(value)


def render_final_report(results: Mapping[str, Any], manifest: Mapping[str, Any]) -> str:
    lines = [
        "# MF-04.4 Phase 5 — Final Independent Evaluation Report",
        "",
        f"**Run ID:** `{results['run_id']}`  ",
        f"**Freeze manifest SHA-256:** `{results['freeze_manifest_hash']}`  ",
        f"**Final test dataset SHA-256:** `{results['dataset']['sha256_after']}`  ",
        f"**Evaluation status:** `{results['decision']['status']}`  ",
        f"**Decision category:** `{results['decision']['category']}`  ",
        "**Production default:** `legacy_production` (unchanged; no rollout authorized).",
        "",
        "## Policy freeze and final test protocol",
        "",
        "- Frozen before reading final dataset contents: policy/config/source hashes in `freeze_manifest.json`.",
        "- Final test evaluation uses the Phase 36 deterministic chronological 60/20/20 split, initial history train+validation, expanding rolling-origin test evaluation step=horizon, frozen selected model per product (selected using train+validation only), and complete-fold coverage requirement.",
        "- `robust_v2` frozen configuration has all thresholds/evidence fields `None`; canonical selector reports `insufficient_evidence` and falls back to `naive` with explicit reasons.",
        "- `legacy_production` retains its existing daily static registry (when present), weekly adaptive selection, WAPE-first ranking, candidate registry, and fallback semantics.",
        "",
    ]
    for frequency in ("daily", "weekly"):
        lines.append(f"## {frequency.capitalize()} results")
        lines.append("")
        lines.append("| Policy | Products eligible / total | Forecast success / failed | MAE | RMSE | WAPE | Bias | Rel. bias | Fallback | Insufficient evidence |")
        lines.append("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|")
        for policy_name in ("legacy_production", "robust_v2"):
            policy_result = results["policies"][policy_name][frequency]
            aggregate = policy_result["aggregate"]
            pooled = aggregate.get("pooled_selected_metrics") or {}
            lines.append(
                "| {policy} | {eligible}/{total} | {success}/{failed} | {mae} | {rmse} | {wape} | {bias} | {rel} | {fallback} | {insufficient} |".format(
                    policy=policy_name,
                    eligible=aggregate["products_eligible"],
                    total=aggregate["products_total"],
                    success=aggregate["selected_forecast_success_count"],
                    failed=aggregate["selected_forecast_failed_count"],
                    mae=_fmt_number(pooled.get("mae")),
                    rmse=_fmt_number(pooled.get("rmse")),
                    wape=_fmt_number(pooled.get("wape")),
                    bias=_fmt_number(pooled.get("bias")),
                    rel=_fmt_number(pooled.get("relative_bias_to_demand_scale")),
                    fallback=aggregate["fallback_count"],
                    insufficient=aggregate["insufficient_evidence_product_count"],
                )
            )
        comparison = results["policies"]["robust_v2"][frequency][
            "comparison_robust_v2_vs_legacy_production"
        ]
        lines.extend(
            [
                "",
                f"- Paired success products: **{comparison['paired_success_product_count']}**; selected-model counts: `{json.dumps(results['policies']['legacy_production'][frequency]['aggregate']['selected_model_counts'], sort_keys=True)}` (legacy_production) vs `{json.dumps(results['policies']['robust_v2'][frequency]['aggregate']['selected_model_counts'], sort_keys=True)}` (robust_v2).",
                f"- Missing/failed metrics are `null` and never counted as zero; excluded paired products: `{json.dumps(results['policies']['legacy_production'][frequency]['aggregate']['excluded_paired_products'], sort_keys=True)}`.",
                f"- Robust vs legacy product-level MAE counts: `{json.dumps(comparison['product_level_robust_vs_legacy_mae_counts'], sort_keys=True)}`.",
                f"- Fold stability summary (legacy_production): `{json.dumps(results['policies']['legacy_production'][frequency]['aggregate']['fold_stability_summary'], sort_keys=True)}`.",
                f"- Fold stability summary (robust_v2): `{json.dumps(results['policies']['robust_v2'][frequency]['aggregate']['fold_stability_summary'], sort_keys=True)}`.",
                "",
            ]
        )

    lines.extend(
        [
            "## Decision",
            "",
            f"**Status:** `{results['decision']['status']}`  ",
            f"**Final decision category:** `{results['decision']['category']}`",
            "",
        ]
    )
    for reason in results["decision"]["reasons"]:
        lines.append(f"- {reason}")
    lines.extend(
        [
            "",
            "No automatic rollout is authorized. Production remains `legacy_production`.",
            "",
            "## Limitations",
            "",
        ]
    )
    for limitation in results["limitations"]:
        lines.append(f"- {limitation}")
    lines.append("")
    return "\n".join(lines)


def _collect_artifact_hashes(output_dir: Path) -> dict[str, str]:
    hashes = {}
    for name in (FREEZE_MANIFEST_NAME, RESULTS_NAME, REPORT_NAME, PROVENANCE_NAME):
        path = output_dir / name
        if path.is_file():
            hashes[name] = sha256_file(path)
    return hashes


def audit_final_evaluation(
    *,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    dataset_path: Path = DEFAULT_DATASET,
    source_paths: Sequence[str] = PHASE5_SOURCE_PATHS,
    expected_split_metadata: Mapping[str, Any] | None = None,
    protected_snapshot: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    safe_output = _assert_safe_output_dir(output_dir)
    checks: list[dict[str, Any]] = []

    def add_check(name: str, passed: bool, details: Any) -> None:
        checks.append({"name": name, "passed": bool(passed), "details": details})

    try:
        manifest = load_freeze_manifest(safe_output)
        frozen_hash = freeze_manifest_hash(safe_output)
        add_check("freeze_manifest_exists", True, {"hash": frozen_hash})
    except Exception as exc:
        manifest = None
        frozen_hash = None
        add_check("freeze_manifest_exists", False, str(exc))

    results = None
    provenance = None
    if manifest is not None:
        try:
            results = json.loads((safe_output / RESULTS_NAME).read_text(encoding="utf-8"))
            provenance = json.loads((safe_output / PROVENANCE_NAME).read_text(encoding="utf-8"))
            add_check(
                "evaluation_artifacts_exist",
                True,
                {"results": (safe_output / RESULTS_NAME).exists(), "report": (safe_output / REPORT_NAME).exists(), "provenance": (safe_output / PROVENANCE_NAME).exists()},
            )
        except Exception as exc:
            add_check("evaluation_artifacts_exist", False, str(exc))

    source_hashes = collect_source_hashes(source_paths)
    frozen_sources = (manifest or {}).get("source_hashes", {})
    source_ok = bool(frozen_sources) and set(source_hashes) == set(frozen_sources)
    if source_ok:
        for path, details in source_hashes.items():
            if details["status"] != "present" or frozen_sources[path].get("sha256") != details["sha256"]:
                source_ok = False
                break
    add_check("source_hashes_match_freeze", source_ok, {"checked_files": len(source_hashes)})

    snapshot = (
        _protected_artifact_snapshot()
        if protected_snapshot is None
        else dict(protected_snapshot)
    )
    historical_ok = manifest is not None and snapshot == manifest.get("historical_artifacts_snapshot", {})
    add_check(
        "historical_artifacts_unchanged",
        historical_ok,
        {"protected_roots": [str(path) for path in PROTECTED_DIRS]},
    )

    dataset_size_ok = False
    dataset_hash_ok = False
    if manifest is not None and dataset_path.is_file():
        current_identity = _dataset_identity_metadata(dataset_path)
        frozen_identity = manifest["data_source"]["identity"]
        dataset_size_ok = int(current_identity["size_bytes"]) == int(frozen_identity["size_bytes"])
        if results is not None:
            dataset_hash = sha256_file(dataset_path)
            dataset_hash_ok = (
                dataset_hash == results["dataset"]["sha256_after"]
                == results["dataset"]["sha256_before"]
                == provenance["dataset"]["sha256_after"]
            )
    add_check("dataset_identity_matches_freeze", dataset_size_ok, {})
    add_check("dataset_hash_matches_results_and_provenance", dataset_hash_ok, {})

    freeze_hash_matches = bool(
        manifest is not None
        and results is not None
        and provenance is not None
        and frozen_hash is not None
        and results.get("freeze_manifest_hash") == frozen_hash
        and provenance.get("freeze_manifest_hash") == frozen_hash
    )
    add_check("freeze_manifest_hash_matches_results_and_provenance", freeze_hash_matches, {})

    policy_unchanged = bool(
        manifest is not None
        and manifest["configuration"]["robust_v2"]["configs"]
        == {
            code: _serialize_policy_config(config)
            for code, config in sorted(_frozen_robust_v2_configs().items())
        }
        and core.PRODUCTION_DEFAULT_POLICY_MODE == "legacy_production"
    )
    add_check("frozen_policy_and_production_default_unchanged", policy_unchanged, {})

    shadow_ok = shadow_evaluation.shadow_flag_state({})[0] is False
    add_check("shadow_default_off", shadow_ok, {})

    policies_ok = False
    coverage_ok = False
    missing_not_zero_ok = False
    if results is not None:
        policies = results.get("policies", {})
        policies_ok = (
            set(policies) == {"legacy_production", "robust_v2"}
            and all(
                set(policies[policy]) >= {"daily", "weekly"}
                for policy in policies
            )
        )
        coverage_ok = True
        missing_not_zero_ok = True
        for policy in ("legacy_production", "robust_v2"):
            for frequency in ("daily", "weekly"):
                if frequency not in policies.get(policy, {}):
                    coverage_ok = False
                    missing_not_zero_ok = False
                    continue
                frequency_result = policies[policy][frequency]
                aggregate = frequency_result.get("aggregate", {})
                if frequency_result.get("product_universe_count") != aggregate.get("products_total"):
                    coverage_ok = False
                for product_id, product_record in frequency_result.get("products", {}).items():
                    if not product_record.get("eligible_for_final_evaluation"):
                        if not product_record.get("skip_reasons"):
                            coverage_ok = False
                        continue
                    policy_record = product_record.get(policy)
                    if policy_record is None:
                        missing_not_zero_ok = False
                        continue
                    test_forecast = policy_record.get("test_forecast", {})
                    selected_result = test_forecast.get("selected_model_result", {})
                    if selected_result.get("status") != "success":
                        if selected_result.get("metrics") is not None:
                            missing_not_zero_ok = False
    add_check("both_policies_daily_weekly_present", policies_ok, {})
    add_check("coverage_and_skip_reasons_recorded", coverage_ok, {})
    add_check("missing_metrics_not_recorded_as_zero", missing_not_zero_ok, {})

    artifacts_ok = True
    if results is not None and provenance is not None:
        for name, expected_hash in provenance.get("artifact_hashes", {}).items():
            path = safe_output / name
            if not path.is_file() or sha256_file(path) != expected_hash:
                artifacts_ok = False
    add_check("artifact_hashes_match_provenance", artifacts_ok, _collect_artifact_hashes(safe_output))

    production_files_safe = True
    if manifest is not None:
        current_git = _git_metadata()
        production_files_safe = (
            current_git.get("commit_sha") == manifest["git"].get("commit_sha")
            and current_git.get("branch") == manifest["git"].get("branch")
            and current_git.get("staged") == manifest["git"].get("staged") == []
            and current_git.get("tracked_modified") == manifest["git"].get("tracked_modified")
        )
    add_check("git_tracked_modified_staged_unchanged_since_freeze", production_files_safe, {})

    all_passed = all(check["passed"] for check in checks)
    decision_category = (
        results.get("decision", {}).get("category")
        if isinstance(results, Mapping)
        else None
    )
    integrity = {
        "run_id": results.get("run_id") if isinstance(results, Mapping) else None,
        "timestamp": _utc_now(),
        "phase": "mf04-4-phase5",
        "artifact_version": ARTIFACT_VERSION,
        "evaluation_status": "VALID" if all_passed else "INVALIDATED",
        "all_checks_passed": all_passed,
        "checks": checks,
        "artifact_hashes_before_integrity_report": _collect_artifact_hashes(safe_output),
        "decision_category": decision_category,
        "production_default": core.PRODUCTION_DEFAULT_POLICY_MODE,
        "shadow_default_enabled": shadow_evaluation.shadow_flag_state({})[0],
        "historical_artifacts_modified": not historical_ok,
        "final_test_access_after_freeze_only": bool(
            manifest is not None
            and results is not None
            and results.get("evaluation_started_at", "") >= manifest.get("created_at", "")
        ),
    }
    if all_passed:
        integrity_path = safe_output / INTEGRITY_NAME
        if integrity_path.exists():
            raise ArtifactExistsError(
                f"Integrity report already exists: {integrity_path}"
            )
        _write_json_atomic(integrity_path, integrity)
    return integrity


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="MF-04.4 Phase 5 final evaluation: freeze, evaluate, audit."
    )
    parser.add_argument("stage", choices=("freeze", "evaluate", "audit"))
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        if args.stage == "freeze":
            freeze_artifacts(dataset_path=args.dataset, output_dir=args.output_dir)
            print(f"Phase 5 freeze manifest wrote: {(args.output_dir / FREEZE_MANIFEST_NAME).resolve()}")
        elif args.stage == "evaluate":
            results = run_final_evaluation(
                dataset_path=args.dataset,
                output_dir=args.output_dir,
            )
            print(f"Phase 5 evaluation wrote: {(args.output_dir / RESULTS_NAME).resolve()}")
            print(f"Decision: {results['decision']['category']}")
        else:
            integrity = audit_final_evaluation(
                dataset_path=args.dataset,
                output_dir=args.output_dir,
            )
            print(f"Phase 5 audit status: {integrity['evaluation_status']}")
            print(f"Audit all_checks_passed: {integrity['all_checks_passed']}")
    except Exception as exc:
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
