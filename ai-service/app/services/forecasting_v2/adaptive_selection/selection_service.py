from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from app.services.forecasting_v2.adaptive_selection.evaluator import (
    AdaptiveSelectionResult,
    run_adaptive_evaluation,
)
from app.services.forecasting_v2.model_registry import (
    ModelSelection,
    WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE,
    get_daily_model,
    get_weekly_model,
)
from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    STATIC_REGISTRY_EVALUATION_VERSION,
)

RE_EVALUATION_DAYS = 30


@dataclass(frozen=True)
class SelectionResolution:
    selection: ModelSelection
    strategy: str
    fallback_required: bool
    evaluation_status: str
    selection_reason: str
    validation_mae: float | None
    validation_rmse: float | None
    validation_wape: float | None
    n_predictions: int
    evaluation_version: str
    evaluated_at: datetime | None
    decision_recorded_at: datetime | None
    candidate_diagnostics: tuple[dict, ...] = ()
    diagnostics_available: bool = False
    diagnostics_status: str = "unavailable"


def _get_static_selection(product_id: str, frequency: str) -> ModelSelection | None:
    if frequency == "W" and not WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE:
        return None
    try:
        if frequency == "D":
            return get_daily_model(product_id)
        if frequency == "W":
            return get_weekly_model(product_id)
        raise ValueError(f"Frequency tidak didukung: {frequency}")
    except (FileNotFoundError, ValueError):
        return None


def _load_saved_selection(db, product_id: str, frequency: str):
    return db.execute(text('''
        SELECT "selectedModel", "selectionReason", "validationMae",
               "validationRmse", "validationWape", "nPredictions",
               "evaluationStatus", "evaluationVersion", "dataPoints",
               "dataVersion", "evaluatedAt", "updatedAt", strategy
        FROM "ForecastModelSelection"
        WHERE "productId" = :product_id AND frequency = :frequency
        LIMIT 1
    '''), {"product_id": product_id, "frequency": frequency}).mappings().first()


def _date_iso(value) -> str:
    if hasattr(value, "date") and callable(value.date):
        return value.date().isoformat()
    return str(value)


def _data_fingerprint(history, dates=None) -> str:
    values = [float(value) for value in history]
    payload = {"values": values}
    if dates is not None:
        payload["dates"] = [_date_iso(value) for value in dates]
    serialized = json.dumps(payload, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def _should_reevaluate(
    saved,
    current_points: int,
    current_fingerprint: str | None = None,
) -> bool:
    if saved is None:
        return True
    if saved.get("strategy") != "adaptive_selection":
        return True
    if saved.get("evaluationVersion") != ADAPTIVE_EVALUATION_VERSION:
        return True

    saved_fingerprint = saved.get("dataVersion")
    if (
        saved_fingerprint is not None
        and current_fingerprint is not None
        and saved_fingerprint != current_fingerprint
    ):
        return True

    previous_points = int(saved["dataPoints"] or 0)
    added_threshold = max(8, int(previous_points * 0.20))
    evaluated_at = saved["evaluatedAt"]
    if evaluated_at and evaluated_at.tzinfo is None:
        evaluated_at = evaluated_at.replace(tzinfo=timezone.utc)
    age_expired = not evaluated_at or datetime.now(timezone.utc) - evaluated_at >= timedelta(days=RE_EVALUATION_DAYS)
    data_grew = current_points >= previous_points + added_threshold
    return data_grew or age_expired


def _persist_selection(
    db,
    product_id: str,
    frequency: str,
    *,
    model_name: str,
    selection_reason: str,
    strategy: str,
    validation_mae: float | None,
    validation_rmse: float | None,
    validation_wape: float | None,
    n_predictions: int,
    evaluation_status: str,
    evaluation_version: str,
    data_points: int,
    data_version: str | None,
    evaluated_at: datetime,
) -> None:
    db.execute(text('''
        INSERT INTO "ForecastModelSelection" (
            id, "productId", frequency, "selectedModel", "selectionReason",
            strategy, "validationMae", "validationRmse", "validationWape",
            "nPredictions", "evaluationStatus", "evaluationVersion",
            "dataPoints", "dataVersion", "evaluatedAt", "createdAt", "updatedAt"
        ) VALUES (
            gen_random_uuid()::text, :product_id, :frequency, :selected_model, :selection_reason,
            :strategy, :validation_mae, :validation_rmse, :validation_wape,
            :n_predictions, :evaluation_status, :evaluation_version, :data_points, :data_version,
            :evaluated_at, NOW(), NOW()
        )
        ON CONFLICT ("productId", frequency) DO UPDATE SET
            "selectedModel" = EXCLUDED."selectedModel",
            "selectionReason" = EXCLUDED."selectionReason",
            strategy = EXCLUDED.strategy,
            "validationMae" = EXCLUDED."validationMae",
            "validationRmse" = EXCLUDED."validationRmse",
            "validationWape" = EXCLUDED."validationWape",
            "nPredictions" = EXCLUDED."nPredictions",
            "evaluationStatus" = EXCLUDED."evaluationStatus",
            "evaluationVersion" = EXCLUDED."evaluationVersion",
            "dataPoints" = EXCLUDED."dataPoints",
            "dataVersion" = EXCLUDED."dataVersion",
            "evaluatedAt" = EXCLUDED."evaluatedAt",
            "updatedAt" = NOW()
    '''), {
        "product_id": product_id,
        "frequency": frequency,
        "selected_model": model_name,
        "selection_reason": selection_reason,
        "strategy": strategy,
        "validation_mae": validation_mae,
        "validation_rmse": validation_rmse,
        "validation_wape": validation_wape,
        "n_predictions": n_predictions,
        "evaluation_status": evaluation_status,
        "evaluation_version": evaluation_version,
        "data_points": data_points,
        "data_version": data_version,
        "evaluated_at": evaluated_at.replace(tzinfo=None),
    })


def _save_adaptive_selection(
    db,
    product_id: str,
    frequency: str,
    result: AdaptiveSelectionResult,
    data_version: str | None = None,
) -> None:
    _persist_selection(
        db,
        product_id,
        frequency,
        model_name=result.selected_model,
        selection_reason=result.selection_reason,
        strategy="adaptive_selection",
        validation_mae=result.validation_mae,
        validation_rmse=result.validation_rmse,
        validation_wape=result.validation_wape,
        n_predictions=result.n_predictions,
        evaluation_status=result.evaluation_status,
        evaluation_version=ADAPTIVE_EVALUATION_VERSION,
        data_points=result.data_points,
        data_version=data_version,
        evaluated_at=result.evaluated_at,
    )


def _save_static_selection(
    db,
    product_id: str,
    frequency: str,
    history,
    selection: ModelSelection,
    data_version: str | None = None,
) -> None:
    # The schema has no registry provenance timestamp. evaluatedAt records when
    # this decision was applied; the original CSV evaluation time is unknown.
    _persist_selection(
        db,
        product_id,
        frequency,
        model_name=selection.model_name,
        selection_reason=selection.selection_reason,
        strategy="static_registry",
        validation_mae=selection.validation_mae,
        validation_rmse=selection.validation_rmse,
        validation_wape=selection.validation_wape,
        n_predictions=selection.n_predictions,
        evaluation_status="success",
        evaluation_version=STATIC_REGISTRY_EVALUATION_VERSION,
        data_points=len(history),
        data_version=data_version,
        evaluated_at=datetime.now(timezone.utc),
    )


def _as_resolution(saved, product_id: str, frequency: str) -> SelectionResolution:
    if saved is None:
        raise RuntimeError("Model selection was not persisted or could not be reloaded.")
    status = str(saved["evaluationStatus"])
    selection = ModelSelection(
        product_id=product_id,
        frequency="daily" if frequency == "D" else "weekly",
        model_name=str(saved["selectedModel"]),
        selection_reason=str(saved["selectionReason"]),
        validation_mae=float(saved["validationMae"]) if saved["validationMae"] is not None else None,
        validation_rmse=float(saved["validationRmse"]) if saved["validationRmse"] is not None else None,
        validation_wape=float(saved["validationWape"]) if saved["validationWape"] is not None else None,
        n_predictions=int(saved["nPredictions"] or 0),
    )
    return SelectionResolution(
        selection=selection,
        strategy=str(saved["strategy"]),
        fallback_required=status != "success",
        evaluation_status=status,
        selection_reason=selection.selection_reason,
        validation_mae=selection.validation_mae,
        validation_rmse=selection.validation_rmse,
        validation_wape=selection.validation_wape,
        n_predictions=selection.n_predictions,
        evaluation_version=str(saved["evaluationVersion"]),
        evaluated_at=saved["evaluatedAt"] if saved["strategy"] == "adaptive_selection" else None,
        decision_recorded_at=saved["updatedAt"],
        diagnostics_status=(
            "not_applicable"
            if str(saved["strategy"]) == "static_registry"
            else "not_persisted"
        ),
    )


def resolve_selection(db, product_id: str, frequency: str, history, dates=None) -> SelectionResolution:
    if frequency not in {"D", "W"}:
        raise ValueError("Frequency harus D atau W.")

    fingerprint = _data_fingerprint(history, dates=dates)
    static = _get_static_selection(product_id, frequency)
    if static is not None:
        _save_static_selection(db, product_id, frequency, history, static, fingerprint)
        db.flush()
        return _as_resolution(_load_saved_selection(db, product_id, frequency), product_id, frequency)

    saved = _load_saved_selection(db, product_id, frequency)
    if saved is not None and not _should_reevaluate(saved, len(history), fingerprint):
        return _as_resolution(saved, product_id, frequency)

    result = run_adaptive_evaluation(history, frequency)
    _save_adaptive_selection(db, product_id, frequency, result, fingerprint)
    db.flush()
    refreshed = _load_saved_selection(db, product_id, frequency)
    resolution = _as_resolution(refreshed, product_id, frequency)
    # Candidate diagnostics are returned for this live evaluation only. They
    # are intentionally not persisted in the selection table or used by policy.
    from dataclasses import replace
    return replace(
        resolution,
        candidate_diagnostics=tuple(result.candidate_diagnostics),
        diagnostics_available=bool(result.candidate_diagnostics),
        diagnostics_status="available" if result.candidate_diagnostics else "unavailable",
    )
