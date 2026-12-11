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
END
$$;

COMMIT;
