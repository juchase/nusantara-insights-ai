-- PostgreSQL 18.2 disposable-only proof for the MF-02 persistence owner.
-- Run after the normal disposable bootstrap, full migration chain, and runtime
-- DML allowlist provisioning. This script deliberately does NOT implement the
-- lifecycle. The apply function is fail-closed and marked POC-only.
\set ON_ERROR_STOP on
\if :{?mf02_server_address}
\else
\echo 'MF-02 persistence POC refused: expected disposable server address is required'
\quit 1
\endif

SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
DO $$
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'
     OR current_user IS DISTINCT FROM 'postgres'
     OR session_user IS DISTINCT FROM 'postgres'
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='postgres' AND rolsuper)
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002
     OR current_schema() IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'MF-02 persistence POC refused: disposable target identity mismatch';
  END IF;
END
$$;

BEGIN;

DO $$
DECLARE
  v_owner oid;
  v_role pg_roles%ROWTYPE;
BEGIN
  SELECT oid INTO v_owner FROM pg_roles WHERE rolname='nusantara_mf02_insight_persistence_owner';
  IF v_owner IS NULL THEN
    EXECUTE 'CREATE ROLE nusantara_mf02_insight_persistence_owner '
      || 'NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT';
    SELECT oid INTO v_owner FROM pg_roles WHERE rolname='nusantara_mf02_insight_persistence_owner';
  ELSE
    SELECT * INTO STRICT v_role FROM pg_roles WHERE oid=v_owner;
    IF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreatedb OR v_role.rolcreaterole
       OR v_role.rolreplication OR v_role.rolbypassrls OR v_role.rolinherit
       OR v_role.rolconfig IS NOT NULL THEN
      RAISE EXCEPTION 'MF-02 persistence POC refused: persistence owner attributes are unsafe';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member=v_owner OR roleid=v_owner) THEN
      RAISE EXCEPTION 'MF-02 persistence POC refused: persistence owner has role membership';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) x
      WHERE d.defaclrole=v_owner AND d.defaclobjtype='f'
        AND (x.privilege_type='EXECUTE' AND x.grantee<>v_owner)
    ) THEN
      RAISE EXCEPTION 'MF-02 persistence POC refused: persistence owner function defaults are unsafe';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_database WHERE datdba=v_owner)
       OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner=v_owner)
       OR EXISTS (SELECT 1 FROM pg_class WHERE relowner=v_owner)
       OR EXISTS (SELECT 1 FROM pg_type WHERE typowner=v_owner)
       OR EXISTS (
         SELECT 1 FROM pg_proc p
         WHERE p.proowner=v_owner
           AND p.oid NOT IN (
             to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
             to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid
           )
       ) THEN
      RAISE EXCEPTION 'MF-02 persistence POC refused: persistence owner owns unapproved objects';
    END IF;
  END IF;
END
$$;

-- Runtime Insight writes move behind the approved SECURITY DEFINER boundary.
-- Revoke only this role's prior grants on the exact target table.
REVOKE INSERT, DELETE ON TABLE public."Insight" FROM nusantara_mf02_test;

GRANT USAGE ON SCHEMA public TO nusantara_mf02_insight_persistence_owner;
GRANT SELECT (id, "userId") ON TABLE public."Product" TO nusantara_mf02_insight_persistence_owner;
GRANT UPDATE (id) ON TABLE public."Product" TO nusantara_mf02_insight_persistence_owner;
GRANT SELECT (id, "ownerUserId", type, status) ON TABLE public."Dataset" TO nusantara_mf02_insight_persistence_owner;
GRANT SELECT (
  id, "ownerUserId", "reviewDatasetId", "salesDatasetId", "reviewProductId", "salesProductId",
  status, version, "createdByUserId", "lastValidatedByUserId", "lastValidatedAt", "createdAt", "updatedAt"
) ON TABLE public."ProductMapping" TO nusantara_mf02_insight_persistence_owner;
GRANT UPDATE (id) ON TABLE public."ProductMapping" TO nusantara_mf02_insight_persistence_owner;
GRANT SELECT (
  id, "generationKey", "productId", "ownerUserId", scope, "productMappingId", "mappingVersion",
  "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId", freq, "isActive", "isStale"
) ON TABLE public."Insight" TO nusantara_mf02_insight_persistence_owner;
GRANT INSERT (
  id, "generationKey", "productId", "ownerUserId", scope, "productMappingId", "mappingVersion",
  "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId", "isActive", "isStale",
  summary, "executiveSummary", insights, recommendations, "sentimentScore", "sentimentAvailable",
  "dominantIssue", "demandTrend", "demandGrowthPct", "riskLevel", "healthScore", "llmUsed", "llmModel",
  confidence, "confidenceLabel", "confidenceMessage", "confidenceColor", freq, "modelVersion", "createdAt", "updatedAt"
) ON TABLE public."Insight" TO nusantara_mf02_insight_persistence_owner;
GRANT UPDATE (id, "isActive", "isStale", "staleAt", "staleReason", "updatedAt")
  ON TABLE public."Insight" TO nusantara_mf02_insight_persistence_owner;
GRANT USAGE ON TYPE public."InsightScope", public."ProductMappingStatus"
  TO nusantara_mf02_insight_persistence_owner;

-- CREATE is temporary and used only while the superuser session SET ROLEs to
-- the non-login owner. It is revoked before the final assertions.
GRANT CREATE ON SCHEMA public TO nusantara_mf02_insight_persistence_owner;
SET ROLE nusantara_mf02_insight_persistence_owner;

CREATE OR REPLACE FUNCTION public.mf02_lock_insight_generation(p_generation_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $mf02_lock_insight_generation$
DECLARE
  v_found boolean;
BEGIN
  IF p_generation_key IS NULL OR length(p_generation_key) < 1 OR length(p_generation_key) > 160 THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='MF02 generation lock request is invalid';
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM public."Insight" i WHERE i."generationKey"=p_generation_key
  ) INTO v_found;
  IF v_found THEN
    PERFORM i.id FROM public."Insight" i
    WHERE i."generationKey"=p_generation_key FOR UPDATE;
  END IF;
  RETURN v_found;
END
$mf02_lock_insight_generation$;

CREATE OR REPLACE FUNCTION public.mf02_apply_insight_lifecycle(p_action text, p_candidate jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $mf02_apply_insight_lifecycle$
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('INSERT','REACTIVATE')
     OR p_candidate IS NULL OR jsonb_typeof(p_candidate)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='MF02 persistence POC request is invalid';
  END IF;
  -- Prove static, qualified application-object access under the function owner.
  PERFORM i.id FROM public."Insight" i WHERE false;
  RAISE EXCEPTION USING ERRCODE='0A000', MESSAGE='MF02 persistence POC helper is not lifecycle-enabled';
END
$mf02_apply_insight_lifecycle$;

REVOKE EXECUTE ON FUNCTION public.mf02_lock_insight_generation(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.mf02_apply_insight_lifecycle(text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mf02_lock_insight_generation(text) TO nusantara_mf02_test;
GRANT EXECUTE ON FUNCTION public.mf02_apply_insight_lifecycle(text,jsonb) TO nusantara_mf02_test;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM nusantara_mf02_insight_persistence_owner;

DO $$
DECLARE
  v_owner oid := (SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_insight_persistence_owner');
  v_runtime oid := (SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_test');
  v_functions oid[] := ARRAY[
    to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
    to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid
  ];
  v_function record;
  v_expected_insert text[] := ARRAY[
    'id','generationKey','productId','ownerUserId','scope','productMappingId','mappingVersion',
    'mappingValidatedAt','mappingReviewProductId','mappingSalesProductId','isActive','isStale',
    'summary','executiveSummary','insights','recommendations','sentimentScore','sentimentAvailable',
    'dominantIssue','demandTrend','demandGrowthPct','riskLevel','healthScore','llmUsed','llmModel',
    'confidence','confidenceLabel','confidenceMessage','confidenceColor','freq','modelVersion','createdAt','updatedAt'
  ];
  v_expected_insight_select text[] := ARRAY[
    'id','generationKey','productId','ownerUserId','scope','productMappingId','mappingVersion',
    'mappingValidatedAt','mappingReviewProductId','mappingSalesProductId','freq','isActive','isStale'
  ];
  v_expected_update text[] := ARRAY['id','isActive','isStale','staleAt','staleReason','updatedAt'];
  v_col record;
BEGIN
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname IN ('mf02_lock_insight_generation','mf02_apply_insight_lifecycle')) <> 2
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public' AND p.proname='mf02_lock_insight_generation'
         AND p.oid<>to_regprocedure('public.mf02_lock_insight_generation(text)'))
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public' AND p.proname='mf02_apply_insight_lifecycle'
         AND p.oid<>to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')) THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: helper signature or overload set';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles r WHERE r.oid=v_owner
      AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
        OR r.rolbypassrls OR r.rolinherit OR r.rolconfig IS NOT NULL)
  ) OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member=v_owner OR roleid=v_owner)
     OR EXISTS (SELECT 1 FROM pg_database WHERE datdba=v_owner)
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner=v_owner)
     OR EXISTS (SELECT 1 FROM pg_class WHERE relowner=v_owner)
     OR EXISTS (SELECT 1 FROM pg_type WHERE typowner=v_owner)
     OR (SELECT count(*) FROM pg_proc WHERE proowner=v_owner AND oid=ANY(v_functions))<>2
     OR (SELECT count(*) FROM pg_proc WHERE proowner=v_owner)<>2 THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: owner attributes, membership, or ownership';
  END IF;
  IF has_schema_privilege(v_owner,'public','CREATE')
     OR NOT has_schema_privilege(v_owner,'public','USAGE') THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: owner schema privilege set';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) x
    WHERE n.nspname='public' AND x.grantee=v_owner
      AND (x.privilege_type<>'USAGE' OR x.grantor<>(SELECT oid FROM pg_roles WHERE rolname='postgres') OR x.is_grantable)
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) x
    WHERE n.nspname='public' AND x.grantee=v_owner AND x.privilege_type='USAGE'
      AND x.grantor=(SELECT oid FROM pg_roles WHERE rolname='postgres') AND NOT x.is_grantable
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: owner schema ACL/grantor'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p WHERE p.oid=ANY(v_functions)
      AND (p.proowner<>v_owner OR NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
        OR p.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql'))
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: SECURITY DEFINER metadata'; END IF;

  FOR v_function IN SELECT unnest(v_functions) AS oid LOOP
    IF NOT has_function_privilege(v_runtime,v_function.oid,'EXECUTE')
       OR EXISTS (
         SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
         WHERE p.oid=v_function.oid AND x.grantee=0 AND x.privilege_type='EXECUTE'
       ) OR EXISTS (
         SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
         WHERE p.oid=v_function.oid AND x.grantee=v_runtime
           AND (x.privilege_type<>'EXECUTE' OR x.is_grantable OR x.grantor<>v_owner)
       ) OR EXISTS (
         SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
         WHERE p.oid=v_function.oid AND x.grantee NOT IN (p.proowner,v_runtime)
       ) OR NOT EXISTS (
         SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
         WHERE p.oid=v_function.oid AND x.grantee=v_runtime AND x.privilege_type='EXECUTE'
           AND NOT x.is_grantable AND x.grantor=v_owner
       ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: runtime function ACL/grantor'; END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND has_function_privilege(v_runtime,p.oid,'EXECUTE')
      AND p.oid<>ALL(v_functions)
      AND p.oid<>to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: runtime function EXECUTE outside allowlist'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
    WHERE n.nspname='public' AND x.grantee=v_runtime AND p.oid<>ALL(v_functions)
      AND p.oid<>to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: runtime direct function ACL outside allowlist'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND has_function_privilege(v_owner,p.oid,'EXECUTE')
      AND p.oid<>ALL(v_functions)
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
    WHERE n.nspname='public' AND x.grantee=v_owner AND p.oid<>ALL(v_functions)
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: owner function EXECUTE outside allowlist'; END IF;

  IF has_table_privilege(v_runtime,'public."Insight"','INSERT')
     OR has_table_privilege(v_runtime,'public."Insight"','UPDATE')
     OR has_table_privilege(v_runtime,'public."Insight"','DELETE')
     OR has_table_privilege(v_runtime,'public."Product"','UPDATE')
     OR has_table_privilege(v_runtime,'public."ProductMapping"','UPDATE') THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: forbidden runtime table privilege';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND c.relname='Insight'
      AND has_column_privilege(v_runtime,c.oid,a.attnum,'INSERT')
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: runtime Insight column INSERT'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND (
      (c.relname='Insight' AND has_column_privilege(v_runtime,c.oid,a.attnum,'INSERT'))
      OR (c.relname IN ('Insight','Product','ProductMapping')
        AND has_column_privilege(v_runtime,c.oid,a.attnum,'UPDATE'))
    )
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: runtime column DML privilege'; END IF;
  IF has_table_privilege(v_runtime,'public."_prisma_migrations"','SELECT')
     OR has_table_privilege(v_runtime,'public."_prisma_migrations"','INSERT')
     OR has_table_privilege(v_runtime,'public."_prisma_migrations"','UPDATE')
     OR has_table_privilege(v_runtime,'public."_prisma_migrations"','DELETE') THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: runtime migration-table access';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND (
      (c.relname='Product' AND has_column_privilege(v_owner,c.oid,a.attnum,'UPDATE') IS DISTINCT FROM (a.attname='id'))
      OR (c.relname='ProductMapping' AND has_column_privilege(v_owner,c.oid,a.attnum,'UPDATE') IS DISTINCT FROM (a.attname='id'))
      OR (c.relname='Insight' AND has_column_privilege(v_owner,c.oid,a.attnum,'UPDATE') IS DISTINCT FROM
        (a.attname=ANY(ARRAY['id','isActive','isStale','staleAt','staleReason','updatedAt'])))
    )
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: owner UPDATE column allowlist'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname IN ('Insight','Product','Dataset','ProductMapping')
      AND c.relkind IN ('r','p')
      AND EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(priv)
        WHERE has_table_privilege(v_owner,c.oid,p.priv))
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: owner table-level privilege'; END IF;
  FOR v_col IN
    SELECT c.relname, a.attname, p.privilege_name,
      has_column_privilege(v_owner,c.oid,a.attnum,p.privilege_name) AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('REFERENCES')) p(privilege_name)
    WHERE n.nspname='public' AND c.relname IN ('Product','Dataset','ProductMapping','Insight')
  LOOP
    IF v_col.allowed IS DISTINCT FROM CASE
      WHEN v_col.privilege_name='SELECT' AND v_col.relname='Product'
        THEN v_col.attname=ANY(ARRAY['id','userId'])
      WHEN v_col.privilege_name='SELECT' AND v_col.relname='Dataset'
        THEN v_col.attname=ANY(ARRAY['id','ownerUserId','type','status'])
      WHEN v_col.privilege_name='SELECT' AND v_col.relname='ProductMapping' THEN true
      WHEN v_col.privilege_name='SELECT' AND v_col.relname='Insight'
        THEN v_col.attname=ANY(v_expected_insight_select)
      WHEN v_col.privilege_name='INSERT' AND v_col.relname='Insight'
        THEN v_col.attname=ANY(v_expected_insert)
      WHEN v_col.privilege_name='UPDATE' AND v_col.relname IN ('Product','ProductMapping')
        THEN v_col.attname='id'
      WHEN v_col.privilege_name='UPDATE' AND v_col.relname='Insight'
        THEN v_col.attname=ANY(v_expected_update)
      ELSE false END THEN
      RAISE EXCEPTION 'MF-02 persistence POC failed: owner column privilege %.%.%',
        v_col.relname,v_col.attname,v_col.privilege_name;
    END IF;
  END LOOP;
  IF has_database_privilege(v_owner,current_database(),'CONNECT')
     OR has_database_privilege(v_owner,current_database(),'CREATE')
     OR has_database_privilege(v_owner,current_database(),'TEMPORARY') THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: owner database privilege';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      CROSS JOIN LATERAL aclexplode(a.attacl) x
    WHERE n.nspname='public' AND c.relname IN ('Insight','Product','Dataset','ProductMapping')
      AND x.grantee=v_owner
      AND (x.grantor<>(SELECT oid FROM pg_roles WHERE rolname='postgres') OR x.is_grantable
        OR NOT ((c.relname='Product' AND x.privilege_type='SELECT' AND a.attname=ANY(ARRAY['id','userId']))
          OR (c.relname='Dataset' AND x.privilege_type='SELECT' AND a.attname=ANY(ARRAY['id','ownerUserId','type','status']))
          OR (c.relname='ProductMapping' AND x.privilege_type='SELECT')
          OR (c.relname='Insight' AND x.privilege_type='SELECT' AND a.attname=ANY(v_expected_insight_select))
          OR (c.relname='Insight' AND x.privilege_type='INSERT' AND a.attname=ANY(v_expected_insert))
          OR (c.relname IN ('Product','ProductMapping') AND x.privilege_type='UPDATE' AND a.attname='id')
          OR (c.relname='Insight' AND x.privilege_type='UPDATE' AND a.attname=ANY(v_expected_update))))
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: owner column ACL/grantor'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' AND t.typtype<>'p' AND t.typelem=0
      AND has_type_privilege(v_owner,t.oid,'USAGE') IS DISTINCT FROM
        (t.typname=ANY(ARRAY['InsightScope','ProductMappingStatus']))
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: owner type USAGE allowlist'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl,acldefault('T',t.typowner))) x
    WHERE n.nspname='public' AND x.grantee=v_owner
      AND (t.typname NOT IN ('InsightScope','ProductMappingStatus') OR x.privilege_type<>'USAGE'
        OR x.grantor<>(SELECT oid FROM pg_roles WHERE rolname='postgres') OR x.is_grantable)
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: owner type ACL/grantor'; END IF;
  IF has_table_privilege(v_runtime,'public."Insight"','INSERT')
     OR has_table_privilege(v_runtime,'public."Insight"','DELETE') THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: runtime Insight table privilege';
  END IF;
  IF EXISTS (
    SELECT 1 FROM aclexplode(COALESCE((SELECT relacl FROM pg_class WHERE oid='public."Insight"'::regclass),
      acldefault('r',(SELECT relowner FROM pg_class WHERE oid='public."Insight"'::regclass)))) x
    WHERE x.grantee=v_runtime AND x.privilege_type IN ('INSERT','DELETE')
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: runtime Insight ACL remains'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p WHERE p.oid=ANY(v_functions)
      AND pg_get_functiondef(p.oid) ~* '\mEXECUTE\s+(format|p_candidate)'
  ) THEN RAISE EXCEPTION 'MF-02 persistence POC failed: dynamic SQL present'; END IF;
  IF (SELECT count(*) FROM pg_proc p WHERE p.oid=ANY(v_functions)
      AND pg_get_functiondef(p.oid) LIKE '%public."Insight"%')<>2 THEN
    RAISE EXCEPTION 'MF-02 persistence POC failed: application object is not schema-qualified';
  END IF;
  RAISE NOTICE 'MF-02 persistence POC PASS: owner, exact signatures, SECURITY DEFINER, search_path, ACL, grantor and effective privileges verified';
END
$$;

COMMIT;
