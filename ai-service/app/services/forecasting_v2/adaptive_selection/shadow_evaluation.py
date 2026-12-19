"""MF-04.4 Phase 4 opt-in production shadow evaluation for ``robust_v2``.

This adapter runs ``robust_v2`` for observation/logging only. It never writes
persistence, never mutates production selections, and never participates in the
served forecast response. Production selection remains ``legacy_production``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

import numpy as np

from app.services.forecasting_v2.adaptive_selection import selection_core as core
from app.services.forecasting_v2.forecast_engine import HORIZONS
from app.services.forecasting_v2.model_runner import run_forecast_model
from app.services.forecasting_v2.selection_policy import ROBUST_V2_EVALUATION_VERSION

logger = logging.getLogger(__name__)

SHADOW_ENABLED_ENV = "FORECASTING_V2_ROBUST_V2_SHADOW_ENABLED"
SHADOW_CONFIG_PATH_ENV = "FORECASTING_V2_ROBUST_V2_SHADOW_CONFIG_PATH"

_TRUTHY = frozenset({"1", "true", "yes", "on"})
_FALSY = frozenset({"", "0", "false", "no", "off"})

_INSUFFICIENT_EVIDENCE_TOKENS = (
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


def shadow_flag_state(
    environ: Mapping[str, str] | None = None,
) -> tuple[bool, str]:
    """Read the explicit opt-in flag. Unset/unknown values keep shadow OFF."""

    source = os.environ if environ is None else environ
    raw = source.get(SHADOW_ENABLED_ENV)
    if raw is None:
        return False, "shadow_disabled_default"
    normalized = str(raw).strip().lower()
    if normalized in _TRUTHY:
        return True, "shadow_enabled"
    if normalized in _FALSY:
        return False, "shadow_disabled"
    return False, "shadow_disabled_invalid_flag"


def _parse_evidence(raw: Any) -> core.ThresholdEvidence | None:
    if raw is None:
        return None
    if isinstance(raw, core.ThresholdEvidence):
        return raw
    if not isinstance(raw, Mapping):
        raise ValueError("shadow evidence must be a mapping")
    return core.ThresholdEvidence(**dict(raw))


def _parse_policy_config(
    frequency: str,
    raw: Any | None,
) -> core.RobustV2PolicyConfig:
    if raw is None:
        return core.RobustV2PolicyConfig(frequency=frequency)
    if not isinstance(raw, Mapping):
        raise ValueError("shadow policy config must be a mapping")
    data = dict(raw)
    data["frequency"] = frequency
    patterns = data.get("sba_allowed_demand_patterns")
    if isinstance(patterns, list):
        data["sba_allowed_demand_patterns"] = tuple(patterns)
    if "evidence" in data:
        data["evidence"] = _parse_evidence(data["evidence"])
    return core.RobustV2PolicyConfig(**data)


def load_shadow_policy_config(
    frequency: str,
    environ: Mapping[str, str] | None = None,
) -> core.RobustV2PolicyConfig:
    """Load explicit validation-backed config; default has no thresholds."""

    if frequency not in {"D", "W"}:
        raise ValueError("Frequency harus D atau W.")
    source = os.environ if environ is None else environ
    config_path = source.get(SHADOW_CONFIG_PATH_ENV)
    if config_path is None or not str(config_path).strip():
        return core.RobustV2PolicyConfig(frequency=frequency)
    path = Path(str(config_path)).expanduser()
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, Mapping):
        raise ValueError("shadow config file must contain a JSON object")
    entry = raw.get(frequency)
    if entry is None:
        entry = raw.get("daily" if frequency == "D" else "weekly")
    return _parse_policy_config(frequency, entry)


def _safe_product_ref(product_id: Any) -> str:
    digest = hashlib.sha256(str(product_id).encode("utf-8")).hexdigest()[:16]
    return f"product_sha256:{digest}"


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _serialize_config(config: core.RobustV2PolicyConfig) -> dict[str, Any]:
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
        "evidence_present": config.evidence is not None,
    }


def _validate_forecast_output(
    values: Any,
    horizon: int,
    model_name: str,
) -> np.ndarray:
    array = np.asarray(values, dtype=float)
    if array.ndim != 1 or len(array) != horizon:
        raise ValueError(f"Forecast {model_name} tidak sesuai horizon.")
    if not np.isfinite(array).all():
        raise ValueError(f"Forecast {model_name} mengandung NaN/infinity.")
    if (array < 0).any():
        raise ValueError(f"Forecast {model_name} mengandung nilai negatif.")
    return array


def evaluate_shadow_candidates(
    values: Sequence[float],
    frequency: str,
    config: core.RobustV2PolicyConfig,
    *,
    forecast_runner: Callable = run_forecast_model,
) -> dict[str, Any]:
    """Evaluate canonical robust_v2 candidates on the current production window.

    Uses the same production history, candidate registry, horizon, and last two
    complete validation horizons. No persistence or served output is touched.
    """

    if frequency not in HORIZONS:
        raise ValueError(f"Frequency tidak didukung: {frequency}")
    if config.frequency != frequency:
        raise ValueError("policy_frequency_mismatch")

    diagnostics = core.compute_training_history_diagnostics(values)
    horizon = HORIZONS[frequency]
    min_train = core.MIN_TRAIN_POINTS[frequency]
    folds = core.MIN_VALIDATION_FOLDS
    required_points = min_train + folds * horizon
    if len(values) < required_points:
        reason = f"insufficient_history:{len(values)}<{required_points}"
        selection = core.RobustSelectionResult(
            selected_model="naive",
            selection_reason="insufficient_history",
            fallback_applied=True,
            fallback_reason=reason,
            policy_mode=core.POLICY_MODE_ROBUST_V2,
            policy_version=ROBUST_V2_EVALUATION_VERSION,
            assessments=(),
        )
        return {
            "selection": selection,
            "evaluations": (),
            "candidate_failures": (),
            "training_diagnostics": diagnostics,
            "status_reason": reason,
        }

    fold_specs = core.build_last_complete_horizon_folds(
        len(values),
        horizon=horizon,
        folds=folds,
        min_train_points=min_train,
    )
    numeric_values = np.asarray(values, dtype=float)
    candidate_names = core.production_candidates(frequency, len(values))
    evaluations: list[core.RobustCandidateEvaluation] = []
    candidate_failures: list[dict[str, str]] = []
    for model_name in candidate_names:
        observations: list[core.ForecastObservation] = []
        try:
            for fold in fold_specs:
                predicted = _validate_forecast_output(
                    forecast_runner(
                        model_name,
                        numeric_values[:fold.train_end],
                        horizon,
                        frequency,
                    ),
                    horizon,
                    model_name,
                )
                actual = numeric_values[fold.test_start:fold.test_end]
                for step, (actual_value, predicted_value) in enumerate(
                    zip(actual, predicted),
                    start=1,
                ):
                    observations.append(
                        core.ForecastObservation(
                            actual=float(actual_value),
                            predicted=float(predicted_value),
                            fold_index=fold.fold_index,
                            horizon_step=step,
                        )
                    )
            evaluations.append(
                core.build_candidate_robust_evaluation(model_name, observations)
            )
        except Exception as exc:
            candidate_failures.append(
                {
                    "model_name": model_name,
                    "error_category": type(exc).__name__,
                }
            )

    selection = core.select_robust_v2_candidate(
        evaluations,
        training_diagnostics=diagnostics,
        config=config,
    )
    return {
        "selection": selection,
        "evaluations": tuple(evaluations),
        "candidate_failures": tuple(candidate_failures),
        "training_diagnostics": diagnostics,
        "status_reason": None,
    }


def _selection_is_insufficient_evidence(
    selection: core.RobustSelectionResult,
) -> bool:
    if not selection.fallback_applied:
        return False
    if any(
        status == "insufficient_evidence"
        for assessment in selection.assessments
        for status in (
            assessment.eligibility.status,
            assessment.stability.status,
            assessment.bias_risk.status,
        )
    ):
        return True
    fallback_reason = selection.fallback_reason or ""
    if selection.selection_reason.startswith("insufficient_history"):
        return True
    return any(token in fallback_reason for token in _INSUFFICIENT_EVIDENCE_TOKENS)


def _bias_summary(diagnostics: core.BiasDiagnostics) -> dict[str, Any]:
    return {
        "mean_bias": diagnostics.mean_bias,
        "absolute_bias": diagnostics.absolute_bias,
        "demand_scale": diagnostics.demand_scale,
        "bias_relative_to_scale": diagnostics.bias_relative_to_scale,
        "n_observations": diagnostics.n_observations,
        "n_folds": diagnostics.n_folds,
        "bias_by_fold": [
            {"fold_index": index, "bias": value}
            for index, value in diagnostics.bias_by_fold
        ],
        "bias_by_horizon_step": [
            {"horizon_step": step, "bias": value}
            for step, value in diagnostics.bias_by_horizon_step
        ],
    }


def _assessment_records(
    selection: core.RobustSelectionResult,
    evaluations: Sequence[core.RobustCandidateEvaluation],
) -> list[dict[str, Any]]:
    by_name = {evaluation.model_name: evaluation for evaluation in evaluations}
    records: list[dict[str, Any]] = []
    for assessment in selection.assessments:
        evaluation = by_name.get(assessment.model_name)
        records.append(
            {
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
                    _bias_summary(evaluation.bias) if evaluation is not None else None
                ),
            }
        )
    return records


def _emit_record(record: dict[str, Any], *, failed: bool = False) -> None:
    try:
        message = json.dumps(
            record,
            sort_keys=True,
            ensure_ascii=False,
            default=str,
        )
        if failed:
            logger.warning("forecast_shadow_evaluation=%s", message)
        else:
            logger.info("forecast_shadow_evaluation=%s", message)
    except Exception:
        # Logging must never interfere with the production forecast path.
        pass


def run_shadow_evaluation(
    *,
    product_id: Any,
    frequency: str,
    values: Sequence[float],
    production_policy_version: str,
    production_selected_model: str,
    production_strategy: str,
    production_selection_reason: str | None = None,
    production_fallback_required: bool | None = None,
    production_evaluation_status: str | None = None,
    environ: Mapping[str, str] | None = None,
    forecast_runner: Callable | None = None,
    configs: Mapping[str, core.RobustV2PolicyConfig] | None = None,
    correlation_id: str | None = None,
) -> dict[str, Any]:
    """Run isolated opt-in shadow evaluation and emit one structured log record."""

    started = time.perf_counter()
    timestamp = _utc_now()
    run_id = correlation_id or uuid.uuid4().hex
    record: dict[str, Any] = {
        "event": "forecasting_v2_shadow_evaluation",
        "timestamp": timestamp,
        "correlation_id": run_id,
        "product_ref": _safe_product_ref(product_id),
        "frequency": frequency,
        "production_policy_mode": core.POLICY_MODE_LEGACY_PRODUCTION,
        "production_policy_version": production_policy_version,
        "production_selected_model": production_selected_model,
        "production_strategy": production_strategy,
        "production_selection_reason": production_selection_reason,
        "production_fallback_required": production_fallback_required,
        "production_evaluation_status": production_evaluation_status,
        "shadow_policy_mode": core.POLICY_MODE_ROBUST_V2,
        "shadow_policy_version": ROBUST_V2_EVALUATION_VERSION,
        "shadow_status": "skipped",
        "shadow_selected_model": None,
        "shadow_selection_reason": None,
        "shadow_fallback_applied": None,
        "shadow_fallback_reason": None,
        "shadow_policy_config": None,
        "shadow_training_diagnostics": None,
        "assessments": [],
        "candidate_failures": [],
        "error_category": None,
        "error_type": None,
        "duration_ms": None,
    }

    enabled, flag_reason = shadow_flag_state(environ)
    if not enabled:
        record["shadow_status"] = "skipped"
        record["shadow_selection_reason"] = flag_reason
        record["duration_ms"] = round((time.perf_counter() - started) * 1000.0, 3)
        _emit_record(record)
        return record

    config = None
    try:
        if configs is not None:
            config = configs[frequency]
            if config.frequency != frequency:
                raise ValueError("policy_frequency_mismatch")
        else:
            config = load_shadow_policy_config(frequency, environ=environ)
        record["shadow_policy_config"] = _serialize_config(config)
        runner = forecast_runner or run_forecast_model
        evaluation = evaluate_shadow_candidates(
            values,
            frequency,
            config,
            forecast_runner=runner,
        )
        selection = evaluation["selection"]
        evaluations = evaluation["evaluations"]
        failures = evaluation["candidate_failures"]
        diagnostics = evaluation["training_diagnostics"]

        record["shadow_selected_model"] = selection.selected_model
        record["shadow_selection_reason"] = selection.selection_reason
        record["shadow_fallback_applied"] = selection.fallback_applied
        record["shadow_fallback_reason"] = selection.fallback_reason
        record["assessments"] = _assessment_records(selection, evaluations)
        record["candidate_failures"] = list(failures)
        record["shadow_training_diagnostics"] = {
            "n_observations": diagnostics.n_observations,
            "positive_demand_events": diagnostics.positive_demand_events,
            "zero_demand_periods": diagnostics.zero_demand_periods,
            "adi": diagnostics.adi,
            "cv2": diagnostics.cv2,
            "demand_pattern": diagnostics.demand_pattern,
        }

        if not evaluations and failures:
            record["shadow_status"] = "failed"
            record["error_category"] = "all_candidate_models_failed"
        elif _selection_is_insufficient_evidence(selection):
            record["shadow_status"] = "insufficient_evidence"
        else:
            record["shadow_status"] = "completed"
    except Exception as exc:
        record["shadow_status"] = "failed"
        record["shadow_selected_model"] = None
        record["error_category"] = (
            "configuration_error"
            if record["shadow_policy_config"] is None
            else "evaluation_exception"
        )
        record["error_type"] = type(exc).__name__

    duration_ms = round((time.perf_counter() - started) * 1000.0, 3)
    if not math.isfinite(duration_ms):
        duration_ms = None
    record["duration_ms"] = duration_ms
    _emit_record(record, failed=record["shadow_status"] == "failed")
    return record
