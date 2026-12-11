import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";

const source = readFileSync(new URL("../provision-mf02-test-role.sql", import.meta.url), "utf8");

test("provisioning checks the exact endpoint before any role or privilege change", () => {
  assert.match(source, /\\set ON_ERROR_STOP on/);
  const gate = source.indexOf("DO $$");
  const firstChange = source.search(/CREATE ROLE|GRANT CONNECT/);
  assert.ok(gate >= 0 && firstChange > gate);
  for (const value of [MF02_INTEGRATION_TARGET.database,
    String(MF02_INTEGRATION_TARGET.port), String(MF02_INTEGRATION_TARGET.serverVersionNum),
    MF02_INTEGRATION_TARGET.schema, MF02_INTEGRATION_TARGET.role]) {
    assert.ok(source.includes(value), `provisioning SQL must pin ${value}`);
  }
  assert.match(source, /mf02_server_address/);
  for (const owner of MF02_INTEGRATION_TARGET.allowedDatabaseOwners) assert.ok(source.includes(`'${owner}'`));
  for (const owner of MF02_INTEGRATION_TARGET.allowedObjectOwners) assert.ok(source.includes(`'${owner}'`));
  assert.ok(source.includes(`'${MF02_INTEGRATION_TARGET.migrationRole}'`));
  assert.match(source, /migration role global function default ACL is unsafe/);
  assert.match(source, /current_database\(\) IS DISTINCT FROM/);
  assert.match(source, /host\(inet_server_addr\(\)\) IS DISTINCT FROM/);
  assert.match(source, /inet_server_port\(\) IS DISTINCT FROM/);
  assert.match(source, /server_version_num/);
});

test("reruns reuse only a non-admin non-owner role without membership", () => {
  assert.match(source, /IF runtime_role IS NULL THEN[\s\S]*?CREATE ROLE nusantara_mf02_test/);
  assert.match(source, /existing runtime role has unsafe attributes/);
  assert.match(source, /existing runtime role has membership/);
  assert.match(source, /existing runtime role owns target objects/);
  assert.match(source, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT/);
  assert.doesNotMatch(source, /^\s*REVOKE\b/im, "no broad standalone privilege revokes");
  assert.equal((source.match(/EXECUTE format\('REVOKE USAGE ON TYPE %I\.%I FROM PUBLIC', 'public', item\.typname\)/g) ?? []).length, 1,
    "only the target public-schema type ACL cleanup is allowed");
});

test("final SQL assertions validate effective privilege boundaries without touching migration history", () => {
  for (const check of ["has_database_privilege", "has_schema_privilege", "has_table_privilege",
    "has_column_privilege", "has_type_privilege", "has_sequence_privilege", "has_function_privilege"]) {
    assert.ok(source.includes(check), `effective ${check} assertion is required`);
  }
  assert.match(source, /_prisma_migrations/);
  assert.match(source, /has_function_privilege\('nusantara_mf02_test', p\.oid, 'EXECUTE'\)/);
  assert.match(source, /x\.grantee = 0 AND x\.privilege_type = 'EXECUTE'/);
  assert.match(source, /x\.grantee = \(SELECT oid FROM pg_roles WHERE rolname = 'nusantara_mf02_test'\)/);
  assert.match(source, /runtime role has database privilege outside the target/);
  assert.doesNotMatch(source, /^\s*(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|ALTER\s+TABLE|DROP\s+TABLE)\b/im);
});


test("diagnoses type ACL source before idempotently revoking only target PUBLIC type USAGE", () => {
  const diagnosticStart = source.indexOf("SELECT t.typname,");
  const sourceGateStart = source.indexOf("DO $mf02_verify_public_type_usage_source$");
  const cleanupStart = source.indexOf("DO $mf02_revoke_public_type_usage$");
  const cleanupEnd = source.indexOf("$mf02_revoke_public_type_usage$;", cleanupStart);
  const effectiveAssertion = source.indexOf("MF-02 runtime type privilege set is invalid");
  assert.ok(diagnosticStart >= 0 && sourceGateStart > diagnosticStart && cleanupStart > sourceGateStart && cleanupEnd > cleanupStart);
  assert.ok(effectiveAssertion > cleanupEnd, "effective allowlist assertion must run after ACL cleanup");
  const sourceGate = source.slice(sourceGateStart, cleanupStart);
  assert.match(sourceGate, /has_type_privilege\('nusantara_mf02_test', t\.oid, 'USAGE'\)/);
  assert.match(sourceGate, /x\.grantee = 0 AND x\.privilege_type = 'USAGE'/);
  assert.match(sourceGate, /x\.grantee = \(SELECT oid FROM pg_roles WHERE rolname = 'nusantara_mf02_test'\)/);
  assert.match(sourceGate, /unexpected type USAGE is not sourced exclusively from PUBLIC/);
  const diagnostic = source.slice(diagnosticStart, cleanupStart);
  for (const evidence of [
    "t.typacl AS raw_typacl", "t.typowner", "t.typelem AS element_type_oid", "acldefault('T', t.typowner)",
    "x.grantee = 0", "public_acl_usage", "runtime_direct_acl_usage",
    "has_type_privilege('nusantara_mf02_test', t.oid, 'USAGE') AS runtime_effective_usage",
  ]) assert.ok(diagnostic.includes(evidence), `missing type ACL diagnostic evidence: ${evidence}`);
  const cleanup = source.slice(cleanupStart, cleanupEnd);
  assert.match(cleanup, /n\.nspname = 'public' AND t\.typtype <> 'p' AND t\.typelem = 0/,
    "only grantable element types are cleanup targets");
  assert.match(cleanup, /REVOKE USAGE ON TYPE %I\.%I FROM PUBLIC/);
  assert.match(cleanup, /'public', item\.typname/);
  assert.doesNotMatch(cleanup, /REVOKE\s+USAGE\s+ON\s+TYPE\s+%I\.%I\s+FROM\s+(?!PUBLIC\b)/i,
    "cleanup must not revoke from named roles");
  assert.equal((source.match(/t\.typelem\s*=\s*0/g) ?? []).length, 4,
    "diagnostic, source gate, cleanup, and strict assertion all exclude array rows");
  assert.match(source, /GRANT USAGE ON TYPE[\s\S]*?public\."NotificationOutboxStatus"[\s\S]*?TO nusantara_mf02_test;/,
    "the ten approved runtime enum grants remain present");
});
