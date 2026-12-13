-- Read-only catalog assertions for the disposable MF-02 PostgreSQL service.
\set ON_ERROR_STOP on
\if :{?mf02_server_address}
\else
\echo 'MF-02 final verification refused: expected disposable server address is required'
\quit 1
\endif
\if :{?mf02_expected_migration_count}
\else
\echo 'MF-02 final verification refused: expected migration count is required'
\quit 1
\endif
SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
SELECT set_config('mf02.expected_migration_count', :'mf02_expected_migration_count', false) AS ignored \gset

DO $$
DECLARE
  target_oid oid;
  expected_count integer;
  applied_count integer;
  migration_row_count integer;
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'
     OR current_user IS DISTINCT FROM 'postgres'
     OR session_user IS DISTINCT FROM 'postgres'
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002 THEN
    RAISE EXCEPTION 'MF-02 final verification refused: administrator target identity mismatch';
  END IF;
  expected_count := current_setting('mf02.expected_migration_count')::integer;
  SELECT oid INTO STRICT target_oid FROM pg_database WHERE datname='nusantarainsight_ai_test';
  IF pg_get_userbyid((SELECT datdba FROM pg_database WHERE oid=target_oid)) <> 'postgres' THEN
    RAISE EXCEPTION 'MF-02 final verification failed: database owner';
  END IF;
  IF (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='public')
       NOT IN ('postgres','pg_database_owner') THEN
    RAISE EXCEPTION 'MF-02 final verification failed: public schema owner';
  END IF;
  SELECT count(*) INTO applied_count FROM public."_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  SELECT count(*) INTO migration_row_count FROM public."_prisma_migrations";
  IF applied_count <> expected_count
     OR migration_row_count <> expected_count
     OR EXISTS (SELECT 1 FROM public."_prisma_migrations" WHERE rolled_back_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public."_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL) THEN
    RAISE EXCEPTION 'MF-02 final verification failed: migration history';
  END IF;
  IF (
    SELECT count(*)
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'DatasetProcessingStageAttempt'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attname = ANY(ARRAY[
        'actualModelUsed', 'fallbackOccurred', 'fallbackReasonCode', 'actualEffectiveParameters'
      ])
  ) <> 4 THEN
    RAISE EXCEPTION 'MF-02 final verification failed: stage attempt execution metadata columns';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_database d
    WHERE has_database_privilege('nusantara_mf02_test', d.oid, 'CREATE')
       OR has_database_privilege('nusantara_mf02_test', d.oid, 'TEMPORARY')
       OR (d.oid <> target_oid AND has_database_privilege('nusantara_mf02_test', d.oid, 'CONNECT'))
       OR (d.oid = target_oid AND NOT has_database_privilege('nusantara_mf02_test', d.oid, 'CONNECT'))
       OR has_database_privilege('nusantara_mf02_migrator', d.oid, 'CREATE')
       OR (d.oid <> target_oid AND (has_database_privilege('nusantara_mf02_migrator', d.oid, 'CONNECT')
          OR has_database_privilege('nusantara_mf02_migrator', d.oid, 'TEMPORARY')))
       OR (d.oid = target_oid AND (NOT has_database_privilege('nusantara_mf02_migrator', d.oid, 'CONNECT')
          OR NOT has_database_privilege('nusantara_mf02_migrator', d.oid, 'TEMPORARY')))
  ) THEN RAISE EXCEPTION 'MF-02 final verification failed: effective database privileges'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname IN ('nusantara_mf02_migrator','nusantara_mf02_test')
      AND (NOT r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
        OR r.rolreplication OR r.rolbypassrls OR r.rolinherit OR r.rolconfig IS NOT NULL)
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.member IN (SELECT oid FROM pg_roles WHERE rolname IN ('nusantara_mf02_migrator','nusantara_mf02_test'))
       OR m.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('nusantara_mf02_migrator','nusantara_mf02_test'))
  ) THEN RAISE EXCEPTION 'MF-02 final verification failed: role security'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S')
      AND pg_get_userbyid(c.relowner) NOT IN ('juchase','postgres','nusantara_mf02_migrator')
  ) OR EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' AND t.typtype<>'p'
      AND pg_get_userbyid(t.typowner) NOT IN ('juchase','postgres','nusantara_mf02_migrator')
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public'
      AND pg_get_userbyid(p.proowner) NOT IN ('juchase','postgres','nusantara_mf02_migrator')
      AND p.oid NOT IN (
        SELECT allowed.oid
        FROM unnest(ARRAY[
          to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
          to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
          to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid
        ]) AS allowed(oid)
        WHERE allowed.oid IS NOT NULL
      )
  ) THEN RAISE EXCEPTION 'MF-02 final verification failed: public object owner'; END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      (to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid),
      (to_regprocedure('public.mf02_lock_insight_generation(text)')::oid),
      (to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid)
    ) AS expected(oid)
    LEFT JOIN pg_proc p ON p.oid=expected.oid
    WHERE expected.oid IS NULL
       OR p.oid IS NULL
       OR p.pronamespace <> 'public'::regnamespace
       OR pg_get_userbyid(p.proowner) <> 'nusantara_mf02_lock_owner'
       OR NOT p.prosecdef
  )
  THEN RAISE EXCEPTION 'MF-02 final verification failed: lock function ownership'; END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public'
      AND (
        EXISTS (
          SELECT 1
          FROM aclexplode(COALESCE(p.proacl, acldefault('f',p.proowner))) x
          WHERE x.grantee=0 AND x.privilege_type='EXECUTE'
        )
        OR (
          p.oid NOT IN (
            SELECT approved.oid
            FROM unnest(ARRAY[
              to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
              to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
              to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid
            ]) AS approved(oid)
            WHERE approved.oid IS NOT NULL
          )
          AND (
            has_function_privilege('nusantara_mf02_test',p.oid,'EXECUTE')
            OR EXISTS (
              SELECT 1
              FROM aclexplode(COALESCE(p.proacl, acldefault('f',p.proowner))) x
              WHERE x.grantee=(SELECT oid FROM pg_roles WHERE rolname='nusantara_mf02_test')
                AND x.privilege_type='EXECUTE'
            )
          )
        )
      )
  ) THEN RAISE EXCEPTION 'MF-02 final verification failed: function EXECUTE'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r JOIN pg_default_acl d ON d.defaclrole=r.oid
    WHERE r.rolname='nusantara_mf02_migrator' AND d.defaclnamespace=0
      AND d.defaclobjtype='f' AND d.defaclacl IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) x
        WHERE x.privilege_type='EXECUTE' AND x.grantee<>r.oid)
  ) THEN RAISE EXCEPTION 'MF-02 final verification failed: migration function defaults'; END IF;
  IF has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','SELECT')
     OR has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','INSERT')
     OR has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','UPDATE')
     OR has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','DELETE')
     OR has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','TRUNCATE')
     OR has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','REFERENCES')
     OR has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','TRIGGER')
     OR has_table_privilege('nusantara_mf02_test','public."_prisma_migrations"','MAINTAIN') THEN
    RAISE EXCEPTION 'MF-02 final verification failed: runtime can access migration history';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='D') THEN
    RAISE EXCEPTION 'MF-02 final verification failed: disabled application trigger';
  END IF;
END
$$;

-- Sanitized catalog summary: no URL, password, token, or raw migration log.
SELECT current_database() AS database_name, current_user AS administrator,
       current_setting('server_version_num')::integer AS server_version_num,
       (SELECT count(*) FROM public."_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied_migrations,
       (SELECT count(*) FROM pg_database) AS inspected_databases;
SELECT d.datname, d.datallowconn, pg_get_userbyid(d.datdba) AS database_owner,
       has_database_privilege('nusantara_mf02_test',d.oid,'CONNECT') AS runtime_connect,
       has_database_privilege('nusantara_mf02_test',d.oid,'CREATE') AS runtime_create,
       has_database_privilege('nusantara_mf02_test',d.oid,'TEMPORARY') AS runtime_temporary,
       has_database_privilege('nusantara_mf02_migrator',d.oid,'CONNECT') AS migrator_connect,
       has_database_privilege('nusantara_mf02_migrator',d.oid,'CREATE') AS migrator_create,
       has_database_privilege('nusantara_mf02_migrator',d.oid,'TEMPORARY') AS migrator_temporary
FROM pg_database d ORDER BY d.datname;
SELECT migration_name, finished_at IS NOT NULL AS applied,
       rolled_back_at IS NOT NULL AS rolled_back
FROM public."_prisma_migrations" ORDER BY started_at;
