from datetime import date
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import text

from app.services.forecasting_v2.generation_producer import (
    ForecastStageContext,
    create_or_reuse_forecast_generation,
)
from app.services.forecasting_v2.prediction_repository import save_predictions


PROCESSOR_VERSION = "sales-downstream-v1"
INPUT_FINGERPRINT = "a" * 64


def _resolution(model_name="lightgbm"):
    return SimpleNamespace(
        strategy="per_product",
        evaluation_version="mf04-eval-v1",
        evaluation_status="VALIDATED",
        selection=SimpleNamespace(
            model_name=model_name,
            selection_reason="best_validation_wape",
            validation_mae=12.5,
            validation_rmse=18.25,
            validation_wape=0.2234,
            n_predictions=12,
        ),
    )


def _result(model_used="lightgbm", fallback_used=False, strategy="selected_model"):
    return SimpleNamespace(
        model_used=model_used,
        fallback_used=fallback_used,
        strategy=strategy,
    )


def _create_forecast_stage(db, *, frequency="W", product_context=None):
    """Create the complete persisted context expected by the runtime producer."""
    if product_context is None:
        user_id, dataset_id, product_id = (str(uuid4()) for _ in range(3))
        db.execute(text('''
            INSERT INTO "User" ("id", "email", "createdAt", "updatedAt")
            VALUES (:id, :email, NOW(), NOW())
        '''), {"id": user_id, "email": f"{user_id}@producer.test"})
        db.execute(text('''
            INSERT INTO "Dataset" ("id", "ownerUserId", "type", "source", "createdAt", "updatedAt")
            VALUES (:id, :owner, 'SALES', 'mf04-producer-postgres-test', NOW(), NOW())
        '''), {"id": dataset_id, "owner": user_id})
        db.execute(text('''
            INSERT INTO "Product" ("id", "userId", "datasetId", "name")
            VALUES (:id, :owner, :dataset, 'Producer Integration Product')
        '''), {"id": product_id, "owner": user_id, "dataset": dataset_id})
    else:
        user_id, dataset_id, product_id = product_context

    run_id, stage_id, attempt_id = (str(uuid4()) for _ in range(3))
    worker_token = str(uuid4())
    db.execute(text('''
        INSERT INTO "DatasetUploadRun" (
            "id", "uploadAttemptId", "datasetId", "ownerUserId", "checksum",
            "datasetType", "expectedBatchCount", "expectedRecordCount", "preRejectedCount",
            "status", "createdAt", "updatedAt", "completedAt"
        ) VALUES (
            :id, :upload_attempt, :dataset, :owner, :checksum,
            'SALES', 1, 10, 0, 'COMPLETED', NOW(), NOW(), NOW()
        )
    '''), {
        "id": run_id, "upload_attempt": str(uuid4()), "dataset": dataset_id,
        "owner": user_id, "checksum": "b" * 64,
    })
    db.execute(text('''
        INSERT INTO "DatasetProcessingStage" (
            "id", "taskKey", "stageType", "status", "ownerUserId", "triggerDatasetId",
            "uploadRunId", "subjectDatasetId", "subjectProductId", "frequency", "scope",
            "retryCycle", "inputFingerprint", "processorVersion", "attemptCount", "maxAttempts",
            "workerToken", "leaseExpiresAt", "heartbeatAt", "startedAt", "nextAttemptAt",
            "createdAt", "updatedAt"
        ) VALUES (
            :id, :task_key, 'FORECAST', 'PROCESSING', :owner, :dataset,
            :run_id, :dataset, :product, CAST(:frequency AS "ForecastFrequency"), NULL,
            1, :fingerprint, :processor, 1, 4,
            :worker_token, NOW() + INTERVAL '10 minutes', NOW(), NOW(), NULL,
            NOW(), NOW()
        )
    '''), {
        "id": stage_id, "task_key": f"producer-test:{stage_id}", "owner": user_id,
        "dataset": dataset_id, "run_id": run_id, "product": product_id,
        "frequency": frequency, "fingerprint": INPUT_FINGERPRINT,
        "processor": PROCESSOR_VERSION, "worker_token": worker_token,
    })
    db.execute(text('''
        INSERT INTO "DatasetProcessingStageAttempt" (
            "id", "stageId", "retryCycle", "attemptNumber", "attemptKind",
            "status", "workerToken", "terminal", "startedAt"
        ) VALUES (
            :id, :stage_id, 1, 1, 'INITIAL', 'RUNNING', :worker_token, FALSE, NOW()
        )
    '''), {"id": attempt_id, "stage_id": stage_id, "worker_token": worker_token})

    context = ForecastStageContext(
        stage_id=stage_id,
        upload_run_id=run_id,
        dataset_id=dataset_id,
        owner_user_id=user_id,
        product_id=product_id,
        frequency=frequency,
        input_fingerprint=INPUT_FINGERPRINT,
        processor_version=PROCESSOR_VERSION,
        retry_cycle=1,
        attempt_number=1,
        worker_token=worker_token,
    )
    return context, attempt_id


def _produce(db, context, *, resolution=None, result=None):
    resolution = resolution or _resolution()
    result = result or _result()
    provenance = create_or_reuse_forecast_generation(
        db,
        context=context,
        resolution=resolution,
        result=result,
        horizon=8,
        training_window=52,
    )
    saved = save_predictions(
        db,
        context.product_id,
        [date(2026, 12, 21), date(2026, 12, 28)],
        [100.0, 110.0],
        result.model_used,
        context.frequency,
        provenance=provenance,
    )
    return provenance, saved


def test_producer_persists_generation_counter_attempt_outcome_and_prediction_provenance(db_session):
    context, attempt_id = _create_forecast_stage(db_session)

    provenance, saved = _produce(db_session, context)

    assert saved == 2
    generation = db_session.execute(text('''
        SELECT "id", "generationNumber", "stageId", "inputFingerprint", "selectionSnapshot"
        FROM "ForecastGeneration" WHERE "id"=:id
    '''), {"id": provenance["forecast_generation_id"]}).mappings().one()
    assert generation["generationNumber"] == 1
    assert generation["stageId"] == context.stage_id
    assert generation["inputFingerprint"] == INPUT_FINGERPRINT
    assert generation["selectionSnapshot"]["selectedModel"] == "lightgbm"

    counter = db_session.execute(text('''
        SELECT "lastGenerationNumber", "activeGenerationId"
        FROM "ForecastGenerationCounter" WHERE "productId"=:product AND frequency=CAST(:frequency AS "ForecastFrequency")
    '''), {"product": context.product_id, "frequency": context.frequency}).mappings().one()
    assert counter["lastGenerationNumber"] == 1
    assert counter["activeGenerationId"] == generation["id"]

    attempt = db_session.execute(text('''
        SELECT "actualModelUsed", "fallbackOccurred", "fallbackReasonCode", "actualEffectiveParameters"
        FROM "DatasetProcessingStageAttempt" WHERE id=:id
    '''), {"id": attempt_id}).mappings().one()
    assert attempt["actualModelUsed"] == "lightgbm"
    assert attempt["fallbackOccurred"] is False
    assert attempt["fallbackReasonCode"] is None
    assert attempt["actualEffectiveParameters"]["forecastHorizon"] == 8

    predictions = db_session.execute(text('''
        SELECT "forecastGenerationId", "forecastStageId", "forecastInputFingerprint", "successfulAttemptId"
        FROM "Prediction" WHERE "productId"=:product AND "freq"=CAST(:frequency AS "ForecastFrequency")
    '''), {"product": context.product_id, "frequency": context.frequency}).mappings().all()
    assert len(predictions) == 2
    assert {row["forecastGenerationId"] for row in predictions} == {generation["id"]}
    assert {row["forecastStageId"] for row in predictions} == {context.stage_id}
    assert {row["forecastInputFingerprint"] for row in predictions} == {INPUT_FINGERPRINT}
    assert {row["successfulAttemptId"] for row in predictions} == {attempt_id}


def test_producer_reuses_identical_generation_without_incrementing_counter(db_session):
    context, _ = _create_forecast_stage(db_session)

    first, _ = _produce(db_session, context)
    second, _ = _produce(db_session, context)

    assert second["forecast_generation_id"] == first["forecast_generation_id"]
    assert db_session.execute(text('''
        SELECT COUNT(*) FROM "ForecastGeneration" WHERE "uploadRunId"=:run
    '''), {"run": context.upload_run_id}).scalar_one() == 1
    assert db_session.execute(text('''
        SELECT "lastGenerationNumber" FROM "ForecastGenerationCounter"
        WHERE "productId"=:product AND frequency=CAST(:frequency AS "ForecastFrequency")
    '''), {"product": context.product_id, "frequency": context.frequency}).scalar_one() == 1


def test_producer_rejects_different_execution_for_same_upload_product_frequency(db_session):
    context, _ = _create_forecast_stage(db_session)
    _produce(db_session, context)

    with pytest.raises(ValueError, match="FORECAST_GENERATION_CONTEXT_CONFLICT"):
        create_or_reuse_forecast_generation(
            db_session,
            context=context,
            resolution=_resolution(),
            result=_result(model_used="naive", fallback_used=True, strategy="fallback"),
            horizon=8,
            training_window=52,
        )


def test_generation_and_prediction_provenance_rollback_together(db_session):
    context, _ = _create_forecast_stage(db_session)

    nested = db_session.begin_nested()
    provenance, saved = _produce(db_session, context)
    assert saved == 2
    nested.rollback()

    assert db_session.execute(text('''
        SELECT COUNT(*) FROM "ForecastGeneration" WHERE "uploadRunId"=:run
    '''), {"run": context.upload_run_id}).scalar_one() == 0
    assert db_session.execute(text('''
        SELECT COUNT(*) FROM "ForecastGenerationCounter" WHERE "productId"=:product
    '''), {"product": context.product_id}).scalar_one() == 0
    assert db_session.execute(text('''
        SELECT COUNT(*) FROM "Prediction" WHERE "productId"=:product
    '''), {"product": context.product_id}).scalar_one() == 0
