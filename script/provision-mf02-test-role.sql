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
  -- PUBLIC and untrusted roles must not be able to CREATE objects in public.
  -- Check effective privileges as well as the explicit PUBLIC ACL so inherited
  -- role memberships cannot silently grant schema creation rights.
  IF EXISTS (
    SELECT 1
    FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(
      COALESCE(n.nspacl, acldefault('n', n.nspowner))
    ) acl
    WHERE n.nspname = 'public'
      AND acl.grantee = 0
      AND acl.privilege_type = 'CREATE'
  ) OR EXISTS (
    SELECT 1
    FROM pg_roles r
    CROSS JOIN pg_namespace n
    WHERE n.nspname = 'public'
      AND NOT r.rolsuper
      AND r.rolname NOT IN (
        'postgres',
        'juchase',
        'pg_database_owner',
        'nusantara_mf02_migrator'
      )
      AND has_schema_privilege(r.oid, n.oid, 'CREATE')
  ) THEN
    RAISE EXCEPTION
      'MF-02 provisioning refused: PUBLIC or an untrusted role has CREATE on public';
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
      AND NOT (pg_get_userbyid(p.proowner) = 'nusantara_mf02_lock_owner' AND (
        (p.proname = 'mf02_lock_insight_inputs' AND oidvectortypes(p.proargtypes) = 'jsonb') OR
        (p.proname = 'mf02_lock_insight_generation' AND oidvectortypes(p.proargtypes) = 'text') OR
        (p.proname = 'mf02_apply_insight_lifecycle' AND oidvectortypes(p.proargtypes) = 'text, jsonb') OR
        (p.proname = 'mf02_mapping_event_stale' AND oidvectortypes(p.proargtypes) = '')
      ))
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
  approved_functions oid[];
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
    approved_functions := ARRAY[
      to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
      to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
      to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid,
       to_regprocedure('public.mf02_mapping_event_stale()')::oid
    ];
    IF EXISTS (SELECT 1 FROM pg_database WHERE datdba=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_class WHERE relowner=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner=lock_owner
          AND p.oid <> ALL(array_remove(approved_functions, NULL)))
       OR EXISTS (SELECT 1 FROM pg_type t WHERE t.typowner=lock_owner AND t.typelem=0 AND t.typtype <> 'p') THEN
      RAISE EXCEPTION 'MF-02 provisioning refused: lock function owner owns unexpected objects';
    END IF;
  END IF;

  approved_functions := ARRAY[
    to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
    to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
    to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid,
       to_regprocedure('public.mf02_mapping_event_stale()')::oid
  ];
  IF EXISTS (
    SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
    WHERE p.oid = ANY(approved_functions)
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
GRANT USAGE ON TYPE public."ForecastFrequency", public."InsightScope", public."ProductMappingStatus" TO nusantara_mf02_lock_owner;
GRANT USAGE ON TYPE public."MappingActorType" TO nusantara_mf02_lock_owner;
GRANT INSERT (id, "productMappingId", "ownerUserId", "actorUserId", "actorType", "fromStatus", "toStatus", reason, "mappingVersion")
  ON TABLE public."ProductMappingStatusEvent" TO nusantara_mf02_lock_owner;

-- Temporarily grant schema CREATE so ownership can be transferred and the
-- reviewed SECURITY DEFINER trigger can be replaced under SET ROLE below.
GRANT CREATE ON SCHEMA public TO nusantara_mf02_lock_owner;
ALTER FUNCTION public.mf02_mapping_event_stale() OWNER TO nusantara_mf02_lock_owner;

-- Insight persistence is owned by the same NOLOGIN role as source locking.
-- ProductMapping's BEFORE INSERT/UPDATE trigger executes as this function owner
-- and performs SELECT * ... FOR SHARE, so all mapping columns are required.
GRANT SELECT (id, "userId") ON TABLE public."Product" TO nusantara_mf02_lock_owner;
GRANT SELECT (id, "ownerUserId", "reviewProductId", "salesProductId", "reviewDatasetId", "salesDatasetId",
              status, version, "lastValidatedAt", "createdByUserId", "lastValidatedByUserId", "createdAt", "updatedAt")
  ON TABLE public."ProductMapping" TO nusantara_mf02_lock_owner;
GRANT UPDATE (id) ON TABLE public."ProductMapping" TO nusantara_mf02_lock_owner;
GRANT SELECT (
  id, "generationKey", "productId", "ownerUserId", scope, "productMappingId", "mappingVersion",
  "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId", freq, "isActive", "isStale",
  summary, "executiveSummary", insights, recommendations, "sentimentScore", "sentimentAvailable",
  "dominantIssue", "demandTrend", "demandGrowthPct", "riskLevel", "healthScore", "llmUsed", "llmModel",
  confidence, "confidenceLabel", "confidenceMessage", "confidenceColor", "modelVersion",
  "staleAt", "staleReason", "createdAt", "updatedAt"
) ON TABLE public."Insight" TO nusantara_mf02_lock_owner;
GRANT INSERT (
  id, "generationKey", "productId", scope, "productMappingId", "mappingVersion", "mappingValidatedAt",
  "mappingReviewProductId", "mappingSalesProductId", "isActive", "isStale", summary, "executiveSummary",
  insights, recommendations, "sentimentScore", "sentimentAvailable", "dominantIssue", "demandTrend",
  "demandGrowthPct", "riskLevel", "healthScore", "llmUsed", "llmModel", confidence, "confidenceLabel",
  "confidenceMessage", "confidenceColor", freq, "modelVersion", "createdAt", "updatedAt"
) ON TABLE public."Insight" TO nusantara_mf02_lock_owner;
GRANT UPDATE (id, "isActive", "isStale", "staleAt", "staleReason", "updatedAt")
  ON TABLE public."Insight" TO nusantara_mf02_lock_owner;

-- Runtime never receives schema CREATE; the temporary owner grant is revoked below.
SET ROLE nusantara_mf02_lock_owner;

-- Mapping lifecycle trigger runs under this NOLOGIN owner so a runtime mapping
-- transition can append its immutable event and stale dependent Insights
-- without granting the runtime role any Insight UPDATE privilege.
CREATE OR REPLACE FUNCTION public.mf02_mapping_event_stale()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $mf02_mapping_event_stale$
DECLARE actor text; why text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public."ProductMappingStatusEvent"
      ("id", "productMappingId", "ownerUserId", "actorUserId", "actorType",
       "fromStatus", "toStatus", "reason", "mappingVersion")
    VALUES (
      pg_catalog.gen_random_uuid()::text, NEW.id, NEW."ownerUserId",
      NEW."createdByUserId", 'USER', NULL, 'PENDING', 'Mapping dibuat', NEW.version
    );
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    actor := pg_catalog.current_setting('app.user_id', true);
    why := pg_catalog.current_setting('app.mapping_reason', true);
    INSERT INTO public."ProductMappingStatusEvent"
      ("id", "productMappingId", "ownerUserId", "actorUserId", "actorType",
       "fromStatus", "toStatus", "reason", "mappingVersion")
    VALUES (
      pg_catalog.gen_random_uuid()::text, NEW.id, NEW."ownerUserId",
      actor, 'USER', OLD.status, NEW.status, why, NEW.version
    );
    IF OLD.status = 'VALIDATED' AND NEW.status = 'REVOKED' THEN
      UPDATE public."Insight"
      SET "isActive" = FALSE, "isStale" = TRUE,
          "staleAt" = CURRENT_TIMESTAMP,
          "staleReason" = 'Referenced ProductMapping revoked',
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "productMappingId" = NEW.id
        AND "scope" = 'MAPPED_COMBINED'
        AND NOT "isStale";
    END IF;
  END IF;
  RETURN NEW;
END
$mf02_mapping_event_stale$;

REVOKE EXECUTE ON FUNCTION public.mf02_mapping_event_stale() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mf02_mapping_event_stale() TO nusantara_mf02_test;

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

CREATE OR REPLACE FUNCTION public.mf02_lock_insight_generation(p_generation_key text)
RETURNS SETOF jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $mf02_lock_insight_generation$
BEGIN
  IF p_generation_key IS NULL OR length(p_generation_key) < 1 OR length(p_generation_key) > 160 THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='MF02 generation lock request is invalid';
  END IF;
  -- Lock ordering is source rows -> generation key -> Insight rows. The
  -- lifecycle helper repeats this transaction lock safely for direct callers.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_generation_key, 0));
  RETURN QUERY
  SELECT jsonb_build_object(
    'id', i.id, 'generation_key', i."generationKey", 'product_id', i."productId",
    'scope', i.scope::text, 'product_mapping_id', i."productMappingId",
    'mapping_version', i."mappingVersion", 'mapping_validated_at', i."mappingValidatedAt",
    'mapping_review_product_id', i."mappingReviewProductId", 'mapping_sales_product_id', i."mappingSalesProductId",
    'freq', i.freq, 'is_active', i."isActive", 'is_stale', i."isStale",
    'summary', i.summary, 'executive_summary', i."executiveSummary", 'insights', i.insights,
    'recommendations', i.recommendations, 'sentiment', i."sentimentScore",
    'sentiment_available', i."sentimentAvailable", 'issue', i."dominantIssue",
    'trend', i."demandTrend", 'growth', i."demandGrowthPct", 'risk', i."riskLevel",
    'health_score', i."healthScore", 'llm_used', i."llmUsed", 'model', i."llmModel",
    'confidence', i.confidence, 'confidence_label', i."confidenceLabel",
    'confidence_message', i."confidenceMessage", 'confidence_color', i."confidenceColor",
    'model_version', i."modelVersion"
  )
  FROM public."Insight" i
  WHERE i."generationKey" = p_generation_key
  ORDER BY i."createdAt", i.id
  FOR UPDATE OF i;
END
$mf02_lock_insight_generation$;

CREATE OR REPLACE FUNCTION public.mf02_apply_insight_lifecycle(p_action text, p_candidate jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $mf02_apply_insight_lifecycle$
DECLARE
  v_id text;
  v_generation_key text;
  v_product_id text;
  v_scope public."InsightScope";
  v_mapping_id text;
  v_freq text;
  v_row record;
  v_source_snapshot jsonb;
  v_source_product jsonb;
  v_source_mapping jsonb;
  v_lock_status text;
  v_generation_count bigint;
  v_now timestamp(3) := clock_timestamp()::timestamp(3);
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('INSERT', 'REACTIVATE') OR p_candidate IS NULL
     OR jsonb_typeof(p_candidate) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='MF02 lifecycle request is invalid';
  END IF;
  v_id := p_candidate->>'id';
  v_generation_key := p_candidate->>'generation_key';
  v_product_id := p_candidate->>'product_id';
  v_scope := (p_candidate->>'scope')::public."InsightScope";
  v_mapping_id := p_candidate->>'product_mapping_id';
  v_freq := p_candidate->>'freq';
  IF v_id IS NULL OR v_generation_key IS NULL OR length(v_generation_key) NOT BETWEEN 1 AND 160
     OR v_product_id IS NULL OR v_scope IS NULL
     OR p_candidate->>'owner_user_id' IS NULL
     OR p_candidate->>'freq' IS NULL OR p_candidate->>'freq' NOT IN ('D','W') THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='MF02 lifecycle identity is incomplete';
  END IF;

  -- EXECUTE on this SECURITY DEFINER function is the runtime's only Insight
  -- write capability. Never trust a caller-supplied candidate merely because
  -- the normal Python repository validates it: re-lock and validate the exact
  -- Product/Dataset/ProductMapping snapshot inside this privilege boundary.
  v_source_snapshot := p_candidate->'source_lock_snapshot';
  IF v_source_snapshot IS NULL OR jsonb_typeof(v_source_snapshot) <> 'object'
     OR NOT (v_source_snapshot ?& ARRAY['frequency','mapping','product','scope'])
     OR v_source_snapshot - ARRAY['frequency','mapping','product','scope'] <> '{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='MF02 source lock snapshot is required';
  END IF;
  v_source_product := v_source_snapshot->'product';
  v_source_mapping := v_source_snapshot->'mapping';
  IF jsonb_typeof(v_source_product) <> 'object'
     OR v_source_product->>'id' IS DISTINCT FROM v_product_id
     OR v_source_product->>'owner_user_id' IS DISTINCT FROM p_candidate->>'owner_user_id'
     OR v_source_product->>'name' IS DISTINCT FROM p_candidate->>'product_name'
     OR v_source_snapshot->>'scope' IS DISTINCT FROM v_scope::text
     OR v_source_snapshot->>'frequency' IS DISTINCT FROM v_freq
     OR (v_source_mapping->>'id') IS DISTINCT FROM v_mapping_id
     OR (v_source_mapping->>'version') IS DISTINCT FROM NULLIF(p_candidate->>'mapping_version','')
     OR (v_source_mapping->>'validated_at') IS DISTINCT FROM NULLIF(p_candidate->>'mapping_validated_at','')
     OR (v_source_mapping->>'review_product_id') IS DISTINCT FROM p_candidate->>'mapping_review_product_id'
     OR (v_source_mapping->>'sales_product_id') IS DISTINCT FROM p_candidate->>'mapping_sales_product_id' THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='MF02 candidate differs from its source lock snapshot';
  END IF;
  v_lock_status := public.mf02_lock_insight_inputs(v_source_snapshot);
  IF v_lock_status IS DISTINCT FROM 'OK' THEN
    RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='MF02 source context changed or is not valid';
  END IF;

  -- generationKey intentionally has no unique index (legacy rows may repeat),
  -- so serialize this key and enforce unambiguous lifecycle semantics here.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_generation_key, 0));
  SELECT count(*) INTO v_generation_count
  FROM public."Insight" i
  WHERE i."generationKey"=v_generation_key;
  IF p_action='INSERT' AND v_generation_count<>0 THEN
    RAISE EXCEPTION USING ERRCODE='23505', CONSTRAINT='Insight_generationKey_conflict',
      MESSAGE='MF02 generation key already exists';
  ELSIF p_action='REACTIVATE' AND v_generation_count<>1 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='MF02 generation key is ambiguous';
  END IF;

  IF p_action = 'REACTIVATE' THEN
    SELECT * INTO v_row
    FROM public."Insight" i
    WHERE i.id = v_id AND i."generationKey" = v_generation_key
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='P0002', MESSAGE='MF02 reactivation target was not found';
    END IF;
    IF v_row."isStale" OR v_row."isActive"
       OR v_row."ownerUserId" IS DISTINCT FROM p_candidate->>'owner_user_id'
       OR v_row."productId" IS DISTINCT FROM v_product_id
       OR v_row.scope IS DISTINCT FROM v_scope
       OR v_row."productMappingId" IS DISTINCT FROM v_mapping_id
       OR v_row.freq IS DISTINCT FROM v_freq
       OR v_row."mappingVersion" IS DISTINCT FROM NULLIF(p_candidate->>'mapping_version','')::integer
       OR v_row."mappingValidatedAt" IS DISTINCT FROM NULLIF(p_candidate->>'mapping_validated_at','')::timestamp
       OR v_row."mappingReviewProductId" IS DISTINCT FROM p_candidate->>'mapping_review_product_id'
       OR v_row."mappingSalesProductId" IS DISTINCT FROM p_candidate->>'mapping_sales_product_id' THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='MF02 reactivation context or provenance mismatch';
    END IF;
  END IF;

  -- Existing row triggers use unqualified public table names. Keep the
  -- function's declared fixed path at pg_catalog, but temporarily add the
  -- trusted application schema (after pg_catalog) while those triggers run.
  PERFORM pg_catalog.set_config(
    'search_path',
    'pg_catalog, public, pg_temp',
    true
  );

  UPDATE public."Insight" i
  SET "isActive"=FALSE, "isStale"=TRUE, "staleAt"=v_now,
      "staleReason"='superseded by a newer generation', "updatedAt"=v_now
  WHERE i."productId"=v_product_id AND i.scope=v_scope
    AND i.freq IS NOT DISTINCT FROM v_freq
    AND i."productMappingId" IS NOT DISTINCT FROM v_mapping_id
    AND i."isActive" AND NOT i."isStale" AND i.id<>v_id;

  IF p_action = 'INSERT' THEN
    INSERT INTO public."Insight" (
      id, "generationKey", "productId", scope, "productMappingId", "mappingVersion",
      "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId", "isActive", "isStale",
      summary, "executiveSummary", insights, recommendations, "sentimentScore", "sentimentAvailable",
      "dominantIssue", "demandTrend", "demandGrowthPct", "riskLevel", "healthScore", "llmUsed", "llmModel",
      confidence, "confidenceLabel", "confidenceMessage", "confidenceColor", freq, "modelVersion", "createdAt", "updatedAt"
    ) VALUES (
      v_id, v_generation_key, v_product_id, v_scope, v_mapping_id,
      NULLIF(p_candidate->>'mapping_version','')::integer,
      NULLIF(p_candidate->>'mapping_validated_at','')::timestamp,
      p_candidate->>'mapping_review_product_id', p_candidate->>'mapping_sales_product_id', TRUE, FALSE,
      p_candidate->>'summary', p_candidate->>'executive_summary',
      (p_candidate->>'insights')::jsonb, (p_candidate->>'recommendations')::jsonb,
      (p_candidate->>'sentiment')::double precision, (p_candidate->>'sentiment_available')::boolean,
      p_candidate->>'issue', p_candidate->>'trend', (p_candidate->>'growth')::double precision,
      p_candidate->>'risk', ((p_candidate->>'health_score')::numeric)::integer,
      COALESCE((p_candidate->>'llm_used')::boolean,FALSE), p_candidate->>'model',
      NULLIF(p_candidate->>'confidence','')::double precision, p_candidate->>'confidence_label',
      p_candidate->>'confidence_message', p_candidate->>'confidence_color', v_freq,
      p_candidate->>'model_version', COALESCE(NULLIF(p_candidate->>'created_at','')::timestamp,v_now),
      COALESCE(NULLIF(p_candidate->>'updated_at','')::timestamp,v_now)
    ) RETURNING * INTO v_row;
  ELSE
    UPDATE public."Insight" i
    SET "isActive"=TRUE, "isStale"=FALSE, "staleAt"=NULL,
        "staleReason"=NULL, "updatedAt"=v_now
    WHERE i.id=v_id AND i."generationKey"=v_generation_key AND NOT i."isStale"
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='MF02 reactivation lost its locked target';
    END IF;
  END IF;

  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);

  RETURN jsonb_build_object(
    'id', v_row.id, 'generation_key', v_row."generationKey", 'product_id', v_row."productId",
    'scope', v_row.scope::text, 'product_mapping_id', v_row."productMappingId",
    'mapping_version', v_row."mappingVersion", 'mapping_validated_at', v_row."mappingValidatedAt",
    'mapping_review_product_id', v_row."mappingReviewProductId", 'mapping_sales_product_id', v_row."mappingSalesProductId",
    'freq', v_row.freq, 'is_active', v_row."isActive", 'is_stale', v_row."isStale",
    'summary', v_row.summary, 'executive_summary', v_row."executiveSummary", 'insights', v_row.insights,
    'recommendations', v_row.recommendations, 'sentiment', v_row."sentimentScore",
    'sentiment_available', v_row."sentimentAvailable", 'issue', v_row."dominantIssue",
    'trend', v_row."demandTrend", 'growth', v_row."demandGrowthPct", 'risk', v_row."riskLevel",
    'health_score', v_row."healthScore", 'llm_used', v_row."llmUsed", 'model', v_row."llmModel",
    'confidence', v_row.confidence, 'confidence_label', v_row."confidenceLabel",
    'confidence_message', v_row."confidenceMessage", 'confidence_color', v_row."confidenceColor",
    'model_version', v_row."modelVersion"
  );
END
$mf02_apply_insight_lifecycle$;
-- Keep function ACL changes under the function owner so the runtime grantor
-- is nusantara_mf02_lock_owner, as asserted by the final ACL checks.
REVOKE EXECUTE ON FUNCTION public.mf02_lock_insight_inputs(jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.mf02_lock_insight_generation(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.mf02_apply_insight_lifecycle(text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mf02_lock_insight_inputs(jsonb) TO nusantara_mf02_test;
GRANT EXECUTE ON FUNCTION public.mf02_lock_insight_generation(text) TO nusantara_mf02_test;
GRANT EXECUTE ON FUNCTION public.mf02_apply_insight_lifecycle(text,jsonb) TO nusantara_mf02_test;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM nusantara_mf02_lock_owner;

-- Verify the temporary helper-creation privilege is gone and no untrusted
-- role or PUBLIC can create objects in public.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(
      COALESCE(n.nspacl, acldefault('n', n.nspowner))
    ) acl
    WHERE n.nspname = 'public'
      AND acl.grantee = 0
      AND acl.privilege_type = 'CREATE'
  ) OR EXISTS (
    SELECT 1
    FROM pg_roles r
    CROSS JOIN pg_namespace n
    WHERE n.nspname = 'public'
      AND NOT r.rolsuper
      AND r.rolname NOT IN (
        'postgres',
        'juchase',
        'pg_database_owner',
        'nusantara_mf02_migrator'
      )
      AND has_schema_privilege(r.oid, n.oid, 'CREATE')
  ) THEN
    RAISE EXCEPTION
      'MF-02 provisioning failed: PUBLIC or an untrusted role has CREATE on public';
  END IF;
END
$$;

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
  public."NotificationOutbox",
  public."NotificationOutboxAttempt",
  public."Notification"
TO nusantara_mf02_test;
GRANT SELECT ON TABLE public."Insight" TO nusantara_mf02_test;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public."Insight" FROM nusantara_mf02_test;
-- Forecasting V2 replaces predictions per product/frequency and upserts the model selection.
-- Insight generation only reads them; Forecasting V2 owns these narrow write paths.
GRANT SELECT, INSERT, DELETE ON TABLE public."Prediction" TO nusantara_mf02_test;
GRANT SELECT, INSERT, UPDATE ON TABLE public."ForecastModelSelection" TO nusantara_mf02_test;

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
  public."NotificationOutboxStatus",
  public."ForecastFrequency"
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
    'InsightScope', 'ProductMappingStatus', 'MappingActorType', 'NotificationOutboxEventType', 'NotificationOutboxStatus',
    'ForecastFrequency'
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

-- Product Mapping API writes are column-scoped. No table-level SELECT/INSERT/UPDATE
-- is granted: API reads/RETURNING use the explicit projection, INSERT supplies only
-- owner/scope/product/status/version fields, and status transitions may update only
-- status + Prisma's updatedAt. Database triggers own version/validation metadata.
GRANT SELECT (
  id, "ownerUserId", "reviewProductId", "salesProductId", "reviewDatasetId", "salesDatasetId",
  version, "lastValidatedAt", "lastValidatedByUserId", status, "createdByUserId", "createdAt", "updatedAt"
) ON TABLE public."ProductMapping" TO nusantara_mf02_test;
GRANT INSERT (
  id, "ownerUserId", "reviewDatasetId", "salesDatasetId", "reviewProductId", "salesProductId",
  status, version, "createdByUserId", "createdAt", "updatedAt"
) ON TABLE public."ProductMapping" TO nusantara_mf02_test;
GRANT UPDATE (status, "updatedAt") ON TABLE public."ProductMapping" TO nusantara_mf02_test;

-- The mapping history trigger inserts the immutable audit event as the invoking
-- runtime role. Grant INSERT columns only; do not grant SELECT/UPDATE/DELETE.
-- The table's FK, CHECK and unique constraints still validate every event.
GRANT INSERT (
  id, "productMappingId", "ownerUserId", "actorUserId", "actorType", "fromStatus",
  "toStatus", reason, "mappingVersion"
) ON TABLE public."ProductMappingStatusEvent" TO nusantara_mf02_test;
GRANT USAGE ON TYPE public."ProductMappingStatus", public."MappingActorType" TO nusantara_mf02_test;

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
    'InsightScope', 'ProductMappingStatus', 'MappingActorType', 'NotificationOutboxEventType', 'NotificationOutboxStatus',
    'ForecastFrequency'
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
    CROSS JOIN LATERAL aclexplode(
      COALESCE(d.datacl, acldefault('d', d.datdba))
    ) acl
    WHERE d.datname <> 'nusantarainsight_ai_test'
      AND acl.grantee = (
        SELECT oid FROM pg_roles WHERE rolname = 'nusantara_mf02_test'
      )
      AND acl.privilege_type IN ('CONNECT', 'CREATE', 'TEMPORARY')
  ) THEN
    RAISE EXCEPTION 'MF-02 runtime role has explicit database privilege outside the target';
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
    permitted := (item.relname = 'Prediction' AND item.privilege_name IN ('SELECT', 'INSERT', 'DELETE'))
      OR (item.relname = 'ForecastModelSelection' AND item.privilege_name IN ('SELECT', 'INSERT', 'UPDATE'))
      OR (item.relname = ANY(allowed_tables)
        AND item.privilege_name IN ('SELECT', 'INSERT', 'DELETE')
        AND NOT (item.relname='Insight' AND item.privilege_name IN ('INSERT','DELETE')));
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
    permitted := (item.relname = 'Prediction' AND item.privilege_name IN ('SELECT', 'INSERT'))
      OR (item.relname = 'ForecastModelSelection' AND item.privilege_name IN ('SELECT', 'INSERT', 'UPDATE'))
      OR (item.relname = ANY(allowed_tables) AND item.privilege_name IN ('SELECT', 'INSERT')
        AND NOT (item.relname='Insight' AND item.privilege_name='INSERT'))
      OR (item.relname='ProductMapping' AND item.privilege_name='SELECT' AND item.attname=ANY(ARRAY[
        'id','ownerUserId','reviewProductId','salesProductId','reviewDatasetId','salesDatasetId',
        'version','lastValidatedAt','lastValidatedByUserId','status','createdByUserId','createdAt','updatedAt'
      ]))
      OR (item.relname='ProductMapping' AND item.privilege_name='INSERT' AND item.attname=ANY(ARRAY[
        'id','ownerUserId','reviewDatasetId','salesDatasetId','reviewProductId','salesProductId',
        'status','version','createdByUserId','createdAt','updatedAt'
      ]))
      OR (item.relname='ProductMapping' AND item.privilege_name='UPDATE' AND item.attname=ANY(ARRAY['status','updatedAt']))
      OR (item.relname='ProductMappingStatusEvent' AND item.privilege_name='INSERT' AND item.attname=ANY(ARRAY[
        'id','productMappingId','ownerUserId','actorUserId','actorType','fromStatus','toStatus','reason','mappingVersion'
      ]))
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
  FOR item IN
    SELECT c.oid, c.relname, privilege_name
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),
                       ('REFERENCES'),('TRIGGER'),('MAINTAIN')) AS p(privilege_name)
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','i','I')
  LOOP
    IF has_table_privilege('nusantara_mf02_lock_owner', item.oid, item.privilege_name) THEN
      RAISE EXCEPTION 'MF-02 lock owner has unexpected table-level privilege on %.%', item.relname, item.privilege_name;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' AND t.typtype<>'p' AND t.typelem=0
      AND has_type_privilege('nusantara_mf02_lock_owner', t.oid, 'USAGE') IS DISTINCT FROM
        (t.typname=ANY(ARRAY['ForecastFrequency','InsightScope','ProductMappingStatus','MappingActorType']))
  ) THEN
    RAISE EXCEPTION 'MF-02 lock function owner type privilege set is invalid';
  END IF;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname IN ('mf02_lock_insight_inputs','mf02_lock_insight_generation','mf02_apply_insight_lifecycle','mf02_mapping_event_stale')) <> 4
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public' AND p.oid=to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
         AND p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner')
         AND p.proconfig=ARRAY['search_path=pg_catalog']
         AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
     ) THEN
    RAISE EXCEPTION 'MF-02 approved source lock function definition is invalid';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public.mf02_lock_insight_generation(text)'::text),
      ('public.mf02_apply_insight_lifecycle(text,jsonb)'::text)
    ) AS approved(signature)
    LEFT JOIN pg_proc p ON p.oid=to_regprocedure(approved.signature)
    WHERE p.oid IS NULL OR NOT p.prosecdef
       OR p.proowner<>(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner')
       OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
       OR p.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql')
  ) THEN
    RAISE EXCEPTION 'MF-02 approved Insight persistence helper definition is invalid';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.oid=to_regprocedure('public.mf02_mapping_event_stale()')
      AND p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_lock_owner')
      AND p.proconfig=ARRAY['search_path=pg_catalog, public, pg_temp']
      AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
  ) THEN
    RAISE EXCEPTION 'MF-02 mapping lifecycle trigger function definition is invalid';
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
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
  LOOP
    permitted := (item.relname='Insight' AND (
      (item.privilege_name='SELECT' AND item.attname=ANY(ARRAY[
        'id','generationKey','productId','ownerUserId','scope','productMappingId','mappingVersion',
        'mappingValidatedAt','mappingReviewProductId','mappingSalesProductId','freq','isActive','isStale',
        'summary','executiveSummary','insights','recommendations','sentimentScore','sentimentAvailable',
        'dominantIssue','demandTrend','demandGrowthPct','riskLevel','healthScore','llmUsed','llmModel',
        'confidence','confidenceLabel','confidenceMessage','confidenceColor','modelVersion','staleAt','staleReason','createdAt','updatedAt'
      ]))
      OR (item.privilege_name='INSERT' AND item.attname=ANY(ARRAY[
        'id','generationKey','productId','scope','productMappingId','mappingVersion','mappingValidatedAt',
        'mappingReviewProductId','mappingSalesProductId','isActive','isStale','summary','executiveSummary',
        'insights','recommendations','sentimentScore','sentimentAvailable','dominantIssue','demandTrend',
        'demandGrowthPct','riskLevel','healthScore','llmUsed','llmModel','confidence','confidenceLabel',
        'confidenceMessage','confidenceColor','freq','modelVersion','createdAt','updatedAt'
      ]))
      OR (item.privilege_name='UPDATE' AND item.attname=ANY(ARRAY['id','isActive','isStale','staleAt','staleReason','updatedAt']))
    )) OR (item.relname='ProductMappingStatusEvent' AND item.privilege_name='INSERT'
      AND item.attname=ANY(ARRAY['id','productMappingId','ownerUserId','actorUserId','actorType','fromStatus','toStatus','reason','mappingVersion']))
      OR (item.privilege_name='SELECT' AND (
      (item.relname='Product' AND item.attname=ANY(ARRAY['id','name','userId','datasetId']))
      OR (item.relname='Dataset' AND item.attname=ANY(ARRAY['id','ownerUserId','type','status']))
      OR (item.relname='ProductMapping' AND item.attname=ANY(ARRAY[
        'id','ownerUserId','reviewProductId','salesProductId','reviewDatasetId','salesDatasetId',
        'version','lastValidatedAt','status','lastValidatedByUserId','createdByUserId','createdAt','updatedAt'
      ]))
      OR (item.relname IN ('Sales','Review','KeywordSummary') AND item.attname=ANY(ARRAY['id','productId']))
      OR (item.relname='Prediction' AND item.attname=ANY(ARRAY['id','productId','freq']))
      OR (item.relname='ForecastModelSelection' AND item.attname=ANY(ARRAY['id','productId','frequency']))
    )) OR (
      item.privilege_name = 'UPDATE'
      AND item.attname = 'id'
      AND item.relname = ANY(ARRAY[
        'Product',
        'Dataset',
        'ProductMapping',
        'Sales',
        'Prediction',
        'ForecastModelSelection',
        'Review',
        'KeywordSummary',
        'Insight'
      ])
    );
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
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.oid <> ALL(ARRAY[
        to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
        to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
        to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid,
       to_regprocedure('public.mf02_mapping_event_stale()')::oid
      ])
      AND NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        WHERE t.tgfoid = p.oid
          AND NOT t.tgisinternal
      )
      AND (
        EXISTS (
          SELECT 1
          FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
          WHERE x.grantee = 0
            AND x.privilege_type = 'EXECUTE'
        )
        OR EXISTS (
          SELECT 1
          FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
          WHERE x.grantee = (
            SELECT oid FROM pg_roles
            WHERE rolname = 'nusantara_mf02_test'
          )
            AND x.privilege_type = 'EXECUTE'
        )
      )
  ) THEN
    RAISE EXCEPTION 'MF-02 runtime role or PUBLIC has function EXECUTE on public functions';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid=ANY(ARRAY[
      to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
      to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
      to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid,
    ]) AND (has_function_privilege('nusantara_mf02_test',p.oid,'EXECUTE') IS DISTINCT FROM true
      OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
        WHERE x.grantee=0 AND x.privilege_type='EXECUTE')
      OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
        WHERE x.grantee=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_test')
          AND (x.privilege_type<>'EXECUTE' OR x.is_grantable
            OR pg_get_userbyid(x.grantor) IS DISTINCT FROM 'nusantara_mf02_lock_owner')))
  ) THEN RAISE EXCEPTION 'MF-02 approved helper function access is invalid'; END IF;
END
$$;

COMMIT;
