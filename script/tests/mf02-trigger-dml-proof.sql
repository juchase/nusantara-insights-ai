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
INSERT INTO public."Dataset" (id, "ownerUserId", type, source, "displayName", status, "rowsAccepted", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'REVIEW', 'mf02-trigger-proof', 'MF02 trigger proof', 'PROCESSED', 1, CURRENT_TIMESTAMP);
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

-- Product Mapping runtime permissions are column-scoped: no table-level
-- SELECT/INSERT/UPDATE and no direct event-table read/update/delete access.
DO $$
BEGIN
  IF has_table_privilege(current_user, 'public."ProductMapping"', 'SELECT')
     OR has_table_privilege(current_user, 'public."ProductMapping"', 'INSERT')
     OR has_table_privilege(current_user, 'public."ProductMapping"', 'UPDATE')
     OR has_table_privilege(current_user, 'public."ProductMappingStatusEvent"', 'SELECT')
     OR has_table_privilege(current_user, 'public."ProductMappingStatusEvent"', 'UPDATE')
     OR has_table_privilege(current_user, 'public."ProductMappingStatusEvent"', 'DELETE')
     OR NOT has_column_privilege(current_user, 'public."ProductMapping"', 'id', 'INSERT')
     OR NOT has_column_privilege(current_user, 'public."ProductMapping"', 'status', 'UPDATE')
     OR NOT has_column_privilege(current_user, 'public."ProductMappingStatusEvent"', 'reason', 'INSERT') THEN
    RAISE EXCEPTION 'MF02_PRODUCT_MAPPING_COLUMN_PRIVILEGE_CONTRACT_FAILED';
  END IF;
END
$$;

INSERT INTO public."Dataset" (id, "ownerUserId", type, source, "displayName", status, "rowsAccepted", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000008', '00000000-0000-4000-8000-000000000001', 'SALES', 'mf02-trigger-proof-sales', 'MF02 trigger proof SALES', 'PROCESSED', 1, CURRENT_TIMESTAMP);
INSERT INTO public."Product" (id, "userId", "datasetId", name)
VALUES ('00000000-0000-4000-8000-000000000009', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000008', 'MF02 trigger proof SALES product');
INSERT INTO public."ProductMapping" (
  id, "ownerUserId", "reviewDatasetId", "salesDatasetId", "reviewProductId", "salesProductId",
  status, version, "createdByUserId", "updatedAt"
) VALUES (
  '00000000-0000-4000-8000-000000000010',
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000008',
  '00000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000009',
  'PENDING', 1, '00000000-0000-4000-8000-000000000001', CURRENT_TIMESTAMP
);
SELECT set_config('app.user_id', '00000000-0000-4000-8000-000000000001', true);
SELECT set_config('app.mapping_reason', 'MF02 disposable trigger privilege proof', true);
UPDATE public."ProductMapping"
SET status='VALIDATED', "updatedAt"=CURRENT_TIMESTAMP
WHERE id='00000000-0000-4000-8000-000000000010'
  AND "ownerUserId"='00000000-0000-4000-8000-000000000001';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."ProductMapping"
    WHERE id='00000000-0000-4000-8000-000000000010'
      AND status='VALIDATED' AND version=2
      AND "lastValidatedByUserId"='00000000-0000-4000-8000-000000000001'
      AND "lastValidatedAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'MF02_PRODUCT_MAPPING_TRIGGER_DML_FAILED';
  END IF;
END
$$;

-- Valid DML invokes the trigger and must succeed without runtime EXECUTE.
INSERT INTO public."DatasetProcessingStageAttempt" (
  id, "stageId", "retryCycle", "attemptNumber", "attemptKind", "workerToken"
) VALUES (
  '00000000-0000-4000-8000-000000000006',
  '00000000-0000-4000-8000-000000000005', 1, 1, 'INITIAL', 'mf02-trigger-proof-worker'
);

-- The guard's P0001 must happen before the equivalent table CHECK violation.
-- Catch only that exact SQLSTATE in a nested PL/pgSQL subtransaction. Any other
-- insert error is re-raised; a successful invalid insert raises its own error.
DO $mf02_expect_invalid_retry$
DECLARE
  observed_sqlstate text;
BEGIN
  BEGIN
    INSERT INTO public."DatasetProcessingStageAttempt" (
      id, "stageId", "retryCycle", "attemptNumber", "attemptKind", "workerToken"
    ) VALUES (
      '00000000-0000-4000-8000-000000000007',
      '00000000-0000-4000-8000-000000000005', 2, 1, 'MANUAL_RETRY', 'mf02-trigger-proof-worker'
    );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS observed_sqlstate = RETURNED_SQLSTATE;
    IF observed_sqlstate <> 'P0001' THEN
      RAISE;
    END IF;
    RAISE NOTICE 'MF02_EXPECTED_TRIGGER_REJECTION %', observed_sqlstate;
  END;
  IF observed_sqlstate IS NULL THEN
    RAISE EXCEPTION 'MF02_TRIGGER_GUARD_DID_NOT_REJECT_INVALID_DML';
  END IF;
END
$mf02_expect_invalid_retry$;

DO $$
BEGIN
  IF has_function_privilege(current_user, 'public.mf02_retry_actor_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'MF-02 trigger proof failed: runtime gained function EXECUTE';
  END IF;
END
$$;
ROLLBACK;
