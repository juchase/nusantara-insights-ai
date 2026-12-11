-- Disposable PostgreSQL only. Runs as the runtime role inside one transaction.
\set ON_ERROR_STOP on
\if :{?mf02_server_address}
\else
\echo 'MF-02 trigger proof refused: expected disposable server address is required'
\quit 1
\endif
SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
DO $$
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'
     OR current_user IS DISTINCT FROM 'nusantara_mf02_test'
     OR session_user IS DISTINCT FROM 'nusantara_mf02_test'
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002
     OR current_schema() IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'MF-02 trigger proof refused: runtime target identity mismatch';
  END IF;
  IF has_function_privilege(current_user, 'public.mf02_retry_actor_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'MF-02 trigger proof refused: runtime has function EXECUTE';
  END IF;
END
$$;

BEGIN;
INSERT INTO public."User" (id, email, name, "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000001', 'mf02-trigger-proof@example.invalid', 'MF02 trigger proof', CURRENT_TIMESTAMP);
INSERT INTO public."Dataset" (id, "ownerUserId", type, source, "displayName", status, "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'REVIEW', 'mf02-trigger-proof', 'MF02 trigger proof', 'READY', CURRENT_TIMESTAMP);
INSERT INTO public."Product" (id, "userId", "datasetId", name)
VALUES ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'MF02 trigger proof product');
INSERT INTO public."DatasetUploadRun" (
  id, "uploadAttemptId", "datasetId", "ownerUserId", checksum, "datasetType",
  "expectedBatchCount", "expectedRecordCount", "preRejectedCount", "updatedAt"
) VALUES (
  '00000000-0000-4000-8000-000000000004', 'mf02-trigger-proof-run',
  '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001',
  'mf02-trigger-proof-checksum', 'REVIEW', 1, 1, 0, CURRENT_TIMESTAMP
);
INSERT INTO public."DatasetProcessingStage" (
  id, "taskKey", "stageType", "ownerUserId", "triggerDatasetId", "uploadRunId",
  "subjectDatasetId", "subjectProductId", "inputFingerprint", "processorVersion", "updatedAt"
) VALUES (
  '00000000-0000-4000-8000-000000000005', 'mf02-trigger-proof-task', 'KEYWORD_SUMMARY',
  '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003', 'mf02-trigger-proof-fingerprint', 'trigger-proof-v1', CURRENT_TIMESTAMP
);

-- Valid DML invokes the trigger and must succeed without runtime EXECUTE.
INSERT INTO public."DatasetProcessingStageAttempt" (
  id, "stageId", "retryCycle", "attemptNumber", "attemptKind", "workerToken"
) VALUES (
  '00000000-0000-4000-8000-000000000006',
  '00000000-0000-4000-8000-000000000005', 1, 1, 'INITIAL', 'mf02-trigger-proof-worker'
);

SAVEPOINT invalid_trigger_case;
\set VERBOSITY verbose
\set ON_ERROR_STOP off
-- The guard's P0001 must happen before the equivalent table CHECK violation.
INSERT INTO public."DatasetProcessingStageAttempt" (
  id, "stageId", "retryCycle", "attemptNumber", "attemptKind", "workerToken"
) VALUES (
  '00000000-0000-4000-8000-000000000007',
  '00000000-0000-4000-8000-000000000005', 2, 1, 'MANUAL_RETRY', 'mf02-trigger-proof-worker'
);
\if :ERROR
\echo MF02_EXPECTED_TRIGGER_REJECTION SQLSTATE=:SQLSTATE
ROLLBACK TO SAVEPOINT invalid_trigger_case;
\else
\set ON_ERROR_STOP on
\echo MF02_TRIGGER_GUARD_DID_NOT_REJECT_INVALID_DML
\quit 1
\endif
\set ON_ERROR_STOP on
RELEASE SAVEPOINT invalid_trigger_case;

DO $$
BEGIN
  IF has_function_privilege(current_user, 'public.mf02_retry_actor_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'MF-02 trigger proof failed: runtime gained function EXECUTE';
  END IF;
END
$$;
ROLLBACK;
