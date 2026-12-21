"""Pure canonical selection contracts shared by forecasting adapters.

This module intentionally has no database, API, persistence, or
``forecast_service`` imports. Adapters load data, invoke these pure functions,
and persist results themselves.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Mapping, Sequence

import numpy as np

from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    ROBUST_V2_EVALUATION_VERSION,
    STATIC_REGISTRY_EVALUATION_VERSION,
)

POLICY_MODE_LEGACY_PHASE36 = "legacy_phase36"
POLICY_MODE_LEGACY_PRODUCTION = "legacy_production"
POLICY_MODE_ROBUST_V2 = "robust_v2"
SUPPORTED_POLICY_MODES = frozenset(
    {
        POLICY_MODE_LEGACY_PHASE36,
        POLICY_MODE_LEGACY_PRODUCTION,
        POLICY_MODE_ROBUST_V2,
    }
)
LEGACY_PHASE36_EVALUATION_VERSION = "legacy_phase36"
PRODUCTION_DEFAULT_POLICY_MODE = POLICY_MODE_LEGACY_PRODUCTION

MIN_TRAIN_POINTS = {"D": 21, "W": 8}
MIN_VALIDATION_FOLDS = 2

BASE_PRODUCTION_CANDIDATES = (
    "naive",
    "sma",
    "wma",
    "ses",
    "holt",
    "croston",
    "sba",
    "tsb",
)
DAILY_PRODUCTION_EXTENSIONS = ("holt_winters_7", "sarima_7")
DAILY_EXTENSION_MIN_POINTS = 35
ARIMA_CANDIDATE = "arima"
ARIMA_MIN_POINTS = 50

PHASE36_DAILY_CANDIDATES = (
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
)
PHASE36_WEEKLY_CANDIDATES = (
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
)


@dataclass(frozen=True)
class ModelEvaluation:
    model_name: str
    mae: float
    rmse: float
    wape: float | None
    n_predictions: int
    folds: int
    # Per-fold MAE is audit-only diagnostics and does not affect ranking.
    # Empty keeps compatibility with offline fixtures that only carry pooled metrics.
    fold_mae: tuple[float, ...] = ()


@dataclass(frozen=True)
class ValidationFold:
    fold_index: int
    train_end: int
    test_start: int
    test_end: int


@dataclass(frozen=True)
class PolicyMetadata:
    mode: str
    evaluation_version: str
    production_default: bool


@dataclass(frozen=True)
class CandidateSelectionDecision:
    model_name: str | None
    selection_reason: str
    fallback_applied: bool
    selected_metrics: Mapping[str, Any] | None


@dataclass(frozen=True)
class CandidateSpec:
    name: str
    frequencies: tuple[str, ...]
    minimum_points: int = 0
    production_adaptive: bool = True


CANDIDATE_SPECS = {
    "naive": CandidateSpec("naive", ("D", "W")),
    "sma": CandidateSpec("sma", ("D", "W")),
    "wma": CandidateSpec("wma", ("D", "W")),
    "ses": CandidateSpec("ses", ("D", "W")),
    "holt": CandidateSpec("holt", ("D", "W")),
    "holt_winters_7": CandidateSpec(
        "holt_winters_7", ("D",), DAILY_EXTENSION_MIN_POINTS
    ),
    "sarima_7": CandidateSpec(
        "sarima_7", ("D",), DAILY_EXTENSION_MIN_POINTS
    ),
    "arima": CandidateSpec("arima", ("D", "W"), ARIMA_MIN_POINTS),
    "croston": CandidateSpec("croston", ("D", "W")),
    "sba": CandidateSpec("sba", ("D", "W")),
    "tsb": CandidateSpec("tsb", ("D", "W")),
    "prophet": CandidateSpec(
        "prophet", ("D", "W"), production_adaptive=False
    ),
}


def resolve_policy_metadata(policy_mode: str) -> PolicyMetadata:
    if policy_mode == POLICY_MODE_LEGACY_PHASE36:
        return PolicyMetadata(
            mode=policy_mode,
            evaluation_version=LEGACY_PHASE36_EVALUATION_VERSION,
            production_default=False,
        )
    if policy_mode == POLICY_MODE_LEGACY_PRODUCTION:
        return PolicyMetadata(
            mode=policy_mode,
            evaluation_version=ADAPTIVE_EVALUATION_VERSION,
            production_default=True,
        )
    if policy_mode == POLICY_MODE_ROBUST_V2:
        return PolicyMetadata(
            mode=policy_mode,
            evaluation_version=ROBUST_V2_EVALUATION_VERSION,
            production_default=False,
        )
    raise ValueError(f"Policy mode tidak didukung: {policy_mode}")


def validate_policy_mode(policy_mode: str) -> str:
    if policy_mode not in SUPPORTED_POLICY_MODES:
        raise ValueError(f"Policy mode tidak didukung: {policy_mode}")
    resolve_policy_metadata(policy_mode)
    return policy_mode


def production_candidates(frequency: str, n_points: int) -> list[str]:
    if frequency not in {"D", "W"}:
        raise ValueError("Frequency harus D atau W.")
    candidates = list(BASE_PRODUCTION_CANDIDATES)
    if frequency == "D" and n_points >= DAILY_EXTENSION_MIN_POINTS:
        candidates.extend(DAILY_PRODUCTION_EXTENSIONS)
    if n_points >= ARIMA_MIN_POINTS:
        candidates.append(ARIMA_CANDIDATE)
    return candidates


def phase36_candidates(frequency: str) -> list[str]:
    normalized = {
        "d": "D",
        "w": "W",
        "daily": "D",
        "weekly": "W",
    }.get(str(frequency).strip().lower() if isinstance(frequency, str) else "")
    if normalized == "D":
        return list(PHASE36_DAILY_CANDIDATES)
    if normalized == "W":
        return list(PHASE36_WEEKLY_CANDIDATES)
    raise ValueError(f"Frequency tidak didukung: {frequency}")


def build_last_complete_horizon_folds(
    n_points: int,
    *,
    horizon: int,
    folds: int,
    min_train_points: int,
) -> tuple[ValidationFold, ...]:
    if (
        not isinstance(horizon, int)
        or isinstance(horizon, bool)
        or horizon < 1
    ):
        raise ValueError("horizon harus integer >= 1.")
    if not isinstance(folds, int) or isinstance(folds, bool) or folds < 1:
        raise ValueError("folds harus integer >= 1.")
    first_validation_start = n_points - folds * horizon
    if first_validation_start < min_train_points:
        raise ValueError("Data belum mencukupi untuk walk-forward validation.")
    result = []
    for fold_index in range(folds):
        train_end = first_validation_start + fold_index * horizon
        test_start = train_end
        test_end = test_start + horizon
        result.append(
            ValidationFold(
                fold_index=fold_index,
                train_end=train_end,
                test_start=test_start,
                test_end=test_end,
            )
        )
    return tuple(result)


def calculate_metrics(actual, predicted) -> tuple[float, float, float | None]:
    y_true = np.asarray(actual, dtype=float)
    y_pred = np.asarray(predicted, dtype=float)
    if (
        y_true.ndim != 1
        or y_pred.ndim != 1
        or len(y_true) != len(y_pred)
        or not len(y_true)
    ):
        raise ValueError(
            "Actual dan predicted harus array 1D dengan panjang sama dan tidak kosong."
        )
    if not np.isfinite(y_true).all() or not np.isfinite(y_pred).all():
        raise ValueError("Data evaluasi mengandung NaN atau infinity.")
    errors = y_true - y_pred
    mae = float(np.mean(np.abs(errors)))
    rmse = float(np.sqrt(np.mean(np.square(errors))))
    denominator = float(np.sum(np.abs(y_true)))
    wape = (
        float(np.sum(np.abs(errors)) / denominator * 100.0)
        if denominator > 0
        else None
    )
    return mae, rmse, wape


def rank_production_evaluations(
    evaluations: Iterable[ModelEvaluation],
) -> tuple[list[ModelEvaluation], str]:
    results = list(evaluations)
    if any(
        item.wape is not None and math.isfinite(item.wape)
        for item in results
    ):
        results.sort(
            key=lambda item: (
                item.wape if item.wape is not None else float("inf"),
                item.mae,
                item.rmse,
                item.model_name,
            )
        )
        return results, "lowest_walk_forward_wape_then_mae_rmse"
    results.sort(key=lambda item: (item.mae, item.rmse, item.model_name))
    return results, "wape_undefined_selected_by_mae_then_rmse"


def _phase36_metric_sort_key(row: Mapping[str, Any]) -> tuple:
    numeric_keys = []
    for column in ("mae", "rmse", "wape"):
        value = row.get(column)
        try:
            numeric = float(value)
        except (TypeError, ValueError):
            numeric = math.nan
        if math.isnan(numeric):
            numeric_keys.append((1, 0.0))
        else:
            numeric_keys.append((0, numeric))
    return (*numeric_keys, str(row.get("model", "")))


def select_phase36_candidate(
    rows: Sequence[Mapping[str, Any]],
    naive_model: str = "naive",
) -> CandidateSelectionDecision:
    normalized_rows = [dict(row) for row in rows]
    if not normalized_rows:
        raise ValueError("Metric rows tidak boleh kosong.")
    ranked = sorted(normalized_rows, key=_phase36_metric_sort_key)
    best = ranked[0]
    naive_rows = [
        row for row in normalized_rows if row.get("model") == naive_model
    ]
    if not naive_rows:
        return CandidateSelectionDecision(
            model_name=None,
            selection_reason="naive_unavailable",
            fallback_applied=False,
            selected_metrics=None,
        )
    naive_row = naive_rows[0]
    best_model = str(best.get("model", "")).strip().lower()
    naive_name = str(naive_model).strip().lower()
    if best_model != naive_name and float(best["mae"]) >= float(naive_row["mae"]):
        return CandidateSelectionDecision(
            model_name=naive_row.get("model"),
            selection_reason="naive_baseline_fallback",
            fallback_applied=True,
            selected_metrics=naive_row,
        )
    return CandidateSelectionDecision(
        model_name=best.get("model"),
        selection_reason="best_validation_mae",
        fallback_applied=False,
        selected_metrics=best,
    )


def select_production_candidate(
    evaluations: Iterable[ModelEvaluation],
) -> tuple[ModelEvaluation | None, str]:
    results = list(evaluations)
    if not results:
        return None, "all_candidate_models_failed"
    ranked, reason = rank_production_evaluations(results)
    return ranked[0], reason


def select_candidate(
    policy_mode: str,
    evaluations: Iterable[ModelEvaluation],
    *,
    robust_v2_selector: Callable[
        [Sequence[ModelEvaluation]],
        tuple[ModelEvaluation | None, str],
    ]
    | None = None,
) -> tuple[ModelEvaluation | None, str]:
    """Dispatch selection through an explicit policy mode.

    ``robust_v2`` is shadow/evaluation-only in this phase: it requires an
    explicitly injected selector until its policy is approved. It is never the
    production default.
    """

    validate_policy_mode(policy_mode)
    if policy_mode == POLICY_MODE_LEGACY_PRODUCTION:
        return select_production_candidate(evaluations)
    if policy_mode == POLICY_MODE_ROBUST_V2:
        if robust_v2_selector is None:
            raise ValueError(
                "robust_v2 requires an explicit shadow/evaluation selector configuration."
            )
        return robust_v2_selector(tuple(evaluations))
    raise ValueError(
        "legacy_phase36 selection uses Phase 36 metric rows; "
        "call select_phase36_candidate directly."
    )


# ---------------------------------------------------------------------------
# Phase 2 robust_v2 SBA eligibility, bias diagnostics, and selection safeguards.
# These contracts are pure and are not used by legacy_phase36 or
# legacy_production. No numeric thresholds are approved as defaults here.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ForecastObservation:
    actual: float
    predicted: float
    fold_index: int
    horizon_step: int | None = None


@dataclass(frozen=True)
class BiasDiagnostics:
    mean_bias: float | None
    absolute_bias: float | None
    demand_scale: float | None
    bias_relative_to_scale: float | None
    n_observations: int
    n_folds: int
    bias_by_fold: tuple[tuple[int, float], ...]
    observations_by_fold: tuple[tuple[int, int], ...]
    bias_by_horizon_step: tuple[tuple[int, float], ...]
    observations_by_horizon_step: tuple[tuple[int, int], ...]


@dataclass(frozen=True)
class FoldMetrics:
    fold_index: int
    mae: float
    rmse: float
    wape: float | None
    bias: float
    n_predictions: int


@dataclass(frozen=True)
class RobustCandidateEvaluation:
    model_name: str
    mae: float
    rmse: float
    wape: float | None
    n_predictions: int
    n_folds: int
    folds: tuple[FoldMetrics, ...]
    bias: BiasDiagnostics


@dataclass(frozen=True)
class TrainingHistoryDiagnostics:
    n_observations: int
    positive_demand_events: int
    zero_demand_periods: int
    adi: float | None
    cv2: float | None
    demand_pattern: str


@dataclass(frozen=True)
class ThresholdEvidence:
    source_data: str
    sample_products: int
    validation_folds: int
    false_exclusion_count: int
    fallback_impact: str


@dataclass(frozen=True)
class RobustV2PolicyConfig:
    """Explicit robust_v2 policy thresholds.

    No thresholds are approved by default. All fields default to ``None`` so
    callers must supply validation-only evidence before any gate can become
    active. Production never uses this config during transition.
    """

    frequency: str
    sba_min_history_observations: int | None = None
    sba_min_positive_demand_events: int | None = None
    sba_allowed_demand_patterns: tuple[str, ...] | None = None
    sba_min_complete_folds: int | None = None
    min_fold_improvement_fraction: float | None = None
    min_mean_relative_improvement: float | None = None
    max_positive_bias_relative_to_scale: float | None = None
    max_positive_bias_excess_vs_naive: float | None = None
    evidence: ThresholdEvidence | None = None

    def __post_init__(self) -> None:
        if self.frequency not in {"D", "W"}:
            raise ValueError("Frequency harus D atau W.")
        numeric_fields = (
            "sba_min_history_observations",
            "sba_min_positive_demand_events",
            "sba_min_complete_folds",
            "min_fold_improvement_fraction",
            "min_mean_relative_improvement",
            "max_positive_bias_relative_to_scale",
            "max_positive_bias_excess_vs_naive",
        )
        for field_name in numeric_fields:
            value = getattr(self, field_name)
            if value is not None and (
                isinstance(value, bool)
                or not isinstance(value, (int, float))
                or value < 0
            ):
                raise ValueError(f"{field_name} harus numerik non-negatif atau None.")
        if self.sba_allowed_demand_patterns is not None and not isinstance(
            self.sba_allowed_demand_patterns, tuple
        ):
            raise ValueError("sba_allowed_demand_patterns harus tuple atau None.")


@dataclass(frozen=True)
class EligibilityDecision:
    model_name: str
    eligible: bool
    status: str
    reasons: tuple[str, ...]


@dataclass(frozen=True)
class BiasRiskAssessment:
    model_name: str
    status: str
    persistent_positive_bias: bool | None
    candidate_mean_bias: float | None
    naive_mean_bias: float | None
    bias_excess_vs_naive: float | None
    candidate_bias_relative_to_scale: float | None
    naive_bias_relative_to_scale: float | None
    relative_bias_excess_vs_naive: float | None
    n_observations: int
    n_folds: int
    reasons: tuple[str, ...]


@dataclass(frozen=True)
class StabilityAssessment:
    model_name: str
    status: str
    folds_compared: int
    improved_folds: int
    tied_folds: int
    worse_folds: int
    improvement_fraction: float | None
    mean_relative_improvement: float | None
    reasons: tuple[str, ...]


@dataclass(frozen=True)
class RobustCandidateAssessment:
    model_name: str
    eligibility: EligibilityDecision
    stability: StabilityAssessment
    bias_risk: BiasRiskAssessment
    rejection_reasons: tuple[str, ...]

    @property
    def eligible_for_selection(self) -> bool:
        return (
            self.eligibility.eligible
            and self.stability.status == "ok"
            and self.bias_risk.status == "ok"
        )


@dataclass(frozen=True)
class RobustSelectionResult:
    selected_model: str
    selection_reason: str
    fallback_applied: bool
    fallback_reason: str | None
    policy_mode: str
    policy_version: str
    assessments: tuple[RobustCandidateAssessment, ...]


def _validate_nonnegative_values(values, label: str) -> np.ndarray:
    array = np.asarray(values, dtype=float)
    if array.ndim != 1 or not len(array):
        raise ValueError(f"{label} harus array 1D yang tidak kosong.")
    if not np.isfinite(array).all() or (array < 0).any():
        raise ValueError(f"{label} harus finite dan non-negatif.")
    return array


def compute_training_history_diagnostics(history) -> TrainingHistoryDiagnostics:
    """Compute training-only ADI/CV2 and positive-demand counts/per pattern.

    Uses the same conventional Syntetos-Boylan thresholds as the existing
    intermittency helper: ADI < 1.32 and CV2 < 0.49 is smooth; ADI >= 1.32
    and CV2 < 0.49 is intermittent; ADI < 1.32 and CV2 >= 0.49 is erratic;
    otherwise lumpy. Diagnostics use only the supplied training history.
    """

    values = _validate_nonnegative_values(history, "training history")
    positive = values[values > 0]
    positive_count = int(len(positive))
    zero_count = int(len(values) - positive_count)
    if positive_count == 0:
        return TrainingHistoryDiagnostics(
            n_observations=int(len(values)),
            positive_demand_events=0,
            zero_demand_periods=zero_count,
            adi=None,
            cv2=None,
            demand_pattern="no_demand",
        )
    adi = float(len(values) / positive_count)
    mean_positive = float(np.mean(positive))
    cv2 = (
        float((np.std(positive, ddof=0) / mean_positive) ** 2)
        if mean_positive > 0
        else None
    )
    if cv2 is None:
        pattern = "unknown"
    elif adi < 1.32 and cv2 < 0.49:
        pattern = "smooth"
    elif adi >= 1.32 and cv2 < 0.49:
        pattern = "intermittent"
    elif adi < 1.32 and cv2 >= 0.49:
        pattern = "erratic"
    else:
        pattern = "lumpy"
    return TrainingHistoryDiagnostics(
        n_observations=int(len(values)),
        positive_demand_events=positive_count,
        zero_demand_periods=zero_count,
        adi=adi,
        cv2=cv2,
        demand_pattern=pattern,
    )


def _validate_observations(
    observations: Sequence[ForecastObservation],
) -> list[ForecastObservation]:
    normalized: list[ForecastObservation] = []
    for index, observation in enumerate(observations):
        if not isinstance(observation, ForecastObservation):
            raise ValueError(f"observation[{index}] harus ForecastObservation.")
        if isinstance(observation.actual, bool) or isinstance(observation.predicted, bool):
            raise ValueError(f"observation[{index}] actual/predicted harus numerik.")
        actual = float(observation.actual)
        predicted = float(observation.predicted)
        if not math.isfinite(actual) or not math.isfinite(predicted):
            raise ValueError(f"observation[{index}] harus finite.")
        if actual < 0 or predicted < 0:
            raise ValueError(f"observation[{index}] harus non-negatif.")
        if isinstance(observation.fold_index, bool) or not isinstance(
            observation.fold_index, int
        ):
            raise ValueError(f"observation[{index}] fold_index harus integer.")
        if observation.horizon_step is not None and (
            isinstance(observation.horizon_step, bool)
            or not isinstance(observation.horizon_step, int)
            or observation.horizon_step < 1
        ):
            raise ValueError(f"observation[{index}] horizon_step tidak valid.")
        normalized.append(
            ForecastObservation(
                actual=actual,
                predicted=predicted,
                fold_index=observation.fold_index,
                horizon_step=observation.horizon_step,
            )
        )
    return normalized


def compute_bias_diagnostics(
    observations: Sequence[ForecastObservation],
) -> BiasDiagnostics:
    """Compute bias = mean(predicted - actual) and scale/fold/step diagnostics."""

    normalized = _validate_observations(observations)
    if not normalized:
        return BiasDiagnostics(
            mean_bias=None,
            absolute_bias=None,
            demand_scale=None,
            bias_relative_to_scale=None,
            n_observations=0,
            n_folds=0,
            bias_by_fold=(),
            observations_by_fold=(),
            bias_by_horizon_step=(),
            observations_by_horizon_step=(),
        )
    actual = np.asarray([item.actual for item in normalized], dtype=float)
    predicted = np.asarray([item.predicted for item in normalized], dtype=float)
    errors = predicted - actual
    mean_bias = float(np.mean(errors))
    demand_scale = float(np.mean(actual))
    bias_by_fold = []
    counts_by_fold = []
    folds = sorted({item.fold_index for item in normalized})
    for fold_index in folds:
        indices = [
            index for index, item in enumerate(normalized)
            if item.fold_index == fold_index
        ]
        bias_by_fold.append(
            (fold_index, float(np.mean(errors[indices])))
        )
        counts_by_fold.append((fold_index, len(indices)))
    steps = sorted(
        {
            item.horizon_step
            for item in normalized
            if item.horizon_step is not None
        }
    )
    bias_by_step = []
    counts_by_step = []
    for step in steps:
        indices = [
            index for index, item in enumerate(normalized)
            if item.horizon_step == step
        ]
        bias_by_step.append((step, float(np.mean(errors[indices]))))
        counts_by_step.append((step, len(indices)))
    return BiasDiagnostics(
        mean_bias=mean_bias,
        absolute_bias=abs(mean_bias),
        demand_scale=demand_scale,
        bias_relative_to_scale=(
            float(mean_bias / demand_scale) if demand_scale > 0 else None
        ),
        n_observations=len(normalized),
        n_folds=len(folds),
        bias_by_fold=tuple(bias_by_fold),
        observations_by_fold=tuple(counts_by_fold),
        bias_by_horizon_step=tuple(bias_by_step),
        observations_by_horizon_step=tuple(counts_by_step),
    )


def build_candidate_robust_evaluation(
    model_name: str,
    observations: Sequence[ForecastObservation],
) -> RobustCandidateEvaluation:
    normalized = _validate_observations(observations)
    if not normalized:
        raise ValueError("Observations tidak boleh kosong.")
    actual_all = np.asarray([item.actual for item in normalized], dtype=float)
    predicted_all = np.asarray([item.predicted for item in normalized], dtype=float)
    mae_all, rmse_all, wape_all = calculate_metrics(actual_all, predicted_all)
    fold_indices = sorted({item.fold_index for item in normalized})
    folds = []
    for fold_index in fold_indices:
        fold_observations = [
            item for item in normalized if item.fold_index == fold_index
        ]
        fold_actual = np.asarray(
            [item.actual for item in fold_observations], dtype=float
        )
        fold_predicted = np.asarray(
            [item.predicted for item in fold_observations], dtype=float
        )
        fold_mae, fold_rmse, fold_wape = calculate_metrics(
            fold_actual, fold_predicted
        )
        folds.append(
            FoldMetrics(
                fold_index=fold_index,
                mae=fold_mae,
                rmse=fold_rmse,
                wape=fold_wape,
                bias=float(np.mean(fold_predicted - fold_actual)),
                n_predictions=len(fold_observations),
            )
        )
    return RobustCandidateEvaluation(
        model_name=str(model_name),
        mae=mae_all,
        rmse=rmse_all,
        wape=wape_all,
        n_predictions=len(normalized),
        n_folds=len(folds),
        folds=tuple(folds),
        bias=compute_bias_diagnostics(normalized),
    )


def _threshold_evidence_complete(evidence: ThresholdEvidence | None) -> bool:
    if not isinstance(evidence, ThresholdEvidence):
        return False
    if not isinstance(evidence.source_data, str) or not evidence.source_data.strip():
        return False
    if not isinstance(evidence.fallback_impact, str) or not evidence.fallback_impact.strip():
        return False
    return (
        isinstance(evidence.sample_products, int)
        and not isinstance(evidence.sample_products, bool)
        and evidence.sample_products >= 1
        and isinstance(evidence.validation_folds, int)
        and not isinstance(evidence.validation_folds, bool)
        and evidence.validation_folds >= 1
        and isinstance(evidence.false_exclusion_count, int)
        and not isinstance(evidence.false_exclusion_count, bool)
        and evidence.false_exclusion_count >= 0
    )


def _missing_threshold_fields(
    config: RobustV2PolicyConfig,
    fields: Sequence[str],
) -> tuple[str, ...]:
    return tuple(field for field in fields if getattr(config, field) is None)


def evaluate_sba_eligibility(
    *,
    frequency: str,
    training_diagnostics: TrainingHistoryDiagnostics | None,
    complete_folds: int,
    config: RobustV2PolicyConfig,
) -> EligibilityDecision:
    """Evaluate SBA eligibility using explicit validation-backed thresholds.

    Missing thresholds/evidence or missing diagnostics never silently become
    eligible/ineligible gates: they return ``insufficient_evidence``.
    """

    if frequency not in {"D", "W"}:
        raise ValueError("Frequency harus D atau W.")
    reasons: list[str] = []
    if config.frequency != frequency:
        reasons.append("policy_frequency_mismatch")
    required_fields = (
        "sba_min_history_observations",
        "sba_min_positive_demand_events",
        "sba_allowed_demand_patterns",
        "sba_min_complete_folds",
    )
    for field_name in _missing_threshold_fields(config, required_fields):
        reasons.append(f"sba_policy_threshold_missing:{field_name}")
    if (
        config.sba_allowed_demand_patterns is not None
        and len(config.sba_allowed_demand_patterns) == 0
    ):
        reasons.append("sba_policy_threshold_missing:sba_allowed_demand_patterns")
    if not _threshold_evidence_complete(config.evidence):
        reasons.append("threshold_evidence_missing")
    if training_diagnostics is None:
        reasons.append("training_diagnostics_missing")
    if reasons:
        return EligibilityDecision(
            model_name="sba",
            eligible=False,
            status="insufficient_evidence",
            reasons=tuple(reasons),
        )

    assert training_diagnostics is not None
    if training_diagnostics.n_observations < config.sba_min_history_observations:
        reasons.append(
            "sba_history_too_short:"
            f"{training_diagnostics.n_observations}<{config.sba_min_history_observations}"
        )
    if (
        training_diagnostics.positive_demand_events
        < config.sba_min_positive_demand_events
    ):
        reasons.append(
            "sba_positive_demand_events_insufficient:"
            f"{training_diagnostics.positive_demand_events}"
            f"<{config.sba_min_positive_demand_events}"
        )
    if (
        training_diagnostics.demand_pattern
        not in config.sba_allowed_demand_patterns
    ):
        reasons.append(
            "sba_demand_pattern_not_allowed:"
            f"{training_diagnostics.demand_pattern}"
        )
    if complete_folds < config.sba_min_complete_folds:
        reasons.append(
            "sba_complete_folds_insufficient:"
            f"{complete_folds}<{config.sba_min_complete_folds}"
        )
    if reasons:
        return EligibilityDecision(
            model_name="sba",
            eligible=False,
            status="ineligible",
            reasons=tuple(reasons),
        )
    return EligibilityDecision(
        model_name="sba",
        eligible=True,
        status="eligible",
        reasons=(),
    )


def evaluate_candidate_eligibility(
    *,
    model_name: str,
    frequency: str,
    training_diagnostics: TrainingHistoryDiagnostics | None,
    complete_folds: int,
    config: RobustV2PolicyConfig,
) -> EligibilityDecision:
    if str(model_name).strip().lower() == "sba":
        return evaluate_sba_eligibility(
            frequency=frequency,
            training_diagnostics=training_diagnostics,
            complete_folds=complete_folds,
            config=config,
        )
    return EligibilityDecision(
        model_name=str(model_name),
        eligible=True,
        status="eligible",
        reasons=(),
    )


def evaluate_bias_safeguard(
    candidate: RobustCandidateEvaluation,
    naive: RobustCandidateEvaluation,
    config: RobustV2PolicyConfig,
) -> BiasRiskAssessment:
    """Compare candidate bias against Naive and demand scale.

    Bias convention is consistently ``mean(predicted - actual)``. Thresholds
    are active only when both explicit fields and complete evidence metadata
    are supplied; otherwise the result is ``insufficient_evidence``.
    """

    reasons: list[str] = []
    for field_name in (
        "max_positive_bias_relative_to_scale",
        "max_positive_bias_excess_vs_naive",
    ):
        if getattr(config, field_name) is None:
            reasons.append(f"bias_policy_threshold_missing:{field_name}")
    if not _threshold_evidence_complete(config.evidence):
        reasons.append("threshold_evidence_missing")
    if (
        candidate.bias.mean_bias is None
        or naive.bias.mean_bias is None
        or candidate.bias.n_observations == 0
        or naive.bias.n_observations == 0
        or candidate.n_folds == 0
        or naive.n_folds == 0
    ):
        reasons.append("bias_diagnostics_missing")
    if reasons:
        return BiasRiskAssessment(
            model_name=candidate.model_name,
            status="insufficient_evidence",
            persistent_positive_bias=None,
            candidate_mean_bias=candidate.bias.mean_bias,
            naive_mean_bias=naive.bias.mean_bias,
            bias_excess_vs_naive=(
                candidate.bias.mean_bias - naive.bias.mean_bias
                if candidate.bias.mean_bias is not None
                and naive.bias.mean_bias is not None
                else None
            ),
            candidate_bias_relative_to_scale=candidate.bias.bias_relative_to_scale,
            naive_bias_relative_to_scale=naive.bias.bias_relative_to_scale,
            relative_bias_excess_vs_naive=(
                candidate.bias.bias_relative_to_scale
                - naive.bias.bias_relative_to_scale
                if candidate.bias.bias_relative_to_scale is not None
                and naive.bias.bias_relative_to_scale is not None
                else None
            ),
            n_observations=candidate.bias.n_observations,
            n_folds=candidate.bias.n_folds,
            reasons=tuple(reasons),
        )

    candidate_mean = float(candidate.bias.mean_bias)
    naive_mean = float(naive.bias.mean_bias)
    excess_vs_naive = candidate_mean - naive_mean
    candidate_relative = candidate.bias.bias_relative_to_scale
    naive_relative = naive.bias.bias_relative_to_scale
    relative_excess = (
        candidate_relative - naive_relative
        if candidate_relative is not None and naive_relative is not None
        else None
    )
    fold_biases = [value for _, value in candidate.bias.bias_by_fold]
    persistent_positive = (
        candidate_mean > 0
        and bool(fold_biases)
        and all(value > 0 for value in fold_biases)
    )
    risk_reasons: list[str] = []
    if (
        candidate_mean > 0
        and candidate_relative is not None
        and candidate_relative
        > float(config.max_positive_bias_relative_to_scale)
    ):
        risk_reasons.append("positive_bias_relative_to_scale")
    if (
        candidate_mean > 0
        and excess_vs_naive > float(config.max_positive_bias_excess_vs_naive)
    ):
        risk_reasons.append("positive_bias_excess_vs_naive")
    if persistent_positive and candidate_mean > naive_mean:
        risk_reasons.append("persistent_positive_bias")
    return BiasRiskAssessment(
        model_name=candidate.model_name,
        status="positive_bias_risk" if risk_reasons else "ok",
        persistent_positive_bias=persistent_positive,
        candidate_mean_bias=candidate_mean,
        naive_mean_bias=naive_mean,
        bias_excess_vs_naive=excess_vs_naive,
        candidate_bias_relative_to_scale=candidate_relative,
        naive_bias_relative_to_scale=naive_relative,
        relative_bias_excess_vs_naive=relative_excess,
        n_observations=candidate.bias.n_observations,
        n_folds=candidate.bias.n_folds,
        reasons=tuple(dict.fromkeys(risk_reasons)),
    )


def _fold_map(
    evaluation: RobustCandidateEvaluation,
) -> dict[int, FoldMetrics]:
    result: dict[int, FoldMetrics] = {}
    for fold in evaluation.folds:
        if fold.fold_index in result:
            raise ValueError(f"Duplicate fold_index: {fold.fold_index}")
        result[fold.fold_index] = fold
    return result


def evaluate_fold_stability(
    candidate: RobustCandidateEvaluation,
    naive: RobustCandidateEvaluation,
    config: RobustV2PolicyConfig,
) -> StabilityAssessment:
    reasons: list[str] = []
    for field_name in (
        "min_fold_improvement_fraction",
        "min_mean_relative_improvement",
    ):
        if getattr(config, field_name) is None:
            reasons.append(f"stability_policy_threshold_missing:{field_name}")
    if not _threshold_evidence_complete(config.evidence):
        reasons.append("threshold_evidence_missing")
    try:
        candidate_folds = _fold_map(candidate)
        naive_folds = _fold_map(naive)
    except ValueError:
        reasons.append("fold_diagnostics_invalid")
        candidate_folds = {}
        naive_folds = {}
    common_folds = sorted(set(candidate_folds) & set(naive_folds))
    if (
        not common_folds
        or set(candidate_folds) != set(naive_folds)
        or candidate.n_folds == 0
        or naive.n_folds == 0
    ):
        reasons.append("fold_diagnostics_missing")
    if reasons:
        return StabilityAssessment(
            model_name=candidate.model_name,
            status="insufficient_evidence",
            folds_compared=len(common_folds),
            improved_folds=0,
            tied_folds=0,
            worse_folds=0,
            improvement_fraction=None,
            mean_relative_improvement=None,
            reasons=tuple(reasons),
        )

    improved = tied = worse = 0
    relative_improvements: list[float] = []
    for fold_index in common_folds:
        candidate_mae = candidate_folds[fold_index].mae
        naive_mae = naive_folds[fold_index].mae
        if candidate_mae < naive_mae:
            improved += 1
        elif candidate_mae == naive_mae:
            tied += 1
        else:
            worse += 1
        if naive_mae > 0:
            relative_improvements.append((naive_mae - candidate_mae) / naive_mae)
        elif candidate_mae == 0:
            relative_improvements.append(0.0)
        else:
            relative_improvements.append(-math.inf)
    folds_compared = len(common_folds)
    improvement_fraction = improved / folds_compared
    mean_relative_improvement = float(np.mean(relative_improvements))
    if improvement_fraction < float(config.min_fold_improvement_fraction):
        reasons.append("fold_improvement_fraction_below_threshold")
    if mean_relative_improvement < float(config.min_mean_relative_improvement):
        reasons.append("mean_relative_improvement_below_threshold")
    return StabilityAssessment(
        model_name=candidate.model_name,
        status="unstable" if reasons else "ok",
        folds_compared=folds_compared,
        improved_folds=improved,
        tied_folds=tied,
        worse_folds=worse,
        improvement_fraction=improvement_fraction,
        mean_relative_improvement=mean_relative_improvement,
        reasons=tuple(reasons),
    )


def select_robust_v2_candidate(
    candidates: Sequence[RobustCandidateEvaluation],
    *,
    training_diagnostics: TrainingHistoryDiagnostics | None,
    config: RobustV2PolicyConfig,
    naive_model: str = "naive",
) -> RobustSelectionResult:
    """Apply robust_v2 eligibility, stability, and bias safeguards.

    Deterministic fallback is always Naive when evidence is missing/unstable,
    a candidate fails eligibility/bias safeguards, or no non-Naive candidate
    passes. Legacy ranking/fallback functions are never called from here.
    """

    candidate_by_name: dict[str, RobustCandidateEvaluation] = {}
    for candidate in candidates:
        if candidate.model_name in candidate_by_name:
            raise ValueError(f"Duplicate candidate model: {candidate.model_name}")
        candidate_by_name[candidate.model_name] = candidate
    naive = candidate_by_name.get(naive_model)
    assessment_list: list[RobustCandidateAssessment] = []
    for model_name in sorted(
        name for name in candidate_by_name if name != naive_model
    ):
        candidate = candidate_by_name[model_name]
        eligibility = evaluate_candidate_eligibility(
            model_name=model_name,
            frequency=config.frequency,
            training_diagnostics=training_diagnostics,
            complete_folds=candidate.n_folds,
            config=config,
        )
        if naive is None:
            stability = StabilityAssessment(
                model_name=model_name,
                status="insufficient_evidence",
                folds_compared=0,
                improved_folds=0,
                tied_folds=0,
                worse_folds=0,
                improvement_fraction=None,
                mean_relative_improvement=None,
                reasons=("naive_candidate_missing",),
            )
            bias_risk = BiasRiskAssessment(
                model_name=model_name,
                status="insufficient_evidence",
                persistent_positive_bias=None,
                candidate_mean_bias=candidate.bias.mean_bias,
                naive_mean_bias=None,
                bias_excess_vs_naive=None,
                candidate_bias_relative_to_scale=candidate.bias.bias_relative_to_scale,
                naive_bias_relative_to_scale=None,
                relative_bias_excess_vs_naive=None,
                n_observations=candidate.bias.n_observations,
                n_folds=candidate.bias.n_folds,
                reasons=("naive_candidate_missing",),
            )
        else:
            stability = evaluate_fold_stability(candidate, naive, config)
            bias_risk = evaluate_bias_safeguard(candidate, naive, config)
        rejection_reasons: list[str] = []
        if not eligibility.eligible:
            rejection_reasons.extend(eligibility.reasons)
        if stability.status != "ok":
            rejection_reasons.extend(stability.reasons)
        if bias_risk.status != "ok":
            rejection_reasons.extend(bias_risk.reasons)
        assessment_list.append(
            RobustCandidateAssessment(
                model_name=model_name,
                eligibility=eligibility,
                stability=stability,
                bias_risk=bias_risk,
                rejection_reasons=tuple(dict.fromkeys(rejection_reasons)),
            )
        )
    assessments = tuple(assessment_list)
    eligible_assessments = [
        assessment
        for assessment in assessments
        if assessment.eligible_for_selection
    ]
    if not eligible_assessments:
        if not assessments:
            fallback_reason = "no_candidate_evaluations"
        elif naive is None:
            fallback_reason = "naive_candidate_missing"
        else:
            reasons = sorted(
                {
                    reason
                    for assessment in assessments
                    for reason in assessment.rejection_reasons
                }
            )
            fallback_reason = "; ".join(reasons) or "insufficient_evidence"
        return RobustSelectionResult(
            selected_model=naive_model,
            selection_reason="naive_fallback_no_eligible_robust_candidate",
            fallback_applied=True,
            fallback_reason=fallback_reason,
            policy_mode=POLICY_MODE_ROBUST_V2,
            policy_version=ROBUST_V2_EVALUATION_VERSION,
            assessments=assessments,
        )
    best_assessment = sorted(
        eligible_assessments,
        key=lambda assessment: (
            candidate_by_name[assessment.model_name].mae,
            candidate_by_name[assessment.model_name].rmse,
            candidate_by_name[assessment.model_name].wape
            if candidate_by_name[assessment.model_name].wape is not None
            else math.inf,
            assessment.model_name,
        ),
    )[0]
    return RobustSelectionResult(
        selected_model=best_assessment.model_name,
        selection_reason="robust_v2_selected_after_safeguards",
        fallback_applied=False,
        fallback_reason=None,
        policy_mode=POLICY_MODE_ROBUST_V2,
        policy_version=ROBUST_V2_EVALUATION_VERSION,
        assessments=assessments,
    )
