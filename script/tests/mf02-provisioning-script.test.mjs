import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";

const source = readFileSync(new URL("../provision-mf02-test-role.sql", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../../.github/workflows/mf02-postgres-integration.yml", import.meta.url), "utf8");
const lockFunctionStart = source.indexOf("CREATE OR REPLACE FUNCTION public.mf02_lock_insight_inputs");
const lockFunctionEnd = source.indexOf("$mf02_lock_insight_inputs$;", lockFunctionStart);
const lockFunction = source.slice(lockFunctionStart, lockFunctionEnd + "$mf02_lock_insight_inputs$;".length);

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
  assert.match(source, /CREATE ROLE nusantara_mf02_lock_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE/);
  assert.match(source, /GRANT UPDATE \(id\) ON TABLE[\s\S]*?TO nusantara_mf02_lock_owner/);
  assert.match(source, /REVOKE CREATE ON SCHEMA public FROM nusantara_mf02_lock_owner/);
  assert.match(source, /REVOKE EXECUTE ON FUNCTION public\.mf02_lock_insight_inputs\(jsonb\) FROM PUBLIC/);
  assert.doesNotMatch(source, /REVOKE\s+(?:ALL|CONNECT|CREATE|TEMPORARY|EXECUTE)\s+ON\s+(?:DATABASE|SCHEMA|ALL FUNCTIONS|ALL TABLES)[\s\S]{0,100}FROM\s+(?!PUBLIC\b|nusantara_mf02_lock_owner\b)/i,
    "cleanup remains limited to PUBLIC on the exact helper and the dedicated helper role");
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
  const aclDiagnostic = source.indexOf("MF-02 approved source lock function ACL diagnostic");
  const aclAssertion = source.indexOf("IF NOT has_function_privilege('nusantara_mf02_test', 'public.mf02_lock_insight_inputs(jsonb)', 'EXECUTE')");
  assert.ok(aclDiagnostic >= 0 && aclAssertion > aclDiagnostic,
    "the actual ACL and each assertion input are logged before the fail-closed ACL gate");
  assert.match(source, /x\.grantee = 0\s+AND x\.privilege_type = 'EXECUTE'/);
  assert.match(source, /x\.grantee = \(SELECT oid FROM pg_roles WHERE rolname = 'nusantara_mf02_test'\)/);
  assert.match(source, /runtime role has explicit database privilege outside the target/);
  assert.match(source, /public\.mf02_lock_insight_inputs\(jsonb\)/);
  assert.match(source, /approved source lock function definition is invalid/);
  assert.match(source, /pg_get_userbyid\(x\.grantor\) IS DISTINCT FROM 'nusantara_mf02_lock_owner'/);
  assert.match(source, /lock owner column privilege set is invalid/);
  assert.match(source, /lock owner has unexpected table-level privilege/);
  assert.match(source, /GRANT SELECT \([\s\S]*?ON TABLE public\."ProductMapping" TO nusantara_mf02_test/);
  assert.match(source, /GRANT INSERT \([\s\S]*?ON TABLE public\."ProductMapping" TO nusantara_mf02_test/);
  assert.match(source, /GRANT UPDATE \(status, "updatedAt"\) ON TABLE public\."ProductMapping" TO nusantara_mf02_test/);
  assert.match(source, /GRANT INSERT \([\s\S]*?ON TABLE public\."ProductMappingStatusEvent" TO nusantara_mf02_test/);
  assert.match(source, /GRANT USAGE ON TYPE public\."ProductMappingStatus", public\."MappingActorType" TO nusantara_mf02_test/);
  assert.match(source, /item.relname='ProductMapping' AND item.privilege_name='SELECT'/);
  assert.match(source, /MF-02 approved source lock function ACL is invalid/);
  const functionBodiesRemoved = source.replace(
    /CREATE OR REPLACE FUNCTION[\s\S]*?\$[A-Za-z0-9_]+\$;/g,
    "-- reviewed SECURITY DEFINER function body omitted from provisioning DML scan",
  );
  assert.doesNotMatch(functionBodiesRemoved, /^\s*(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|ALTER\s+TABLE|DROP\s+TABLE)\b/im,
    "table DML is allowed only inside the reviewed SECURITY DEFINER helper definitions");
  for (const signature of [
    "public.mf02_lock_insight_inputs(jsonb)",
    "public.mf02_lock_insight_generation(text)",
    "public.mf02_apply_insight_lifecycle(text,jsonb)",
  ]) assert.ok(source.includes(signature), `the approved helper ${signature} must be provisioned`);
  assert.doesNotMatch(source, /CREATE ROLE nusantara_mf02_insight_persistence_owner/i);
  assert.doesNotMatch(workflow, /persistence_provisioning_poc|mf02-insight-persistence-poc|provision-mf02-insight-persistence-poc/i,
    "the obsolete second-owner POC path must not remain runnable in CI");
  assert.match(source, /REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public\.\"Insight\" FROM nusantara_mf02_test/);
});

test("runtime Forecasting V2 has exact minimum saved-forecast privileges", () => {
  assert.match(
    source,
    /GRANT SELECT, INSERT, DELETE ON TABLE public\."Prediction" TO nusantara_mf02_test;/,
  );
  assert.match(
    source,
    /GRANT SELECT, INSERT, UPDATE ON TABLE public\."ForecastModelSelection" TO nusantara_mf02_test;/,
  );
  assert.match(
    source,
    /GRANT USAGE ON TYPE[\s\S]*?public\."ForecastFrequency"[\s\S]*?TO nusantara_mf02_test;/,
  );
  assert.match(
    source,
    /item\.relname = 'Prediction' AND item\.privilege_name IN \('SELECT', 'INSERT', 'DELETE'\)/,
  );
  assert.match(
    source,
    /item\.relname = 'ForecastModelSelection' AND item\.privilege_name IN \('SELECT', 'INSERT', 'UPDATE'\)/,
  );
  assert.doesNotMatch(
    source,
    /GRANT\s+[^;]*\bUPDATE\b[^;]*ON TABLE[^;]*"Prediction"[^;]*TO nusantara_mf02_test/is,
    "Prediction must not receive UPDATE",
  );
  assert.doesNotMatch(
    source,
    /GRANT\s+[^;]*\bDELETE\b[^;]*ON TABLE[^;]*"ForecastModelSelection"[^;]*TO nusantara_mf02_test/is,
    "ForecastModelSelection must not receive DELETE",
  );
  assert.doesNotMatch(
    source,
    /GRANT\s+[^;]*\b(?:TRUNCATE|REFERENCES|TRIGGER|ALL)\b[^;]*ON TABLE[^;]*"(?:Prediction|ForecastModelSelection)"[^;]*TO nusantara_mf02_test/is,
  );
  assert.doesNotMatch(
    source,
    /GRANT\s+[^;]*ON TABLE[^;]*"ForecastGeneration"[^;]*TO nusantara_mf02_test/is,
    "ForecastGeneration is not part of Forecasting V2 runtime access",
  );
});

test("Insight lifecycle helpers are narrowly scoped SECURITY DEFINER functions", () => {
  const lockStart = source.indexOf("CREATE OR REPLACE FUNCTION public.mf02_lock_insight_generation");
  const applyStart = source.indexOf("CREATE OR REPLACE FUNCTION public.mf02_apply_insight_lifecycle");
  const applyEnd = source.indexOf("$mf02_apply_insight_lifecycle$;", applyStart);
  assert.ok(lockStart > source.indexOf("SET ROLE nusantara_mf02_lock_owner"));
  assert.ok(applyStart > lockStart && applyEnd > applyStart);
  const helpers = source.slice(lockStart, applyEnd + "$mf02_apply_insight_lifecycle$;".length);
  assert.match(helpers, /RETURNS SETOF jsonb/);
  assert.match(helpers, /FOR UPDATE OF i/);
  assert.match(helpers, /v_row record;/);
  assert.doesNotMatch(helpers, /%ROWTYPE/);
  assert.match(helpers, /pg_advisory_xact_lock\(pg_catalog\.hashtextextended\(p_generation_key, 0\)\)/);
  assert.match(helpers, /p_action IS NULL OR p_action NOT IN \('INSERT', 'REACTIVATE'\)/);
  assert.match(helpers, /UPDATE public\."Insight"[\s\S]*?"isStale"=TRUE/);
  assert.match(helpers, /INSERT INTO public\."Insight"/);
  assert.match(helpers, /UPDATE public\."Insight" i[\s\S]*?"isActive"=TRUE/);
  assert.match(helpers, /context or provenance mismatch/);
  assert.match(helpers, /source_lock_snapshot/);
  assert.match(helpers, /public\.mf02_lock_insight_inputs\(v_source_snapshot\)/);
  assert.match(helpers, /candidate differs from its source lock snapshot/);
  assert.match(helpers, /pg_advisory_xact_lock\(pg_catalog\.hashtextextended\(v_generation_key, 0\)\)/);
  assert.match(helpers, /Insight_generationKey_conflict/);
  assert.match(helpers, /set_config\(\s*'search_path',\s*'pg_catalog, public, pg_temp',\s*true\s*\)/);
  assert.match(helpers, /set_config\('search_path', 'pg_catalog', true\)/);
  const executableSql = helpers.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(executableSql, /\b(COMMIT|ROLLBACK)\b|EXECUTE\s+/i);
  assert.match(source, /GRANT EXECUTE ON FUNCTION public\.mf02_lock_insight_generation\(text\) TO nusantara_mf02_test/);
  assert.match(source, /GRANT EXECUTE ON FUNCTION public\.mf02_apply_insight_lifecycle\(text,jsonb\) TO nusantara_mf02_test/);
  assert.match(source, /CREATE ROLE nusantara_mf02_lock_owner NOLOGIN/);
  assert.doesNotMatch(source, /CREATE ROLE nusantara_mf02_insight_persistence_owner/i);
});

test("the exact SECURITY DEFINER lock function preserves the producer lock set without exposing rows", () => {
  assert.ok(lockFunctionStart > source.indexOf("SET ROLE nusantara_mf02_lock_owner"));
  assert.ok(lockFunctionEnd > lockFunctionStart);
  assert.match(lockFunction, /SECURITY DEFINER/);
  assert.match(lockFunction, /SET search_path = pg_catalog/);
  assert.doesNotMatch(lockFunction, /EXECUTE\s+format|EXECUTE\s+p_snapshot/i, "the body must not use dynamic SQL");
  assert.match(lockFunction, /RETURNS text/);
  for (const relation of ["Product", "Dataset", "ProductMapping"]) {
    assert.match(lockFunction, new RegExp(`public\\.\\"${relation}\\"`));
  }
  assert.match(lockFunction, /FOR UPDATE OF p, d/);
  assert.match(lockFunction, /FOR UPDATE OF m, rp, rd/);
  for (const relation of ["Sales", "Prediction", "ForecastModelSelection"]) {
    assert.match(lockFunction, new RegExp(`public\\.\\"${relation}\\"[\\s\\S]*?FOR SHARE`));
  }
  for (const relation of ["Review", "KeywordSummary"]) {
    assert.match(lockFunction, new RegExp(`public\\.\\"${relation}\\"[\\s\\S]*?FOR SHARE`));
  }
  assert.match(lockFunction, /RETURN 'PRODUCT_NOT_FOUND'/);
  assert.match(lockFunction, /RETURN 'GENERATION_INPUT_CHANGED'/);
  assert.match(lockFunction, /RETURN 'MAPPING_NOT_VALID'/);
  assert.match(lockFunction, /RETURN 'OK'/);
  assert.doesNotMatch(lockFunction, /RETURN QUERY|RETURNS SETOF|RETURNS TABLE/i,
    "only a validation status is returned; source rows are not exposed");
  assert.match(source, /GRANT EXECUTE ON FUNCTION public\.mf02_lock_insight_inputs\(jsonb\) TO nusantara_mf02_test/);
  assert.doesNotMatch(source, /GRANT\s+UPDATE\s*\([^)]*\)\s+ON TABLE\s+public\."(?:Product|Dataset|Sales|Prediction|ForecastModelSelection|Review|KeywordSummary)"\s+TO nusantara_mf02_test/i,
    "runtime receives no unrelated source-table UPDATE grant");
  assert.match(source, /item.relname='ProductMapping' AND item.privilege_name='UPDATE' AND item.attname=ANY\(ARRAY\['status','updatedAt'\]\)/);
  assert.match(source, /item.relname='ProductMappingStatusEvent' AND item.privilege_name='INSERT'/);
  for (const field of ["session_user", "current_user", "function_owner", "proacl", "acl_entries",
    "runtime_has_execute", "public_acl_has_execute", "runtime_acl_entries_valid"]) {
    assert.ok(source.includes(`'${field}'`), `safe function ACL diagnostic must include ${field}`);
  }
  assert.match(source, /'grantee', CASE x\.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid\(x\.grantee\) END/);
  assert.match(source, /'grantor', pg_get_userbyid\(x\.grantor\)/);
  assert.match(source, /'grantable', x\.is_grantable/);
});

test("mapping lock input requires an integral bounded version and maps invalid timestamps to MAPPING_NOT_VALID", () => {
  assert.match(lockFunction, /v_mapping_version_numeric numeric/);
  assert.match(lockFunction, /v_mapping_version_numeric := \(v_mapping->>'version'\)::numeric/);
  assert.match(lockFunction, /v_mapping_version_numeric <> trunc\(v_mapping_version_numeric\)/);
  assert.match(lockFunction, /v_mapping_version_numeric < 1/);
  assert.match(lockFunction, /v_mapping_version_numeric > 2147483647/);
  assert.match(lockFunction, /v_mapping_version := v_mapping_version_numeric::integer/);
  const versionBlock = lockFunction.slice(
    lockFunction.indexOf("v_mapping_version_numeric :="),
    lockFunction.indexOf("v_mapping_status :="),
  );
  assert.match(versionBlock, /EXCEPTION[\s\S]*?RETURN 'MAPPING_NOT_VALID'/);

  const timestampBlock = lockFunction.slice(
    lockFunction.indexOf("v_mapping_validated_at := NULLIF"),
    lockFunction.indexOf("IF length(v_mapping_id)"),
  );
  assert.match(timestampBlock, /EXCEPTION[\s\S]*?invalid_datetime_format/);
  assert.match(timestampBlock, /invalid_text_representation/);
  assert.match(timestampBlock, /datetime_field_overflow/);
  assert.match(timestampBlock, /RETURN 'MAPPING_NOT_VALID'/);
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
  const typePrivilegeSection = source.slice(diagnosticStart, source.indexOf("MF-02 runtime sequence privilege", diagnosticStart));
  assert.equal((typePrivilegeSection.match(/t\.typelem\s*=\s*0/g) ?? []).length, 4,
    "diagnostic, source gate, cleanup, and strict assertion all exclude array rows");
  assert.match(source, /GRANT USAGE ON TYPE[\s\S]*?public\."NotificationOutboxStatus"[\s\S]*?TO nusantara_mf02_test;/,
    "the ten approved runtime enum grants remain present");
});


test("mapping revoke trigger uses a narrowly privileged SECURITY DEFINER owner", () => {
  const start = source.indexOf("CREATE OR REPLACE FUNCTION public.mf02_mapping_event_stale()");
  const end = source.indexOf("$mf02_mapping_event_stale$;", start);
  assert.ok(start >= 0 && end > start, "mapping lifecycle trigger function must be provisioned");
  const fn = source.slice(start, end + "$mf02_mapping_event_stale$;".length);
  assert.match(fn, /SECURITY DEFINER/);
  assert.match(fn, /SET search_path = pg_catalog, public, pg_temp/);
  assert.match(fn, /OLD\.status = 'VALIDATED' AND NEW\.status = 'REVOKED'/);
  assert.match(fn, /UPDATE public\."Insight"/);
  assert.match(fn, /"isActive" = FALSE, "isStale" = TRUE/);
  assert.match(source, /GRANT INSERT \(id, "productMappingId", "ownerUserId", "actorUserId", "actorType", "fromStatus", "toStatus", reason, "mappingVersion"\)[\s\S]*?TO nusantara_mf02_lock_owner/);
  assert.match(source, /GRANT UPDATE \(id, "isActive", "isStale", "staleAt", "staleReason", "updatedAt"\)[\s\S]*?TO nusantara_mf02_lock_owner/);
  assert.match(source, /REVOKE EXECUTE ON FUNCTION public\.mf02_mapping_event_stale\(\) FROM PUBLIC/);
  assert.match(source, /mapping lifecycle trigger function definition is invalid/);
  assert.ok(!MF02_INTEGRATION_TARGET.allowedObjectOwners.includes("nusantara_mf02_lock_owner"),
    "the dedicated lock owner is validated through its exact approved function ownership, not the generic object-owner allowlist");
});
