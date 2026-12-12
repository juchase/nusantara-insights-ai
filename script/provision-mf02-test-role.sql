-- Prepared provisioning for the MF-02 runtime role. Do not execute until the
-- database authorization change is separately approved. Run as postgres while
-- connected to nusantarainsight_ai_test. Set a LOGIN secret through the
-- approved secret-management channel after role creation; none is embedded here.

-- This file is a psql script. Stop on the first error so a failed assertion
-- cannot be reported as a successful provisioning run.
\set ON_ERROR_STOP on
\if :{?mf02_server_address}
\else
\echo 'MF-02 provisioning refused: expected disposable server address is required'
\quit 1
\endif
SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false);
SET search_path = public;

DO $$
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002
     OR current_schema() IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: connected server identity does not match the authorized target';
  END IF;
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: run as postgres';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: postgres session must be superuser to SET ROLE safely';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_database d
    WHERE d.datname = current_database()
      AND pg_get_userbyid(d.datdba) IN ('juchase', 'postgres')
  ) THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: target database owner is outside the reviewed allowlist';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_namespace n
    WHERE n.nspname = 'public'
      AND (
        pg_get_userbyid(n.nspowner) IN ('juchase', 'postgres')
        OR (
          pg_get_userbyid(n.nspowner) = 'pg_database_owner'
          AND EXISTS (
            SELECT 1 FROM pg_database d
            WHERE d.datname = current_database()
              AND pg_get_userbyid(d.datdba) IN ('juchase', 'postgres')
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: target schema owner is outside the reviewed allowlist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'i', 'I', 'S')
      AND pg_get_userbyid(c.relowner) NOT IN ('juchase', 'postgres', 'nusantara_mf02_migrator')
  ) OR EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype <> 'p'
      AND pg_get_userbyid(t.typowner) NOT IN ('juchase', 'postgres', 'nusantara_mf02_migrator')
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND pg_get_userbyid(p.proowner) NOT IN ('juchase', 'postgres', 'nusantara_mf02_migrator')
      AND NOT (p.proname = 'mf02_lock_insight_inputs'
        AND pg_get_function_identity_arguments(p.oid) = 'jsonb'
        AND pg_get_userbyid(p.proowner) = 'nusantara_mf02_lock_owner')
  ) THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: public object owner is outside the reviewed allowlist';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_roles r
    JOIN pg_default_acl d ON d.defaclrole = r.oid
      AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f'
    WHERE r.rolname = 'nusantara_mf02_migrator'
      AND d.defaclacl IS NOT NULL
      AND r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb
      AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls
      AND NOT r.rolinherit AND r.rolconfig IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM aclexplode(d.defaclacl) x
        WHERE x.privilege_type = 'EXECUTE' AND x.grantee <> r.oid
      )
  ) THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: migration role global function default ACL is unsafe';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles r
    JOIN pg_auth_members m ON m.member = r.oid OR m.roleid = r.oid
    WHERE r.rolname = 'nusantara_mf02_migrator'
  ) THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: migration role has role membership';
  END IF;
END
$$;

BEGIN;

-- First run creates the role. Later runs reuse it only if its security
-- attributes, membership, and target ownership remain valid; the GRANTs below
-- are repeatable and the final effective-privilege assertions must still pass.
DO $$
DECLARE
  runtime_role oid;
  role_row pg_roles%ROWTYPE;
BEGIN
  SELECT oid INTO runtime_role FROM pg_roles WHERE rolname = 'nusantara_mf02_test';
  IF runtime_role IS NULL THEN
    EXECUTE 'CREATE ROLE nusantara_mf02_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT';
  ELSE
    SELECT * INTO role_row FROM pg_roles WHERE oid = runtime_role;
    IF NOT role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreatedb
       OR role_row.rolcreaterole OR role_row.rolreplication OR role_row.rolbypassrls
       OR role_row.rolinherit OR role_row.rolconfig IS NOT NULL THEN
      RAISE EXCEPTION 'MF-02 provisioning refused: existing runtime role has unsafe attributes';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members
      WHERE member = runtime_role OR roleid = runtime_role
    ) THEN
      RAISE EXCEPTION 'MF-02 provisioning refused: existing runtime role has membership';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_database WHERE datdba = runtime_role)
       OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = runtime_role)
       OR EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relowner = runtime_role
       )
       OR EXISTS (
         SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
         WHERE n.nspname = 'public' AND t.typowner = runtime_role
       )
       OR EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proowner = runtime_role
       ) THEN
      RAISE EXCEPTION 'MF-02 provisioning refused: existing runtime role owns target objects';
    END IF;
  END IF;
END
$$;

-- The function owner is a NOLOGIN, non-member role. It receives only the
-- column reads needed for snapshot validation, UPDATE(id) solely to satisfy
-- PostgreSQL row-lock privilege checks, and ForecastFrequency type USAGE.
DO $$
DECLARE
  lock_owner oid;
  role_row pg_roles%ROWTYPE;
  lock_function oid;
BEGIN
  SELECT oid INTO lock_owner FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner';
  IF lock_owner IS NULL THEN
    EXECUTE 'CREATE ROLE nusantara_mf02_lock_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT';
    SELECT oid INTO lock_owner FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner';
  ELSE
    SELECT * INTO role_row FROM pg_roles WHERE oid=lock_owner;
    IF role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreatedb OR role_row.rolcreaterole
       OR role_row.rolreplication OR role_row.rolbypassrls OR role_row.rolinherit OR role_row.rolconfig IS NOT NULL THEN
      RAISE EXCEPTION 'MF-02 provisioning refused: lock function owner has unsafe role attributes';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member=lock_owner OR roleid=lock_owner) THEN
      RAISE EXCEPTION 'MF-02 provisioning refused: lock function owner has role membership';
    END IF;
    lock_function := to_regprocedure('public.mf02_lock_insight_inputs(jsonb)');
    IF EXISTS (SELECT 1 FROM pg_database WHERE datdba=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_class WHERE relowner=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner=lock_owner
          AND (lock_function IS NULL OR p.oid <> lock_function))
       OR EXISTS (SELECT 1 FROM pg_type t WHERE t.typowner=lock_owner AND t.typelem=0 AND t.typtype <> 'p') THEN
      RAISE EXCEPTION 'MF-02 provisioning refused: lock function owner owns unexpected objects';
    END IF;
  END IF;

  lock_function := to_regprocedure('public.mf02_lock_insight_inputs(jsonb)');
  IF lock_function IS NOT NULL AND EXISTS (
    SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
    WHERE p.oid=lock_function
      AND x.grantee NOT IN (p.proowner, 0, (SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_test'))
  ) THEN
    RAISE EXCEPTION 'MF-02 provisioning refused: lock function has an unreviewed grantee';
  END IF;
END
$$;

GRANT SELECT (id, name, "userId", "datasetId") ON TABLE public."Product" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "ownerUserId", type, status) ON TABLE public."Dataset" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "ownerUserId", "reviewProductId", "salesProductId", "reviewDatasetId", "salesDatasetId",
              version, "lastValidatedAt", status, "lastValidatedByUserId")
  ON TABLE public."ProductMapping" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "productId") ON TABLE public."Sales" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "productId", freq) ON TABLE public."Prediction" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "productId", frequency) ON TABLE public."ForecastModelSelection" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "productId") ON TABLE public."Review" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "productId") ON TABLE public."KeywordSummary" TO nusantara_mf02_lock_owner;
GRANT UPDATE (id) ON TABLE
  public."Product", public."Dataset", public."ProductMapping", public."Sales", public."Prediction",
  public."ForecastModelSelection", public."Review", public."KeywordSummary"
TO nusantara_mf02_lock_owner;
GRANT USAGE ON TYPE public."ForecastFrequency" TO nusantara_mf02_lock_owner;

-- Temporarily grant CREATE only inside this transaction so the exact function
-- is created as its reviewed owner. Runtime never receives schema CREATE.
GRANT CREATE ON SCHEMA public TO nusantara_mf02_lock_owner;
SET ROLE nusantara_mf02_lock_owner;
-- Called only from the MF-02 canonical Insight producer. The function locks
-- and validates the same source rows as the former application-side locking
-- queries, but exposes no source rows and uses a NOLOGIN owner with narrowly
-- scoped SELECT and UPDATE(id) privileges.
CREATE OR REPLACE FUNCTION public.mf02_lock_insight_inputs(p_snapshot jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $mf02_lock_insight_inputs$
DECLARE
  v_product jsonb;
  v_mapping jsonb;
  v_product_id text;
  v_owner_user_id text;
  v_product_name text;
  v_sales_dataset_id text;
  v_scope text;
  v_frequency text;
  v_mapping_id text;
  v_mapping_owner_user_id text;
  v_review_product_id text;
  v_mapping_sales_product_id text;
  v_review_dataset_id text;
  v_mapping_sales_dataset_id text;
  v_mapping_version_numeric numeric;
  v_mapping_version integer;
  v_mapping_status text;
  v_mapping_validated_at timestamp without time zone;
  v_row record;
BEGIN
  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object'
     OR NOT (p_snapshot ?& ARRAY['frequency','mapping','product','scope'])
     OR p_snapshot - ARRAY['frequency','mapping','product','scope'] <> '{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'MF02 lock request is invalid';
  END IF;

  v_product := p_snapshot->'product';
  v_mapping := p_snapshot->'mapping';
  v_scope := p_snapshot->>'scope';
  v_frequency := p_snapshot->>'frequency';
  IF jsonb_typeof(v_product) <> 'object'
     OR NOT (v_product ?& ARRAY['id','name','owner_user_id','sales_dataset_id'])
     OR v_product - ARRAY['id','name','owner_user_id','sales_dataset_id'] <> '{}'::jsonb
     OR jsonb_typeof(v_product->'id') <> 'string'
     OR jsonb_typeof(v_product->'name') <> 'string'
     OR jsonb_typeof(v_product->'owner_user_id') <> 'string'
     OR jsonb_typeof(v_product->'sales_dataset_id') <> 'string'
     OR jsonb_typeof(p_snapshot->'scope') <> 'string'
     OR jsonb_typeof(p_snapshot->'frequency') <> 'string' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'MF02 lock request is invalid';
  END IF;

  v_product_id := v_product->>'id';
  v_product_name := v_product->>'name';
  v_owner_user_id := v_product->>'owner_user_id';
  v_sales_dataset_id := v_product->>'sales_dataset_id';
  IF length(v_product_id) NOT BETWEEN 1 AND 128
     OR length(v_owner_user_id) NOT BETWEEN 1 AND 128
     OR length(v_sales_dataset_id) NOT BETWEEN 1 AND 128
     OR v_scope NOT IN ('SALES_ONLY','MAPPED_COMBINED')
     OR v_frequency NOT IN ('D','W') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'MF02 lock request is invalid';
  END IF;

  -- Preserve the application transaction's first lock order and product / dataset checks.
  SELECT p.id, p.name, p."userId", p."datasetId", d.type::text AS dataset_type,
         d."ownerUserId" AS dataset_owner_user_id, d.status::text AS dataset_status
    INTO v_row
    FROM public."Product" p
    JOIN public."Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
   WHERE p.id=v_product_id AND p."userId"=v_owner_user_id
   FOR UPDATE OF p, d;
  IF NOT FOUND THEN
    RETURN 'PRODUCT_NOT_FOUND';
  END IF;
  IF v_row.id IS DISTINCT FROM v_product_id
     OR v_row.name IS DISTINCT FROM v_product_name
     OR v_row."userId" IS DISTINCT FROM v_owner_user_id
     OR v_row."datasetId" IS DISTINCT FROM v_sales_dataset_id
     OR v_row.dataset_type IS DISTINCT FROM 'SALES'
     OR v_row.dataset_owner_user_id IS DISTINCT FROM v_owner_user_id
     OR v_row.dataset_status IS DISTINCT FROM 'PROCESSED' THEN
    RETURN 'GENERATION_INPUT_CHANGED';
  END IF;

  IF v_scope = 'SALES_ONLY' THEN
    IF v_mapping IS DISTINCT FROM 'null'::jsonb THEN
      RETURN 'MAPPING_SCOPE_CONFLICT';
    END IF;
  ELSE
    IF v_mapping IS NULL OR jsonb_typeof(v_mapping) <> 'object'
       OR NOT (v_mapping ?& ARRAY[
         'id','owner_user_id','review_product_id','sales_product_id','review_dataset_id',
         'sales_dataset_id','version','status','validated_at'
       ])
       OR v_mapping - ARRAY[
         'id','owner_user_id','review_product_id','sales_product_id','review_dataset_id',
         'sales_dataset_id','version','status','validated_at'
       ] <> '{}'::jsonb
       OR jsonb_typeof(v_mapping->'id') <> 'string'
       OR jsonb_typeof(v_mapping->'owner_user_id') <> 'string'
       OR jsonb_typeof(v_mapping->'review_product_id') <> 'string'
       OR jsonb_typeof(v_mapping->'sales_product_id') <> 'string'
       OR jsonb_typeof(v_mapping->'review_dataset_id') <> 'string'
       OR jsonb_typeof(v_mapping->'sales_dataset_id') <> 'string'
       OR jsonb_typeof(v_mapping->'version') <> 'number'
       OR jsonb_typeof(v_mapping->'status') <> 'string'
       OR (v_mapping->'validated_at' <> 'null'::jsonb
           AND jsonb_typeof(v_mapping->'validated_at') <> 'string') THEN
      RETURN 'MAPPING_CONTEXT_REQUIRED';
    END IF;
    v_mapping_id := v_mapping->>'id';
    v_mapping_owner_user_id := v_mapping->>'owner_user_id';
    v_review_product_id := v_mapping->>'review_product_id';
    v_mapping_sales_product_id := v_mapping->>'sales_product_id';
    v_review_dataset_id := v_mapping->>'review_dataset_id';
    v_mapping_sales_dataset_id := v_mapping->>'sales_dataset_id';
    BEGIN
      v_mapping_version_numeric := (v_mapping->>'version')::numeric;
    EXCEPTION
      WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RETURN 'MAPPING_NOT_VALID';
    END;
    IF v_mapping_version_numeric <> trunc(v_mapping_version_numeric)
       OR v_mapping_version_numeric < 1
       OR v_mapping_version_numeric > 2147483647 THEN
      RETURN 'MAPPING_NOT_VALID';
    END IF;
    v_mapping_version := v_mapping_version_numeric::integer;
    v_mapping_status := v_mapping->>'status';
    BEGIN
      v_mapping_validated_at := NULLIF(v_mapping->>'validated_at','')::timestamp without time zone;
    EXCEPTION
      WHEN invalid_datetime_format OR invalid_text_representation OR datetime_field_overflow THEN
        RETURN 'MAPPING_NOT_VALID';
    END;
    IF length(v_mapping_id) NOT BETWEEN 1 AND 128
       OR length(v_mapping_owner_user_id) NOT BETWEEN 1 AND 128
       OR length(v_review_product_id) NOT BETWEEN 1 AND 128
       OR length(v_mapping_sales_product_id) NOT BETWEEN 1 AND 128
       OR length(v_review_dataset_id) NOT BETWEEN 1 AND 128
       OR length(v_mapping_sales_dataset_id) NOT BETWEEN 1 AND 128
       OR v_mapping_version < 1
       OR v_mapping_status IS DISTINCT FROM 'VALIDATED'
       OR v_mapping_validated_at IS NULL THEN
      RETURN 'MAPPING_NOT_VALID';
    END IF;

    -- Keep the original mapping lock set (mapping, review product, review dataset).
    SELECT m.id, m."ownerUserId", m."reviewProductId", m."salesProductId",
           m."reviewDatasetId", m."salesDatasetId", m.version,
           m."lastValidatedAt", m.status::text AS mapping_status, m."lastValidatedByUserId",
           rp."userId" AS review_product_owner, rp."datasetId" AS review_product_dataset,
           rd."ownerUserId" AS review_dataset_owner, rd.type::text AS review_dataset_type,
           rd.status::text AS review_dataset_status,
           sp."userId" AS sales_product_owner, sp."datasetId" AS sales_product_dataset,
           sd."ownerUserId" AS sales_dataset_owner, sd.type::text AS sales_dataset_type,
           sd.status::text AS sales_dataset_status
      INTO v_row
      FROM public."ProductMapping" m
      JOIN public."Product" rp ON rp.id=m."reviewProductId"
      JOIN public."Dataset" rd ON rd.id=rp."datasetId"
      JOIN public."Product" sp ON sp.id=m."salesProductId"
      JOIN public."Dataset" sd ON sd.id=sp."datasetId"
     WHERE m.id=v_mapping_id
     FOR UPDATE OF m, rp, rd;
    IF NOT FOUND THEN
      RETURN 'MAPPING_NOT_VALID';
    END IF;
    IF v_row.id IS DISTINCT FROM v_mapping_id
       OR v_row."ownerUserId" IS DISTINCT FROM v_mapping_owner_user_id
       OR v_row."reviewProductId" IS DISTINCT FROM v_review_product_id
       OR v_row."salesProductId" IS DISTINCT FROM v_mapping_sales_product_id
       OR v_row."reviewDatasetId" IS DISTINCT FROM v_review_dataset_id
       OR v_row."salesDatasetId" IS DISTINCT FROM v_mapping_sales_dataset_id
       OR v_row.version IS DISTINCT FROM v_mapping_version
       OR v_row."lastValidatedAt" IS DISTINCT FROM v_mapping_validated_at
       OR v_row.mapping_status IS DISTINCT FROM 'VALIDATED'
       OR v_row."lastValidatedByUserId" IS NULL
       OR v_row.review_product_owner IS DISTINCT FROM v_mapping_owner_user_id
       OR v_row.review_product_dataset IS DISTINCT FROM v_review_dataset_id
       OR v_row.review_dataset_owner IS DISTINCT FROM v_mapping_owner_user_id
       OR v_row.review_dataset_type IS DISTINCT FROM 'REVIEW'
       OR v_row.review_dataset_status IS DISTINCT FROM 'PROCESSED'
       OR v_row.sales_product_owner IS DISTINCT FROM v_mapping_owner_user_id
       OR v_row.sales_product_dataset IS DISTINCT FROM v_mapping_sales_dataset_id
       OR v_row.sales_dataset_owner IS DISTINCT FROM v_mapping_owner_user_id
       OR v_row.sales_dataset_type IS DISTINCT FROM 'SALES'
       OR v_row.sales_dataset_status IS DISTINCT FROM 'PROCESSED'
       OR v_mapping_sales_product_id IS DISTINCT FROM v_product_id
       OR v_mapping_owner_user_id IS DISTINCT FROM v_owner_user_id
       OR v_mapping_sales_dataset_id IS DISTINCT FROM v_sales_dataset_id THEN
      RETURN 'MAPPING_NOT_VALID';
    END IF;
  END IF;

  -- Freeze every source relation read by the refreshed fingerprint. These row
  -- locks remain held by the caller's transaction until commit or rollback.
  PERFORM s.id FROM public."Sales" s WHERE s."productId"=v_product_id FOR SHARE;
  PERFORM p.id FROM public."Prediction" p
   WHERE p."productId"=v_product_id
     AND p.freq= v_frequency::public."ForecastFrequency"
   FOR SHARE;
  PERFORM f.id FROM public."ForecastModelSelection" f
   WHERE f."productId"=v_product_id AND f.frequency=v_frequency
   FOR SHARE;
  IF v_mapping <> 'null'::jsonb THEN
    PERFORM r.id FROM public."Review" r WHERE r."productId"=v_review_product_id FOR SHARE;
    PERFORM k.id FROM public."KeywordSummary" k WHERE k."productId"=v_review_product_id FOR SHARE;
  END IF;
  RETURN 'OK';
EXCEPTION
  WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'MF02 lock request is invalid';
END
$mf02_lock_insight_inputs$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM nusantara_mf02_lock_owner;
REVOKE EXECUTE ON FUNCTION public.mf02_lock_insight_inputs(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mf02_lock_insight_inputs(jsonb) TO nusantara_mf02_test;

GRANT CONNECT ON DATABASE nusantarainsight_ai_test TO nusantara_mf02_test;
GRANT USAGE ON SCHEMA public TO nusantara_mf02_test;

GRANT SELECT, INSERT, DELETE ON TABLE
  public."User",
  public."Dataset",
  public."Product",
  public."DatasetUploadRun",
  public."Review",
  public."KeywordSummary",
  public."DatasetProcessingStage",
  public."DatasetProcessingStageAttempt",
  public."DatasetProcessingStageRetryRequest",
  public."Insight",
  public."NotificationOutbox",
  public."NotificationOutboxAttempt",
  public."Notification"
TO nusantara_mf02_test;

GRANT UPDATE (
  "status", "attemptCount", "retryCycle", "workerToken", "leaseExpiresAt",
  "heartbeatAt", "startedAt", "completedAt", "nextAttemptAt", "errorCategory", "updatedAt"
) ON TABLE public."DatasetProcessingStage" TO nusantara_mf02_test;

GRANT UPDATE ("status", "terminal", "finishedAt", "errorCategory")
  ON TABLE public."DatasetProcessingStageAttempt" TO nusantara_mf02_test;

GRANT UPDATE (
  "status", "attemptCount", "nextAttemptAt", "workerToken", "leaseExpiresAt",
  "heartbeatAt", "startedAt", "deliveredAt", "errorCategory", "updatedAt"
) ON TABLE public."NotificationOutbox" TO nusantara_mf02_test;

GRANT UPDATE ("status", "terminal", "finishedAt", "errorCategory")
  ON TABLE public."NotificationOutboxAttempt" TO nusantara_mf02_test;

GRANT USAGE ON TYPE
  public."DatasetType",
  public."DatasetStatus",
  public."DatasetUploadRunStatus",
  public."DatasetProcessingStageType",
  public."DatasetProcessingStageStatus",
  public."DownstreamAttemptKind",
  public."DownstreamAttemptStatus",
  public."InsightScope",
  public."NotificationOutboxEventType",
  public."NotificationOutboxStatus"
TO nusantara_mf02_test;

-- Record the pre-remediation source of effective type USAGE. NULL typacl uses
-- PostgreSQL's built-in type ACL, so aclexplode exposes the default PUBLIC row.
SELECT t.typname,
       pg_get_userbyid(t.typowner) AS type_owner,
       t.typacl AS raw_typacl,
       t.typelem AS element_type_oid,
       EXISTS (
         SELECT 1 FROM aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) x
         WHERE x.grantee = 0 AND x.privilege_type = 'USAGE'
       ) AS public_acl_usage,
       EXISTS (
         SELECT 1 FROM aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) x
         WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'nusantara_mf02_test')
           AND x.privilege_type = 'USAGE'
       ) AS runtime_direct_acl_usage,
       has_type_privilege('nusantara_mf02_test', t.oid, 'USAGE') AS runtime_effective_usage
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'public' AND t.typtype <> 'p' AND t.typelem = 0
ORDER BY t.typname;

-- Prove that every unexpected effective type privilege is attributable to
-- PUBLIC before changing any ACL. Direct runtime grants or another source fail
-- closed instead of being masked by the PUBLIC cleanup below.
DO $mf02_verify_public_type_usage_source$
DECLARE
  allowed_types text[] := ARRAY[
    'DatasetType', 'DatasetStatus', 'DatasetUploadRunStatus', 'DatasetProcessingStageType',
    'DatasetProcessingStageStatus', 'DownstreamAttemptKind', 'DownstreamAttemptStatus',
    'InsightScope', 'NotificationOutboxEventType', 'NotificationOutboxStatus'
  ];
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype <> 'p' AND t.typelem = 0
      AND NOT (t.typname = ANY(allowed_types))
      AND has_type_privilege('nusantara_mf02_test', t.oid, 'USAGE')
      AND (
        NOT EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) x
          WHERE x.grantee = 0 AND x.privilege_type = 'USAGE'
        )
        OR EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) x
          WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'nusantara_mf02_test')
            AND x.privilege_type = 'USAGE'
        )
      )
  ) THEN
    RAISE EXCEPTION 'MF-02 unexpected type USAGE is not sourced exclusively from PUBLIC';
  END IF;
END
$mf02_verify_public_type_usage_source$;

-- Array types (typelem <> 0) cannot receive ACL changes; PostgreSQL applies
-- the element type's privilege. Normalize only grantable base types. Types are
-- database-local and the exact disposable target was gated above; the
-- explicit runtime grants for the ten approved MF-02 enums remain in place.
DO $mf02_revoke_public_type_usage$
DECLARE
  item record;
BEGIN
  FOR item IN
    SELECT t.typname
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype <> 'p' AND t.typelem = 0
  LOOP
    EXECUTE format('REVOKE USAGE ON TYPE %I.%I FROM PUBLIC', 'public', item.typname);
  END LOOP;
END
$mf02_revoke_public_type_usage$;

-- Fail and roll back if default PUBLIC grants or prior ACLs leave the runtime
-- role with effective access outside this single target database. This script
-- intentionally does not revoke privileges globally or alter other databases.
DO $$
DECLARE
  item record;
  permitted boolean;
  allowed_tables text[] := ARRAY[
    'User', 'Dataset', 'Product', 'DatasetUploadRun', 'Review', 'KeywordSummary',
    'DatasetProcessingStage', 'DatasetProcessingStageAttempt', 'DatasetProcessingStageRetryRequest',
    'Insight', 'NotificationOutbox', 'NotificationOutboxAttempt', 'Notification'
  ];
  allowed_types text[] := ARRAY[
    'DatasetType', 'DatasetStatus', 'DatasetUploadRunStatus', 'DatasetProcessingStageType',
    'DatasetProcessingStageStatus', 'DownstreamAttemptKind', 'DownstreamAttemptStatus',
    'InsightScope', 'NotificationOutboxEventType', 'NotificationOutboxStatus'
  ];
BEGIN
  IF NOT has_database_privilege('nusantara_mf02_test', current_database(), 'CONNECT')
     OR has_database_privilege('nusantara_mf02_test', current_database(), 'CREATE')
     OR has_database_privilege('nusantara_mf02_test', current_database(), 'TEMPORARY') THEN
    RAISE EXCEPTION 'MF-02 runtime database privilege set is invalid';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_database d
    WHERE d.datname <> 'nusantarainsight_ai_test'
      AND (has_database_privilege('nusantara_mf02_test', d.oid, 'CONNECT')
        OR has_database_privilege('nusantara_mf02_test', d.oid, 'CREATE')
        OR has_database_privilege('nusantara_mf02_test', d.oid, 'TEMPORARY'))
  ) THEN
    RAISE EXCEPTION 'MF-02 runtime role has database privilege outside the target';
  END IF;
  IF NOT has_schema_privilege('nusantara_mf02_test', 'public', 'USAGE')
     OR has_schema_privilege('nusantara_mf02_test', 'public', 'CREATE')
     OR EXISTS (
       SELECT 1 FROM pg_namespace n
       WHERE n.nspname <> 'public'
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND (has_schema_privilege('nusantara_mf02_test', n.oid, 'USAGE')
           OR has_schema_privilege('nusantara_mf02_test', n.oid, 'CREATE'))
     ) THEN
    RAISE EXCEPTION 'MF-02 runtime schema privilege set is invalid';
  END IF;
  FOR item IN
    SELECT c.oid, c.relname, p.privilege_name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'),
                       ('REFERENCES'), ('TRIGGER'), ('MAINTAIN')) AS p(privilege_name)
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'i', 'I')
  LOOP
    permitted := item.relname = ANY(allowed_tables)
      AND item.privilege_name IN ('SELECT', 'INSERT', 'DELETE');
    IF has_table_privilege('nusantara_mf02_test', item.oid, item.privilege_name) IS DISTINCT FROM permitted THEN
      RAISE EXCEPTION 'MF-02 runtime table privilege set is invalid for %.%', item.relname, item.privilege_name;
    END IF;
  END LOOP;
  FOR item IN
    SELECT c.oid, c.relname, a.attnum, a.attname, p.privilege_name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) AS p(privilege_name)
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  LOOP
    permitted := (item.relname = ANY(allowed_tables) AND item.privilege_name IN ('SELECT', 'INSERT'))
      OR (item.privilege_name = 'UPDATE' AND (
        (item.relname = 'DatasetProcessingStage' AND item.attname = ANY(ARRAY[
          'status', 'attemptCount', 'retryCycle', 'workerToken', 'leaseExpiresAt', 'heartbeatAt',
          'startedAt', 'completedAt', 'nextAttemptAt', 'errorCategory', 'updatedAt'
        ]))
        OR (item.relname IN ('DatasetProcessingStageAttempt', 'NotificationOutboxAttempt')
          AND item.attname = ANY(ARRAY['status', 'terminal', 'finishedAt', 'errorCategory']))
        OR (item.relname = 'NotificationOutbox' AND item.attname = ANY(ARRAY[
          'status', 'attemptCount', 'nextAttemptAt', 'workerToken', 'leaseExpiresAt', 'heartbeatAt',
          'startedAt', 'deliveredAt', 'errorCategory', 'updatedAt'
        ]))
      ));
    IF has_column_privilege('nusantara_mf02_test', item.oid, item.attnum, item.privilege_name) IS DISTINCT FROM permitted THEN
      RAISE EXCEPTION 'MF-02 runtime column privilege set is invalid for %.%.%', item.relname, item.attname, item.privilege_name;
    END IF;
  END LOOP;
  FOR item IN
    SELECT t.oid, t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype <> 'p' AND t.typelem = 0
  LOOP
    permitted := item.typname = ANY(allowed_types);
    IF has_type_privilege('nusantara_mf02_test', item.oid, 'USAGE') IS DISTINCT FROM permitted THEN
      RAISE EXCEPTION 'MF-02 runtime type privilege set is invalid for %', item.typname;
    END IF;
  END LOOP;
  FOR item IN
    SELECT c.oid, c.relname, p.privilege_name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('USAGE'), ('SELECT'), ('UPDATE')) AS p(privilege_name)
    WHERE n.nspname = 'public' AND c.relkind = 'S'
  LOOP
    IF has_sequence_privilege('nusantara_mf02_test', item.oid, item.privilege_name) THEN
      RAISE EXCEPTION 'MF-02 runtime sequence privilege is not allowed for %.%', item.relname, item.privilege_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname='nusantara_mf02_lock_owner'
      AND NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole
      AND NOT r.rolreplication AND NOT r.rolbypassrls AND NOT r.rolinherit AND r.rolconfig IS NULL
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.member=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner')
       OR m.roleid=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner')
  ) OR has_schema_privilege('nusantara_mf02_lock_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'MF-02 lock function owner role is unsafe';
  END IF;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname='mf02_lock_insight_inputs') <> 1
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public' AND p.oid=to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
         AND p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner')
         AND p.proconfig=ARRAY['search_path=pg_catalog']
         AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
     ) THEN
    RAISE EXCEPTION 'MF-02 approved source lock function definition is invalid';
  END IF;
  RAISE NOTICE 'MF-02 approved source lock function ACL diagnostic: %', (
    SELECT jsonb_build_object(
      'session_user', session_user,
      'current_user', current_user,
      'function_owner', pg_get_userbyid(p.proowner),
      'proacl', p.proacl::text,
      'acl_entries', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'grantee', CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
          'grantor', pg_get_userbyid(x.grantor),
          'privilege', x.privilege_type,
          'grantable', x.is_grantable
        ) ORDER BY x.grantee, x.grantor, x.privilege_type)
        FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
      ), '[]'::jsonb),
      'runtime_has_execute', has_function_privilege('nusantara_mf02_test', p.oid, 'EXECUTE'),
      'public_acl_has_execute', EXISTS (
        SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
        WHERE x.grantee=0 AND x.privilege_type='EXECUTE'
      ),
      'runtime_acl_entries_valid', NOT EXISTS (
        SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
        WHERE x.grantee=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_test')
          AND (x.privilege_type<>'EXECUTE' OR x.is_grantable
            OR pg_get_userbyid(x.grantor) IS DISTINCT FROM 'nusantara_mf02_lock_owner')
      )
    )
    FROM pg_proc p
    WHERE p.oid=to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
  );
  IF NOT has_function_privilege('nusantara_mf02_test', 'public.mf02_lock_insight_inputs(jsonb)', 'EXECUTE')
     OR EXISTS (
       SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
       WHERE p.oid=to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
         AND x.grantee=0 AND x.privilege_type='EXECUTE'
     ) OR EXISTS (
       SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
       WHERE p.oid=to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
         AND x.grantee=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_test')
         AND (x.privilege_type<>'EXECUTE' OR x.is_grantable
           OR pg_get_userbyid(x.grantor) IS DISTINCT FROM 'nusantara_mf02_lock_owner')
     ) THEN
    RAISE EXCEPTION 'MF-02 approved source lock function ACL is invalid';
  END IF;
  FOR item IN
    SELECT c.relname, a.attname, p.privilege_name,
      has_column_privilege('nusantara_mf02_lock_owner', c.oid, a.attnum, p.privilege_name) AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('REFERENCES')) AS p(privilege_name)
    WHERE n.nspname='public' AND c.relname IN
      ('Product','Dataset','ProductMapping','Sales','Prediction','ForecastModelSelection','Review','KeywordSummary')
      AND c.relkind IN ('r','p')
  LOOP
    permitted := (item.privilege_name='SELECT' AND (
      (item.relname='Product' AND item.attname=ANY(ARRAY['id','name','userId','datasetId']))
      OR (item.relname='Dataset' AND item.attname=ANY(ARRAY['id','ownerUserId','type','status']))
      OR (item.relname='ProductMapping' AND item.attname=ANY(ARRAY[
        'id','ownerUserId','reviewProductId','salesProductId','reviewDatasetId','salesDatasetId',
        'version','lastValidatedAt','status','lastValidatedByUserId'
      ]))
      OR (item.relname IN ('Sales','Review','KeywordSummary') AND item.attname=ANY(ARRAY['id','productId']))
      OR (item.relname='Prediction' AND item.attname=ANY(ARRAY['id','productId','freq']))
      OR (item.relname='ForecastModelSelection' AND item.attname=ANY(ARRAY['id','productId','frequency']))
    )) OR (item.privilege_name='UPDATE' AND item.attname='id');
    IF item.allowed IS DISTINCT FROM permitted THEN
      RAISE EXCEPTION 'MF-02 lock owner column privilege set is invalid for %.%.%', item.relname, item.attname, item.privilege_name;
    END IF;
  END LOOP;
  FOR item IN
    SELECT c.oid, c.relname, p.privilege_name
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER'),('MAINTAIN')) p(privilege_name)
    WHERE n.nspname='public' AND c.relkind='S'
  LOOP
    IF has_sequence_privilege('nusantara_mf02_lock_owner',item.oid,item.privilege_name) THEN
      RAISE EXCEPTION 'MF-02 lock owner has unexpected sequence privilege on %',item.relname;
    END IF;
  END LOOP;
  IF has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'SELECT')
     OR has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'INSERT')
     OR has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'UPDATE')
     OR has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'DELETE')
     OR has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'TRUNCATE')
     OR has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'REFERENCES')
     OR has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'TRIGGER')
     OR has_table_privilege('nusantara_mf02_test', 'public."_prisma_migrations"', 'MAINTAIN') THEN
    RAISE EXCEPTION 'MF-02 runtime role has effective access to Prisma migration history';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.oid <> to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
      AND (
        has_function_privilege('nusantara_mf02_test', p.oid, 'EXECUTE')
        OR EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
          WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE'
        )
        OR EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
          WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'nusantara_mf02_test')
            AND x.privilege_type = 'EXECUTE'
        )
      )
  ) THEN
    RAISE EXCEPTION 'MF-02 runtime role or PUBLIC has function EXECUTE on public functions';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.oid=to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
      AND (has_function_privilege('nusantara_mf02_test',p.oid,'EXECUTE') IS DISTINCT FROM true
        OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
          WHERE x.grantee=0 AND x.privilege_type='EXECUTE'))
  ) THEN RAISE EXCEPTION 'MF-02 approved source lock function access is invalid'; END IF;
END
$$;

COMMIT;
