-- Bootstrap only a fresh PostgreSQL service container for MF-02 CI.
-- Invoke psql with ON_ERROR_STOP=1 and -v mf02_server_address=<inspected service IP>.
-- The only ACLs changed here are PUBLIC database ACLs inside the disposable cluster.
\set ON_ERROR_STOP on
\if :{?mf02_server_address}
\else
\echo 'MF-02 bootstrap refused: expected disposable server address is required'
\quit 1
\endif

SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
DO $$
BEGIN
  IF current_database() IS DISTINCT FROM 'postgres'
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002
     OR current_schema() IS DISTINCT FROM 'public'
     OR session_user IS DISTINCT FROM 'postgres'
     OR current_user IS DISTINCT FROM 'postgres'
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'MF-02 disposable bootstrap refused: administrator connection identity mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database WHERE datname='nusantarainsight_ai_test')
      OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('nusantara_mf02_migrator','nusantara_mf02_test','nusantara_mf02_lock_owner')) THEN
    RAISE EXCEPTION 'MF-02 disposable bootstrap refused: target database or role already exists';
  END IF;
END
$$;

CREATE ROLE nusantara_mf02_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
CREATE ROLE nusantara_mf02_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
CREATE ROLE nusantara_mf02_lock_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
CREATE DATABASE nusantarainsight_ai_test OWNER postgres;

-- Strict runtime preflight inspects every pg_database row, including template0.
-- This loop intentionally revokes from PUBLIC only in this disposable cluster.
DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT datname FROM pg_database LOOP
    EXECUTE format('REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', item.datname);
  END LOOP;
END
$$;

GRANT CONNECT ON DATABASE nusantarainsight_ai_test TO nusantara_mf02_test;
GRANT CONNECT, TEMPORARY ON DATABASE nusantarainsight_ai_test TO nusantara_mf02_migrator;

\connect nusantarainsight_ai_test postgres
SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
DO $$
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002
     OR session_user IS DISTINCT FROM 'postgres'
     OR current_user IS DISTINCT FROM 'postgres'
     OR pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname=current_database())) IS DISTINCT FROM 'postgres'
     OR (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='public') NOT IN ('postgres','pg_database_owner') THEN
    RAISE EXCEPTION 'MF-02 disposable bootstrap refused: target database identity/ownership mismatch';
  END IF;
END
$$;
GRANT USAGE, CREATE ON SCHEMA public TO nusantara_mf02_migrator;
GRANT USAGE ON SCHEMA public TO nusantara_mf02_test;

\connect nusantarainsight_ai_test nusantara_mf02_migrator
SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
DO $$
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002
     OR current_user IS DISTINCT FROM 'nusantara_mf02_migrator'
     OR session_user IS DISTINCT FROM 'nusantara_mf02_migrator' THEN
    RAISE EXCEPTION 'MF-02 disposable bootstrap refused: migration role target identity mismatch';
  END IF;
END
$$;

-- Global default ACL must be in place before the first migration-created function.
ALTER DEFAULT PRIVILEGES FOR ROLE nusantara_mf02_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

\connect postgres postgres
SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
DO $$
DECLARE target_oid oid;
BEGIN
  SELECT oid INTO STRICT target_oid FROM pg_database WHERE datname='nusantarainsight_ai_test';
  IF EXISTS (
    SELECT 1 FROM pg_database d
    WHERE has_database_privilege('nusantara_mf02_test', d.oid, 'CREATE')
       OR has_database_privilege('nusantara_mf02_test', d.oid, 'TEMPORARY')
       OR has_database_privilege('nusantara_mf02_lock_owner', d.oid, 'CONNECT')
       OR has_database_privilege('nusantara_mf02_lock_owner', d.oid, 'CREATE')
       OR has_database_privilege('nusantara_mf02_lock_owner', d.oid, 'TEMPORARY')
       OR (d.oid <> target_oid AND has_database_privilege('nusantara_mf02_test', d.oid, 'CONNECT'))
       OR (d.oid = target_oid AND NOT has_database_privilege('nusantara_mf02_test', d.oid, 'CONNECT'))
       OR has_database_privilege('nusantara_mf02_migrator', d.oid, 'CREATE')
       OR (d.oid <> target_oid AND (has_database_privilege('nusantara_mf02_migrator', d.oid, 'CONNECT')
          OR has_database_privilege('nusantara_mf02_migrator', d.oid, 'TEMPORARY')))
       OR (d.oid = target_oid AND (NOT has_database_privilege('nusantara_mf02_migrator', d.oid, 'CONNECT')
          OR NOT has_database_privilege('nusantara_mf02_migrator', d.oid, 'TEMPORARY')))
  ) THEN RAISE EXCEPTION 'MF-02 disposable bootstrap failed: effective database privilege assertion'; END IF;

  IF EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname IN ('nusantara_mf02_migrator','nusantara_mf02_test')
      AND (NOT r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
        OR r.rolreplication OR r.rolbypassrls OR r.rolinherit OR r.rolconfig IS NOT NULL)
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.member IN (SELECT oid FROM pg_roles WHERE rolname IN ('nusantara_mf02_migrator','nusantara_mf02_test','nusantara_mf02_lock_owner'))
       OR m.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('nusantara_mf02_migrator','nusantara_mf02_test','nusantara_mf02_lock_owner'))
  ) OR EXISTS (
    SELECT 1 FROM pg_roles r WHERE r.rolname='nusantara_mf02_lock_owner'
      AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
        OR r.rolreplication OR r.rolbypassrls OR r.rolinherit OR r.rolconfig IS NOT NULL)
  ) THEN RAISE EXCEPTION 'MF-02 disposable bootstrap failed: role security assertion'; END IF;
END
$$;

-- pg_default_acl is per-database, so inspect the global default ACL in the
-- target database where it was created, not in the cluster-admin database.
\connect nusantarainsight_ai_test postgres
SELECT set_config('mf02.expected_server_address', :'mf02_server_address', false) AS ignored \gset
DO $$
BEGIN
  IF current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'
     OR host(inet_server_addr()) IS DISTINCT FROM host(current_setting('mf02.expected_server_address')::inet)
     OR inet_server_port() IS DISTINCT FROM 5432
     OR current_setting('server_version_num')::integer IS DISTINCT FROM 180002
     OR session_user IS DISTINCT FROM 'postgres'
     OR current_user IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'MF-02 disposable bootstrap refused: default ACL assertion connection identity mismatch';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r JOIN pg_default_acl d ON d.defaclrole=r.oid
    WHERE r.rolname='nusantara_mf02_migrator' AND d.defaclnamespace=0
      AND d.defaclobjtype='f' AND d.defaclacl IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) x
        WHERE x.privilege_type='EXECUTE' AND x.grantee<>r.oid)
  ) THEN RAISE EXCEPTION 'MF-02 disposable bootstrap failed: global function default ACL assertion'; END IF;
END
$$;
