-- MF04 disposable Insight persistence helper provisioning.
-- This is NOT a Prisma migration and must only be run against the guarded
-- local MF04 test database as the postgres administrator.
\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  db_owner text;
  runtime_role oid;
  lock_owner oid;
  role_row pg_roles%ROWTYPE;
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_mf04_pgtest_01'
     OR inet_server_port() IS DISTINCT FROM 5433
     OR host(inet_server_addr()) IS DISTINCT FROM '127.0.0.1'
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002 THEN
    RAISE EXCEPTION 'MF04 Insight provisioning refused: target must be local PostgreSQL 18.2 on 127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01';
  END IF;
  IF session_user IS DISTINCT FROM 'postgres' OR current_user IS DISTINCT FROM 'postgres'
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'MF04 Insight provisioning refused: connect as postgres superuser';
  END IF;
  SELECT pg_get_userbyid(datdba) INTO db_owner
  FROM pg_database WHERE datname=current_database();
  IF db_owner NOT IN ('postgres','juchase','nusantara_mf04_pgtest') THEN
    RAISE EXCEPTION 'MF04 Insight provisioning refused: database owner is outside the reviewed local allowlist';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='public')
     OR to_regclass('public."Product"') IS NULL
     OR to_regclass('public."Dataset"') IS NULL
     OR to_regclass('public."Insight"') IS NULL
     OR to_regclass('public."ProductMapping"') IS NULL
     OR to_regclass('public."Sales"') IS NULL
     OR to_regclass('public."Prediction"') IS NULL
     OR to_regclass('public."ForecastModelSelection"') IS NULL
     OR to_regclass('public."Review"') IS NULL
     OR to_regclass('public."KeywordSummary"') IS NULL
     OR to_regtype('public."ForecastFrequency"') IS NULL
     OR to_regtype('public."InsightScope"') IS NULL
     OR to_regtype('public."ProductMappingStatus"') IS NULL THEN
    RAISE EXCEPTION 'MF04 Insight provisioning refused: required MF04 schema objects are missing';
  END IF;

  SELECT oid INTO runtime_role FROM pg_roles WHERE rolname='nusantara_mf04_pgtest';
  IF runtime_role IS NULL THEN
    RAISE EXCEPTION 'MF04 Insight provisioning refused: runtime role is missing';
  END IF;
  SELECT * INTO role_row FROM pg_roles WHERE oid=runtime_role;
  IF NOT role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreatedb
     OR role_row.rolcreaterole OR role_row.rolreplication OR role_row.rolbypassrls
     OR role_row.rolinherit OR role_row.rolconfig IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member=runtime_role OR roleid=runtime_role) THEN
    RAISE EXCEPTION 'MF04 Insight provisioning refused: runtime role attributes or memberships are unsafe';
  END IF;

  SELECT oid INTO lock_owner FROM pg_roles WHERE rolname='nusantara_mf04_lock_owner';
  IF lock_owner IS NULL THEN
    EXECUTE 'CREATE ROLE nusantara_mf04_lock_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT';
    SELECT oid INTO lock_owner FROM pg_roles WHERE rolname='nusantara_mf04_lock_owner';
  ELSE
    SELECT * INTO role_row FROM pg_roles WHERE oid=lock_owner;
    IF role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreatedb OR role_row.rolcreaterole
       OR role_row.rolreplication OR role_row.rolbypassrls OR role_row.rolinherit OR role_row.rolconfig IS NOT NULL
       OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member=lock_owner OR roleid=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_database WHERE datdba=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_class WHERE relowner=lock_owner)
       OR EXISTS (SELECT 1 FROM pg_type WHERE typowner=lock_owner AND typelem=0 AND typtype<>'p')
       OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner=lock_owner AND p.oid <> ALL(array_remove(ARRAY[
          to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
          to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
          to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid
       ], NULL))) THEN
      RAISE EXCEPTION 'MF04 Insight provisioning refused: lock-owner role has unsafe attributes or owns unexpected objects';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = ANY(ARRAY[
      to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
      to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
      to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid
    ]) AND p.proowner <> lock_owner
  ) THEN
    RAISE EXCEPTION 'MF04 Insight provisioning refused: an existing helper has an unapproved owner';
  END IF;
END
$$;

-- Narrow, direct privileges for the NOLOGIN SECURITY DEFINER owner.
GRANT USAGE ON SCHEMA public TO nusantara_mf04_lock_owner;
GRANT SELECT (id, name, "userId", "datasetId") ON TABLE public."Product" TO nusantara_mf04_lock_owner;
GRANT SELECT (id, "ownerUserId", type, status) ON TABLE public."Dataset" TO nusantara_mf04_lock_owner;
GRANT SELECT (id, "ownerUserId", "reviewProductId", "salesProductId", "reviewDatasetId", "salesDatasetId",
              version, "lastValidatedAt", status, "lastValidatedByUserId", "createdByUserId", "createdAt", "updatedAt")
  ON TABLE public."ProductMapping" TO nusantara_mf04_lock_owner;
GRANT SELECT (id, "productId") ON TABLE public."Sales" TO nusantara_mf04_lock_owner;
GRANT SELECT (id, "productId", freq) ON TABLE public."Prediction" TO nusantara_mf04_lock_owner;
GRANT SELECT (id, "productId", frequency) ON TABLE public."ForecastModelSelection" TO nusantara_mf04_lock_owner;
GRANT SELECT (id, "productId") ON TABLE public."Review" TO nusantara_mf04_lock_owner;
GRANT SELECT (id, "productId") ON TABLE public."KeywordSummary" TO nusantara_mf04_lock_owner;
GRANT UPDATE (id) ON TABLE public."Product", public."Dataset", public."ProductMapping", public."Sales",
  public."Prediction", public."ForecastModelSelection", public."Review", public."KeywordSummary"
  TO nusantara_mf04_lock_owner;
GRANT USAGE ON TYPE public."ForecastFrequency", public."InsightScope", public."ProductMappingStatus"
  TO nusantara_mf04_lock_owner;
GRANT SELECT (
  id, "generationKey", "productId", "ownerUserId", scope, "productMappingId", "mappingVersion",
  "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId", freq, "isActive", "isStale",
  summary, "executiveSummary", insights, recommendations, "sentimentScore", "sentimentAvailable",
  "dominantIssue", "demandTrend", "demandGrowthPct", "riskLevel", "healthScore", "llmUsed", "llmModel",
  confidence, "confidenceLabel", "confidenceMessage", "confidenceColor", "modelVersion",
  "staleAt", "staleReason", "createdAt", "updatedAt"
) ON TABLE public."Insight" TO nusantara_mf04_lock_owner;
GRANT INSERT (
  id, "generationKey", "productId", scope, "productMappingId", "mappingVersion", "mappingValidatedAt",
  "mappingReviewProductId", "mappingSalesProductId", "isActive", "isStale", summary, "executiveSummary",
  insights, recommendations, "sentimentScore", "sentimentAvailable", "dominantIssue", "demandTrend",
  "demandGrowthPct", "riskLevel", "healthScore", "llmUsed", "llmModel", confidence, "confidenceLabel",
  "confidenceMessage", "confidenceColor", freq, "modelVersion", "createdAt", "updatedAt"
) ON TABLE public."Insight" TO nusantara_mf04_lock_owner;
GRANT UPDATE (id, "isActive", "isStale", "staleAt", "staleReason", "updatedAt")
  ON TABLE public."Insight" TO nusantara_mf04_lock_owner;

-- CREATE is temporary and granted only to the NOLOGIN function owner.
GRANT CREATE ON SCHEMA public TO nusantara_mf04_lock_owner;
SET ROLE nusantara_mf04_lock_owner;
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
REVOKE EXECUTE ON FUNCTION public.mf02_lock_insight_inputs(jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.mf02_lock_insight_generation(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.mf02_apply_insight_lifecycle(text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mf02_lock_insight_inputs(jsonb) TO nusantara_mf04_pgtest;
GRANT EXECUTE ON FUNCTION public.mf02_lock_insight_generation(text) TO nusantara_mf04_pgtest;
GRANT EXECUTE ON FUNCTION public.mf02_apply_insight_lifecycle(text,jsonb) TO nusantara_mf04_pgtest;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM nusantara_mf04_lock_owner;

DO $$
DECLARE
  expected_owner oid := (SELECT oid FROM pg_roles WHERE rolname='nusantara_mf04_lock_owner');
  runtime_oid oid := (SELECT oid FROM pg_roles WHERE rolname='nusantara_mf04_pgtest');
  item record;
BEGIN
  IF has_schema_privilege('nusantara_mf04_lock_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'MF04 Insight provisioning failed: lock owner retained CREATE on public';
  END IF;
  FOR item IN
    SELECT * FROM (VALUES
      ('public.mf02_lock_insight_inputs(jsonb)'::text),
      ('public.mf02_lock_insight_generation(text)'::text),
      ('public.mf02_apply_insight_lifecycle(text,jsonb)'::text)
    ) AS approved(signature)
  LOOP
    IF to_regprocedure(item.signature) IS NULL THEN
      RAISE EXCEPTION 'MF04 Insight provisioning failed: helper % is missing', item.signature;
    END IF;
    IF (SELECT p.proowner FROM pg_proc p WHERE p.oid=to_regprocedure(item.signature)) <> expected_owner
       OR NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid=to_regprocedure(item.signature))
       OR (SELECT p.proconfig FROM pg_proc p WHERE p.oid=to_regprocedure(item.signature)) IS DISTINCT FROM ARRAY['search_path=pg_catalog']
       OR NOT has_function_privilege(runtime_oid, to_regprocedure(item.signature), 'EXECUTE')
       OR EXISTS (
         SELECT 1
         FROM pg_proc p
         CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
         WHERE p.oid=to_regprocedure(item.signature)
           AND acl.grantee=0
           AND acl.privilege_type='EXECUTE'
       ) THEN
      RAISE EXCEPTION 'MF04 Insight provisioning failed: helper % ownership, security, or ACL is invalid', item.signature;
    END IF;
  END LOOP;
END
$$;

COMMIT;
