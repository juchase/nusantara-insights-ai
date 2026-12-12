
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const sql = readFileSync(new URL("../provision-mf02-insight-persistence-poc.sql", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../../.github/workflows/mf02-postgres-integration.yml", import.meta.url), "utf8");

const lockSignature = "public.mf02_lock_insight_generation(text)";
const applySignature = "public.mf02_apply_insight_lifecycle(text,jsonb)";
const lockStart = sql.indexOf("CREATE OR REPLACE FUNCTION public.mf02_lock_insight_generation");
const applyStart = sql.indexOf("CREATE OR REPLACE FUNCTION public.mf02_apply_insight_lifecycle");
const applyEnd = sql.indexOf("$mf02_apply_insight_lifecycle$;", applyStart);

test("POC is gated to the exact disposable PostgreSQL 18.2 target before changes", () => {
  assert.match(sql, /\\set ON_ERROR_STOP on/);
  const identityGate = sql.indexOf("MF-02 persistence POC refused: disposable target identity mismatch");
  const firstChange = sql.indexOf("BEGIN;");
  assert.ok(identityGate >= 0 && firstChange > identityGate);
  for (const required of ["nusantarainsight_ai_test", "inet_server_port() IS DISTINCT FROM 5432",
    "server_version_num')::integer IS DISTINCT FROM 180002", "session_user IS DISTINCT FROM 'postgres'",
    "current_user IS DISTINCT FROM 'postgres'"]) assert.ok(sql.includes(required), `missing target gate: ${required}`);
});

test("persistence owner is non-login, non-admin, membership-free, and owns only the two helpers", () => {
  assert.match(sql, /EXECUTE 'CREATE ROLE nusantara_mf02_insight_persistence_owner '[\s\S]*?NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT/);
  assert.match(sql, /FROM pg_auth_members WHERE member=v_owner OR roleid=v_owner/);
  assert.match(sql, /p\.proowner=v_owner[\s\S]*?p\.oid NOT IN/);
  assert.match(sql, /SELECT count\(\*\) FROM pg_proc WHERE proowner=v_owner\)<>2/);
  assert.match(sql, /REVOKE CREATE ON SCHEMA public FROM nusantara_mf02_insight_persistence_owner/);
});

test("helper signatures are exact and SECURITY DEFINER functions use a fixed search path", () => {
  assert.ok(lockStart >= 0 && applyStart > lockStart && applyEnd > applyStart);
  assert.match(sql, /FUNCTION public\.mf02_lock_insight_generation\(p_generation_key text\)\s+RETURNS boolean[\s\S]*?SECURITY DEFINER\s+SET search_path = pg_catalog/);
  const apply = sql.slice(applyStart, applyEnd);
  assert.match(apply, /FUNCTION public\.mf02_apply_insight_lifecycle\(p_action text, p_candidate jsonb\)\s+RETURNS text[\s\S]*?SECURITY DEFINER\s+SET search_path = pg_catalog/);
  assert.match(apply, /p_action NOT IN \('INSERT','REACTIVATE'\)/);
  assert.match(apply, /MF02 persistence POC helper is not lifecycle-enabled/);
  assert.match(apply, /public\."Insight"/);
  assert.doesNotMatch(apply, /\bEXECUTE\s+(?:format|p_candidate)/i, "helper POC must not use dynamic SQL");
  assert.match(sql, /to_regprocedure\('public\.mf02_lock_insight_generation\(text\)'\)/);
  assert.match(sql, /to_regprocedure\('public\.mf02_apply_insight_lifecycle\(text,jsonb\)'\)/);
});

test("runtime gets EXECUTE only on exact POC helpers and never PUBLIC or grant option", () => {
  const ownerRoleStart = sql.indexOf(
    "SET ROLE nusantara_mf02_insight_persistence_owner;"
  );
  const lockRevoke = sql.indexOf(`REVOKE EXECUTE ON FUNCTION ${lockSignature} FROM PUBLIC`);
  const applyRevoke = sql.indexOf(`REVOKE EXECUTE ON FUNCTION ${applySignature} FROM PUBLIC`);
  const lockGrant = sql.indexOf(`GRANT EXECUTE ON FUNCTION ${lockSignature} TO nusantara_mf02_test`);
  const applyGrant = sql.indexOf(`GRANT EXECUTE ON FUNCTION ${applySignature} TO nusantara_mf02_test`);
  const resetRole = sql.indexOf("RESET ROLE;", ownerRoleStart);

  assert.ok(
    ownerRoleStart >= 0 && lockRevoke > ownerRoleStart && applyRevoke > ownerRoleStart,
    "function PUBLIC revokes must be performed as the persistence owner"
  );
  assert.ok(
    lockGrant > ownerRoleStart && applyGrant > ownerRoleStart,
    "runtime EXECUTE grants must be performed as the persistence owner"
  );
  assert.ok(
    resetRole > lockGrant && resetRole > applyGrant &&
    resetRole > lockRevoke && resetRole > applyRevoke,
    "all function ACL changes must finish before RESET ROLE"
  );

  for (const signature of [lockSignature, applySignature]) {
    assert.ok(sql.includes(`REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC`));
    assert.ok(sql.includes(`GRANT EXECUTE ON FUNCTION ${signature} TO nusantara_mf02_test`));
  }

  assert.match(sql, /x\.grantor<>v_owner/);
  assert.match(sql, /x\.is_grantable/);
  assert.match(sql, /x\.grantee NOT IN \(p\.proowner,v_runtime\)/);
  assert.match(sql, /runtime function EXECUTE outside allowlist/);
  assert.match(sql, /runtime direct function ACL outside allowlist/);
  assert.match(sql, /mf02_lock_insight_inputs\(jsonb\)/,
    "the pre-existing source-lock entrypoint remains an explicit, separate runtime helper");
});

test("runtime Insight writes and Product/ProductMapping updates are rejected effectively", () => {
  assert.match(sql, /REVOKE INSERT, DELETE ON TABLE public\."Insight" FROM nusantara_mf02_test/);
  assert.match(sql, /has_table_privilege\(v_runtime,'public\."Insight"','INSERT'\)/);
  assert.match(sql, /has_table_privilege\(v_runtime,'public\."Insight"','UPDATE'\)/);
  assert.match(sql, /has_table_privilege\(v_runtime,'public\."Insight"','DELETE'\)/);
  assert.match(sql, /has_table_privilege\(v_runtime,'public\."Product"','UPDATE'\)/);
  assert.match(sql, /has_table_privilege\(v_runtime,'public\."ProductMapping"','UPDATE'\)/);
  assert.match(sql, /runtime Insight column INSERT/);
  assert.match(sql, /runtime Insight ACL remains/);
  assert.match(sql, /runtime migration-table access/);
});

test("owner privileges are column-limited and satisfy existing row-lock trigger requirements", () => {
  assert.ok(sql.includes('"lastValidatedByUserId", "lastValidatedAt", "createdAt", "updatedAt"\n) ON TABLE public."ProductMapping" TO nusantara_mf02_insight_persistence_owner;'));
  assert.match(sql, /GRANT UPDATE \(id\) ON TABLE public\."ProductMapping" TO nusantara_mf02_insight_persistence_owner/);
  assert.match(sql, /GRANT UPDATE \(id\) ON TABLE public\."Product" TO nusantara_mf02_insight_persistence_owner/);
  assert.match(sql, /GRANT UPDATE \(id, "isActive", "isStale", "staleAt", "staleReason", "updatedAt"\)/);
  assert.match(sql, /owner column privilege/);
  assert.match(sql, /owner column ACL\/grantor/);
  assert.match(sql, /x\.grantor<>\(SELECT oid FROM pg_roles WHERE rolname='postgres'\)/);
  assert.match(sql, /owner schema ACL\/grantor/);
  assert.match(sql, /owner type ACL\/grantor/);
  assert.match(sql, /ProductMappingStatus/);
  assert.match(sql, /InsightScope/);
});

test("manual POC workflow migrates, runs catalog proof, and skips lifecycle E2E", () => {
  assert.match(workflow, /persistence_provisioning_poc:/);
  assert.match(workflow, /image: postgres:18\.2/);
  const migrate = workflow.indexOf("Apply the full Prisma migration chain");
  const provision = workflow.indexOf("Prove Insight persistence owner provisioning");
  const strictPreflight = workflow.indexOf("Run strict two-client runtime preflight");
  const suites = workflow.indexOf("Run the seven PostgreSQL integration suites serially");
  assert.ok(migrate >= 0 && provision > migrate && strictPreflight > provision && suites > strictPreflight);
  assert.match(workflow, /inputs\.persistence_provisioning_poc == true \|\| contains\(github\.event\.pull_request\.labels\.\*\.name, 'mf02-insight-persistence-poc'\)/);
  assert.match(workflow, /inputs\.persistence_provisioning_poc != true && !contains\(github\.event\.pull_request\.labels\.\*\.name, 'mf02-insight-persistence-poc'\)/);
  assert.match(workflow, /provision-mf02-insight-persistence-poc\.sql/);
  assert.match(workflow, /Lifecycle execution and integration suites were intentionally not run/);
});
