import pytest

from app.services.forecasting_v2.generation_producer import ForecastStageContext


def valid_payload():
    return {
        "stage_id": "stage-1",
        "upload_run_id": "run-1",
        "dataset_id": "dataset-1",
        "owner_user_id": "owner-1",
        "product_id": "product-1",
        "frequency": "W",
        "input_fingerprint": "a" * 64,
        "processor_version": "sales-downstream-v1",
        "retry_cycle": 1,
        "attempt_number": 1,
        "worker_token": "worker-token-1",
    }


def test_stage_context_accepts_complete_worker_contract():
    context = ForecastStageContext.from_payload(valid_payload())
    assert context.stage_id == "stage-1"
    assert context.frequency == "W"
    assert context.input_fingerprint == "a" * 64


def test_stage_context_allows_manual_forecast_without_provenance():
    assert ForecastStageContext.from_payload(None) is None


@pytest.mark.parametrize("field,value", [
    ("input_fingerprint", "not-a-sha256"),
    ("frequency", "M"),
    ("stage_id", ""),
    ("retry_cycle", 0),
    ("attempt_number", 0),
    ("worker_token", ""),
])
def test_stage_context_rejects_invalid_values(field, value):
    payload = valid_payload()
    payload[field] = value
    with pytest.raises((TypeError, ValueError)):
        ForecastStageContext.from_payload(payload)


def test_generation_producer_creates_immutable_snapshot_and_attempt_outcome():
    import json
    from datetime import datetime, timedelta, timezone
    from types import SimpleNamespace

    from app.services.forecasting_v2.generation_producer import (
        create_or_reuse_forecast_generation,
    )

    context = ForecastStageContext.from_payload(valid_payload())
    stage_row = {
        "id": "stage-1", "uploadRunId": "run-1", "triggerDatasetId": "dataset-1",
        "subjectDatasetId": "dataset-1", "subjectProductId": "product-1",
        "ownerUserId": "owner-1", "frequency": "W", "inputFingerprint": "a" * 64,
        "processorVersion": "sales-downstream-v1", "stageType": "FORECAST",
        "status": "PROCESSING", "retryCycle": 1, "attemptCount": 1,
        "workerToken": "worker-token-1", "leaseExpiresAt": datetime.now(timezone.utc) + timedelta(minutes=2),
        "run_status": "COMPLETED", "run_dataset_type": "SALES", "dataset_type": "SALES",
        "dataset_owner": "owner-1", "product_dataset": "dataset-1", "product_owner": "owner-1",
        "attempt_id": "attempt-1", "attempt_status": "RUNNING",
        "attempt_worker_token": "worker-token-1", "attempt_retry_cycle": 1, "attempt_number": 1,
    }

    class Result:
        def __init__(self, row=None, scalar=None, rowcount=1):
            self.row = row
            self.scalar_value = scalar
            self.rowcount = rowcount
        def mappings(self): return self
        def first(self): return self.row
        def scalar(self): return self.scalar_value

    class FakeDb:
        def __init__(self):
            self.generation = None
            self.statements = []
        def execute(self, statement, params=None):
            sql = str(statement)
            self.statements.append((sql, params))
            if 'FROM "DatasetProcessingStage" s' in sql:
                return Result(row=stage_row)
            if 'SELECT (:lease_expires_at' in sql:
                return Result(scalar=True)
            if 'INSERT INTO "ForecastGeneration"' in sql:
                self.generation = params
                return Result()
            if 'FROM "ForecastGeneration"' in sql:
                return Result(row={
                    "id": self.generation["id"], "stageId": "stage-1",
                    "uploadRunId": "run-1", "datasetId": "dataset-1", "ownerUserId": "owner-1",
                    "productId": "product-1", "frequency": "W",
                    "processorVersion": "sales-downstream-v1", "inputFingerprint": "a" * 64,
                    "executionFingerprint": self.generation["execution_fingerprint"],
                    "selectionSnapshot": json.loads(self.generation["selection_snapshot"]),
                })
            if 'UPDATE "DatasetProcessingStageAttempt"' in sql:
                return Result(rowcount=1)
            raise AssertionError(f"Unexpected SQL: {sql}")

    db = FakeDb()
    resolution = SimpleNamespace(
        strategy="static_registry", selection=SimpleNamespace(
            model_name="sma", selection_reason="fixture-selection",
            validation_mae=1.0, validation_rmse=2.0, validation_wape=0.1, n_predictions=4,
        ),
        evaluation_version="static-registry-v1", evaluation_status="success",
    )
    forecast_result = SimpleNamespace(model_used="sma", fallback_used=False, strategy="static_registry")

    provenance = create_or_reuse_forecast_generation(
        db, context=context, resolution=resolution, result=forecast_result,
        horizon=4, training_window=30,
    )

    assert provenance == {
        "forecast_generation_id": db.generation["id"],
        "forecast_stage_id": "stage-1",
        "forecast_input_fingerprint": "a" * 64,
        "successful_attempt_id": "attempt-1",
    }
    snapshot = json.loads(db.generation["selection_snapshot"])
    assert snapshot["selectedModel"] == "sma"
    assert snapshot["effectiveParameters"]["forecastHorizon"] == 4
    assert snapshot["effectiveParameters"]["trainingWindow"] == 30
    assert len(db.generation["execution_fingerprint"]) == 64
    assert any("ON CONFLICT (\"uploadRunId\", \"productId\", \"frequency\") DO NOTHING" in sql for sql, _ in db.statements)
