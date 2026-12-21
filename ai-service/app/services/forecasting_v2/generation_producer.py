from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy import text


_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


@dataclass(frozen=True)
class ForecastStageContext:
    stage_id: str
    upload_run_id: str
    dataset_id: str
    owner_user_id: str
    product_id: str
    frequency: str
    input_fingerprint: str
    processor_version: str
    retry_cycle: int
    attempt_number: int
    worker_token: str

    @classmethod
    def from_payload(cls, payload: dict | None):
        if payload is None:
            return None
        context = cls(**payload)
        required_strings = (
            context.stage_id, context.upload_run_id, context.dataset_id,
            context.owner_user_id, context.product_id, context.processor_version,
            context.worker_token,
        )
        if any(not isinstance(value, str) or not value.strip() for value in required_strings):
            raise ValueError("Forecast stage context tidak lengkap.")
        if context.frequency not in {"D", "W"}:
            raise ValueError("Forecast stage frequency tidak valid.")
        if not _SHA256_RE.fullmatch(context.input_fingerprint or ""):
            raise ValueError("Forecast stage input fingerprint tidak valid.")
        if context.retry_cycle < 1 or context.attempt_number < 1:
            raise ValueError("Forecast stage attempt context tidak valid.")
        return context


def _canonical_digest(value: dict) -> str:
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def create_or_reuse_forecast_generation(
    db,
    *,
    context: ForecastStageContext,
    resolution,
    result,
    horizon: int,
    training_window: int,
) -> dict:
    """Create immutable generation provenance inside the forecast DB transaction."""
    if context.product_id == "" or context.frequency not in {"D", "W"}:
        raise ValueError("Forecast generation context tidak valid.")

    stage_rows = db.execute(text('''
        SELECT s."id", s."uploadRunId", s."triggerDatasetId", s."subjectDatasetId",
               s."subjectProductId", s."ownerUserId", s."frequency", s."inputFingerprint",
               s."processorVersion", s."stageType", s."status", s."retryCycle",
               s."attemptCount", s."workerToken", s."leaseExpiresAt",
               r."status" AS run_status, r."datasetType" AS run_dataset_type,
               d.type AS dataset_type, d."ownerUserId" AS dataset_owner,
               p."datasetId" AS product_dataset, p."userId" AS product_owner,
               a.id AS attempt_id, a."status" AS attempt_status,
               a."workerToken" AS attempt_worker_token, a."retryCycle" AS attempt_retry_cycle,
               a."attemptNumber" AS attempt_number
        FROM "DatasetProcessingStage" s
        JOIN "DatasetUploadRun" r ON r.id=s."uploadRunId"
          AND r."datasetId"=s."triggerDatasetId" AND r."ownerUserId"=s."ownerUserId"
        JOIN "Dataset" d ON d.id=s."subjectDatasetId"
        JOIN "Product" p ON p.id=s."subjectProductId"
        JOIN "DatasetProcessingStageAttempt" a ON a."stageId"=s.id
          AND a."retryCycle"=s."retryCycle" AND a."attemptNumber"=s."attemptCount"
        WHERE s.id=:stage_id
        FOR UPDATE OF s, a
    '''), {"stage_id": context.stage_id}).mappings().first()

    if not stage_rows:
        raise ValueError("FORECAST_STAGE_NOT_FOUND")
    stage = stage_rows
    expected = (
        stage["uploadRunId"] == context.upload_run_id
        and stage["triggerDatasetId"] == context.dataset_id
        and stage["subjectDatasetId"] == context.dataset_id
        and stage["subjectProductId"] == context.product_id
        and stage["ownerUserId"] == context.owner_user_id
        and stage["frequency"] == context.frequency
        and stage["inputFingerprint"] == context.input_fingerprint
        and stage["processorVersion"] == context.processor_version
        and stage["stageType"] == "FORECAST"
        and stage["status"] == "PROCESSING"
        and stage["retryCycle"] == context.retry_cycle
        and stage["attemptCount"] == context.attempt_number
        and stage["workerToken"] == context.worker_token
        and stage["attempt_status"] == "RUNNING"
        and stage["attempt_worker_token"] == context.worker_token
        and stage["attempt_retry_cycle"] == context.retry_cycle
        and stage["attempt_number"] == context.attempt_number
        and stage["run_status"] == "COMPLETED"
        and stage["run_dataset_type"] == "SALES"
        and stage["dataset_type"] == "SALES"
        and stage["dataset_owner"] == context.owner_user_id
        and stage["product_dataset"] == context.dataset_id
        and stage["product_owner"] == context.owner_user_id
    )
    lease_valid = db.execute(text('''
        SELECT (:lease_expires_at IS NOT NULL AND :lease_expires_at > clock_timestamp()) AS valid
    '''), {"lease_expires_at": stage["leaseExpiresAt"]}).scalar()
    if not expected or not lease_valid:
        raise ValueError("FORECAST_STAGE_CLAIM_INVALID")

    selection_snapshot = {
        "selectionContractVersion": "mf04-selection-snapshot-v1",
        "source": str(resolution.strategy),
        "selectedModel": str(resolution.selection.model_name),
        "strategy": str(resolution.strategy),
        "evaluationVersion": str(resolution.evaluation_version),
        "evaluationStatus": str(resolution.evaluation_status),
        "effectiveParameters": {
            "forecastHorizon": int(horizon),
            "trainingWindow": int(training_window),
            "modelRunner": {"name": "forecasting_v2.model_runner", "version": "forecasting-v2"},
            "preprocessingVersion": "forecasting-v2-history-v1",
            "registryConfigDigest": _canonical_digest({
                "frequency": context.frequency,
                "selectedModel": str(resolution.selection.model_name),
                "strategy": str(resolution.strategy),
                "evaluationVersion": str(resolution.evaluation_version),
                "selectionReason": str(resolution.selection.selection_reason),
                "validationMae": resolution.selection.validation_mae,
                "validationRmse": resolution.selection.validation_rmse,
                "validationWape": resolution.selection.validation_wape,
                "nPredictions": int(resolution.selection.n_predictions),
            }),
        },
        "fallbackPolicy": "naive_if_selected_model_runtime_failure",
    }
    execution_payload = {
        "format": "forecast-execution-v1",
        "selectionSnapshot": selection_snapshot,
        "modelUsed": str(result.model_used),
        "fallbackUsed": bool(result.fallback_used),
        "runtimeStrategy": str(result.strategy),
    }
    execution_fingerprint = _canonical_digest(execution_payload)

    db.execute(text('''
        INSERT INTO "ForecastGeneration" (
            "id", "uploadRunId", "datasetId", "ownerUserId", "productId", "frequency",
            "stageId", "stageType", "processorVersion", "executionFormatVersion",
            "inputFingerprint", "executionFingerprint", "selectionSnapshot", "createdAt"
        ) VALUES (
            :id, :upload_run_id, :dataset_id, :owner_user_id, :product_id,
            CAST(:frequency AS "ForecastFrequency"), :stage_id, 'FORECAST'::"DatasetProcessingStageType",
            :processor_version, 'forecast-execution-v1', :input_fingerprint,
            :execution_fingerprint, CAST(:selection_snapshot AS jsonb), NOW()
        )
        ON CONFLICT ("uploadRunId", "productId", "frequency") DO NOTHING
    '''), {
        "id": str(uuid4()), "upload_run_id": context.upload_run_id,
        "dataset_id": context.dataset_id, "owner_user_id": context.owner_user_id,
        "product_id": context.product_id, "frequency": context.frequency,
        "stage_id": context.stage_id, "processor_version": context.processor_version,
        "input_fingerprint": context.input_fingerprint,
        "execution_fingerprint": execution_fingerprint,
        "selection_snapshot": json.dumps(selection_snapshot, separators=(",", ":")),
    })

    generation = db.execute(text('''
        SELECT "id", "stageId", "uploadRunId", "datasetId", "ownerUserId", "productId",
               frequency, "processorVersion", "inputFingerprint", "executionFingerprint",
               "selectionSnapshot"
        FROM "ForecastGeneration"
        WHERE "uploadRunId"=:upload_run_id AND "productId"=:product_id
          AND frequency=CAST(:frequency AS "ForecastFrequency")
        FOR UPDATE
    '''), {
        "upload_run_id": context.upload_run_id,
        "product_id": context.product_id,
        "frequency": context.frequency,
    }).mappings().first()
    if not generation:
        raise RuntimeError("FORECAST_GENERATION_CREATE_FAILED")
    if (
        generation["stageId"] != context.stage_id
        or generation["datasetId"] != context.dataset_id
        or generation["ownerUserId"] != context.owner_user_id
        or generation["processorVersion"] != context.processor_version
        or generation["inputFingerprint"] != context.input_fingerprint
        or generation["executionFingerprint"] != execution_fingerprint
    ):
        raise ValueError("FORECAST_GENERATION_CONTEXT_CONFLICT")

    fallback_reason = str(result.strategy) if result.fallback_used else None
    actual_parameters = {
        **selection_snapshot["effectiveParameters"],
        "runtimeStrategy": str(result.strategy),
        "fallbackUsed": bool(result.fallback_used),
    }
    updated = db.execute(text('''
        UPDATE "DatasetProcessingStageAttempt"
        SET "actualModelUsed"=:model_used,
            "fallbackOccurred"=:fallback_occurred,
            "fallbackReasonCode"=:fallback_reason,
            "actualEffectiveParameters"=CAST(:actual_parameters AS jsonb)
        WHERE id=:attempt_id AND "stageId"=:stage_id
          AND status='RUNNING'::"DownstreamAttemptStatus"
          AND "workerToken"=:worker_token
    '''), {
        "model_used": str(result.model_used),
        "fallback_occurred": bool(result.fallback_used),
        "fallback_reason": fallback_reason,
        "actual_parameters": json.dumps(actual_parameters, separators=(",", ":")),
        "attempt_id": stage["attempt_id"], "stage_id": context.stage_id,
        "worker_token": context.worker_token,
    })
    if updated.rowcount != 1:
        raise ValueError("FORECAST_STAGE_ATTEMPT_FENCE_LOST")

    return {
        "forecast_generation_id": generation["id"],
        "forecast_stage_id": context.stage_id,
        "forecast_input_fingerprint": context.input_fingerprint,
        "successful_attempt_id": stage["attempt_id"],
    }
