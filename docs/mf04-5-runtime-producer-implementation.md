# MF04.5 — ForecastGeneration Runtime Producer

**Status:** implementation and targeted verification complete in the supplied project snapshot, with the final worker-runtime compatibility fix included in this audit patch. Staging/production verification is intentionally not claimed.

## Scope

This work connects the existing durable `FORECAST` stage worker to the FastAPI Forecasting V2 service. It does not create a new worker, change model selection, alter `robust_v2`, change the manual forecast contract, or introduce a database migration.

## Runtime flow

1. The existing Next.js stage worker claims a `FORECAST` stage and owns its `DatasetProcessingStageAttempt` through the existing lease and worker-token protocol.
2. `getForecastStagePayload()` includes the active attempt ID. The worker sends stage, upload-run, dataset, owner, product, frequency, input fingerprint, processor version, retry cycle, attempt number, and worker token as FastAPI `stage_context`.
3. FastAPI validates the request contract and verifies that product/frequency match the route.
4. Forecasting V2 locks and validates the exact `DatasetProcessingStage` and active attempt, including owner/dataset/product/upload-run relationships, `FORECAST` type, `SALES` run, active worker token, retry-cycle/attempt identity, and unexpired lease.
5. In the same SQLAlchemy transaction as prediction replacement, the producer creates or reuses the immutable `ForecastGeneration` row using `ON CONFLICT (uploadRunId, productId, frequency) DO NOTHING`, reads it back, and verifies its context and execution fingerprint.
6. Predictions are inserted with all four provenance fields populated: `forecastGenerationId`, `forecastStageId`, `forecastInputFingerprint`, and `successfulAttemptId`.
7. The attempt's actual model/fallback/effective-parameter outcome is recorded in that same transaction. The Next.js worker then marks the attempt and stage completed.
8. If the HTTP response is lost after FastAPI commits, the worker checks for a Prediction belonging to that exact attempt ID. A confirmed match completes the stage; a confirmed absence follows normal retry/failure handling.
9. If the reconciliation query itself fails, the worker returns `reconciliation_pending` and deliberately leaves the stage/attempt untouched. The lease remains authoritative; the worker poller accepts this status and continues its loop. It does not mark the stage successful or failed based on an unavailable read.
10. If the worker process dies before reconciliation, expired-lease recovery performs the attempt-ID check and completes a committed forecast rather than incorrectly marking it failed. Database/transient recovery errors propagate to the worker loop and are retried with bounded backoff when classified as transient.
11. Manual Forecasting V2 calls without `stage_context` continue to save all provenance fields as `NULL` and do not create a generation.

## Snapshot contract

The generation snapshot includes the migration contract keys:

- `selectionContractVersion`
- `source`
- `selectedModel`
- `strategy`
- `evaluationVersion`
- `evaluationStatus`
- `effectiveParameters` (`forecastHorizon`, `trainingWindow`, `modelRunner`, `preprocessingVersion`, `registryConfigDigest`)
- `fallbackPolicy`

The execution fingerprint is a deterministic SHA-256 over the snapshot and actual runtime model/fallback decision. The generation row remains immutable; a conflicting existing generation fails closed.

## Worker reconciliation and polling

`processNextForecastStage()` distinguishes three reconciliation outcomes:

- `true`: a prediction committed for the attempt; complete the durable stage.
- `false`: no prediction exists for the attempt; use the normal failure/retry path.
- `null`: the query could not establish either fact; return `reconciliation_pending` without finalizing the claim.

The shared worker runtime validates poll statuses. The supplied snapshot originally omitted `reconciliation_pending` from that allowlist, which would have converted the safe pending result into `KEYWORD_WORKER_RESULT_INVALID` and stopped the poller as a fatal error. The final audit patch adds `reconciliation_pending` to the accepted statuses and a regression test verifies that the poller continues into its next recovery/poll cycle.

The stage worker entrypoint processes `KEYWORD_SUMMARY`, then `FORECAST`, then `INSIGHT` when earlier stages are idle. A non-idle result, including `reconciliation_pending`, is returned to the runtime for the next poll cycle; Insight is not run in the same cycle while a Forecast stage is still active.

## Changed files

Core implementation files:

- `ai-service/app/routes/forecast_v2.py`
- `ai-service/app/services/forecasting_v2/forecast_service.py`
- `ai-service/app/services/forecasting_v2/prediction_repository.py`
- `ai-service/app/services/forecasting_v2/generation_producer.py` (new)
- `lib/sales-downstream-stage.mjs`
- `lib/dataset-processing-stage-worker.mjs`
- `lib/keyword-summary-worker-runtime.mjs` (final audit fix: accept `reconciliation_pending`)
- `script/keyword-summary-stage-worker.mjs`

Tests:

- `ai-service/tests/forecasting_v2/test_prediction_repository.py`
- `ai-service/tests/forecasting_v2/test_generation_producer_contract.py` (new)
- `ai-service/tests/forecasting_v2/integration/test_generation_producer_postgres.py` (new)
- `script/tests/sales-downstream-stage.test.mjs` (includes reconciliation and poller regression coverage)
- `script/tests/dataset-processing-stage-worker.test.mjs`

## Verification record

The following results were run by the project owner against the working tree and reported in the project conversation:

- Python MF04.5 unit tests: **27 passed**.
- PostgreSQL integration tests for repository, generation lock, and producer: **15 passed**.
- JavaScript worker regression (dataset-processing worker + sales downstream stage): **52 passed** before the final poller allowlist fix.
- Targeted `sales-downstream-stage` suite after the reconciliation tri-state fix: **24 passed**.

The final audit patch adds one regression test for `reconciliation_pending` acceptance and continued polling. Re-run the JavaScript command below after applying this patch; the previously reported 52-test result does not include this final additional test.

```powershell
node --test `
  script/tests/dataset-processing-stage-worker.test.mjs `
  script/tests/sales-downstream-stage.test.mjs
```

The previously reported aggregate of 94 passing tests (27 Python unit + 15 PostgreSQL integration + 52 JavaScript) is historical evidence for the pre-final-audit snapshot, not a claim that this patch's added test has already been executed.

## Verification not performed

- No staging or production requests were made.
- No production database, deployment, or live worker process was accessed.
- The final audit patch's new JavaScript regression test has not been executed in this audit environment.
- Full AI-service test suite was not run as part of this audit.

## Preconditions before staging

1. Confirm the existing MF04 ForecastGeneration migration is applied in the intended target database.
2. Confirm the AI service DB role has only the required permissions to read/lock stage, run, dataset, product, attempt, and generation rows and write Prediction/attempt metadata.
3. Run the documented PostgreSQL integration tests against the approved disposable test database.
4. Run the JavaScript regression command above after applying the final audit patch.
5. In staging, run one controlled SALES upload and verify generation creation/reuse, prediction provenance, attempt outcome, generation counter, timeout reconciliation, and reliability API output.

## Safety boundaries

No production repository, active database, deployment, or Git state was modified by this audit. The uploaded ZIP was treated as the source snapshot; the deliverable is a patch ZIP containing only the documentation update, worker-runtime allowlist fix, and regression test. No model registry, forecasting formula, selection policy, rollout setting, or database migration was changed.
