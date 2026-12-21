import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(resolve(here, "provision-mf04-insight-functions.local.sql"), "utf8");

test("MF04 Insight provisioning is hard-guarded to the disposable local database", () => {
  assert.match(sql, /current_database\(\) IS DISTINCT FROM 'nusantarainsight_ai_mf04_pgtest_01'/);
  assert.match(sql, /inet_server_port\(\) IS DISTINCT FROM 5433/);
  assert.match(sql, /host\(inet_server_addr\(\)\) IS DISTINCT FROM '127\.0\.0\.1'/);
  assert.match(sql, /server_version_num'\)::integer IS DISTINCT FROM 180002/);
  assert.match(sql, /session_user IS DISTINCT FROM 'postgres'/);
  assert.doesNotMatch(sql, /nusantarainsight_ai_test|127\.0\.0\.1:5432|inet_server_port\(\) IS DISTINCT FROM 5432/);
});

test("MF04 Insight provisioning creates only the approved SECURITY DEFINER helpers", () => {
  for (const signature of [
    "mf02_lock_insight_inputs(p_snapshot jsonb)",
    "mf02_lock_insight_generation(p_generation_key text)",
    "mf02_apply_insight_lifecycle(p_action text, p_candidate jsonb)",
  ]) {
    assert.ok(sql.includes(`CREATE OR REPLACE FUNCTION public.${signature}`), `missing ${signature}`);
  }
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION public\.mf02_/g) ?? []).length, 3);
  assert.equal((sql.match(/^SECURITY DEFINER$/gm) ?? []).length, 3);
  assert.equal((sql.match(/^SET search_path = pg_catalog$/gm) ?? []).length, 3);
});


test("MF04 disposable runtime role is an explicitly approved database owner", () => {
  assert.match(sql, /db_owner NOT IN \('postgres','juchase','nusantara_mf04_pgtest'\)/);
  assert.match(sql, /rolname='nusantara_mf04_pgtest'/);
  assert.match(sql, /role_row\.rolsuper OR role_row\.rolcreatedb OR role_row\.rolcreaterole/);
});

test("function owner and runtime grants remain least-privilege", () => {
  assert.match(sql, /CREATE ROLE nusantara_mf04_lock_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT/);
  assert.match(sql, /GRANT CREATE ON SCHEMA public TO nusantara_mf04_lock_owner/);
  assert.match(sql, /REVOKE CREATE ON SCHEMA public FROM nusantara_mf04_lock_owner/);
  assert.doesNotMatch(sql, /GRANT CREATE ON SCHEMA public TO nusantara_mf04_pgtest/);
  assert.equal((sql.match(/GRANT EXECUTE ON FUNCTION public\.mf02_/g) ?? []).length, 3);
  assert.equal((sql.match(/REVOKE EXECUTE ON FUNCTION public\.mf02_/g) ?? []).length, 3);
  assert.match(sql, /has_function_privilege\(runtime_oid, to_regprocedure\(item\.signature\), 'EXECUTE'\)/);
  assert.match(sql, /acl\.grantee=0\s+AND acl\.privilege_type='EXECUTE'/);
});


test("final PUBLIC ACL assertion scopes pg_proc inside the ACL subquery", () => {
  assert.match(sql, /FROM pg_proc p\s+CROSS JOIN LATERAL aclexplode\(COALESCE\(p\.proacl, acldefault\('f', p\.proowner\)\)\) acl/);
  assert.match(sql, /acl\.grantee=0\s+AND acl\.privilege_type='EXECUTE'/);
  assert.doesNotMatch(sql, /SELECT 1 FROM aclexplode\(COALESCE\(p\.proacl/);
});
