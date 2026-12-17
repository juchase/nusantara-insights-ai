import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const workflow = read("../../.github/workflows/mf02-postgres-integration.yml");
const bootstrap = read("../bootstrap-mf02-disposable-postgres.sql");
const runtimeProvision = read("../provision-mf02-test-role.sql");
const triggerProof = read("./mf02-trigger-dml-proof.sql");
const finalVerify = read("../verify-mf02-disposable-postgres.sql");
const suiteRunner = read("../run-mf02-postgres-e2e-suites.sh");
const targetLoader = read("../../lib/mf02-integration-target.mjs");
const producerIntegration = read("../../ai-service/app/tests/test_insight_outbox_producer_integration.py");
const dispatcherIntegration = read("../../ai-service/app/tests/test_notification_outbox_dispatcher_integration.py");
const materializerIntegration = read("../../ai-service/app/tests/test_notification_outbox_materializer_integration.py");
const pythonTarget = read("../../ai-service/app/tests/mf02_test_target.py");

test("workflow validates develop pull requests and manual dispatch with read-only scope and disposable PostgreSQL 18.2", () => {
  assert.match(workflow, /on:\s*\n\s+pull_request:\s*\n\s+branches:\s*\n\s+- develop\s*\n(?:\s+types:\s*\n(?:\s+- [a-z_]+\s*\n)+)?\s+workflow_dispatch:/);
  assert.match(workflow, /permissions:\s*\n\s+contents:\s*read/);
  assert.match(workflow, /image:\s*postgres:18\.2\s*$/m);
  assert.match(workflow, /--health-cmd/);
  assert.match(workflow, /server_version_num/);
  assert.match(workflow, /contents:\s*read/);
  assert.doesNotMatch(workflow, /secrets\./);
  assert.doesNotMatch(workflow, /pull_request_target/);
  assert.doesNotMatch(workflow, /^\s+volumes:/m);
  assert.doesNotMatch(workflow, /MF04|5433|5434/);
});

test("bootstrap gates the disposable server before mutations and scopes ACL changes to PUBLIC database ACLs", () => {
  const gate = bootstrap.indexOf("MF-02 disposable bootstrap refused: administrator connection identity mismatch");
  const firstMutation = bootstrap.search(/^CREATE ROLE/m);
  assert.ok(gate >= 0 && firstMutation > gate);
  assert.match(bootstrap, /current_setting\('server_version_num'\)::integer IS DISTINCT FROM 180002/);
  assert.match(bootstrap, /host\(inet_server_addr\(\)\).*mf02\.expected_server_address/);
  assert.match(bootstrap, /rolname=session_user AND rolsuper/,
    "bootstrap requires its verified postgres login to have SET ROLE authority");
  assert.match(bootstrap, /FROM pg_database LOOP[\s\S]*?REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC/);
  assert.doesNotMatch(bootstrap, /^\s*REVOKE\b.*\b(?:nusantara_mf02_test|nusantara_mf02_migrator)\b/im);
  assert.match(bootstrap, /CREATE DATABASE nusantarainsight_ai_test OWNER postgres/);
  assert.match(bootstrap, /CREATE ROLE nusantara_mf02_lock_owner NOLOGIN NOSUPERUSER NOCREATEDB/);
  assert.match(bootstrap, /'nusantara_mf02_lock_owner'\)\s*\)/);
  assert.match(bootstrap, /has_database_privilege\('nusantara_mf02_lock_owner', d\.oid, 'CREATE'\)/);
  assert.match(bootstrap, /has_database_privilege\('nusantara_mf02_lock_owner', d\.oid, 'TEMPORARY'\)/);
  assert.match(bootstrap, /GRANT CONNECT ON DATABASE nusantarainsight_ai_test TO nusantara_mf02_test/);
  assert.match(bootstrap, /GRANT CONNECT, TEMPORARY ON DATABASE nusantarainsight_ai_test TO nusantara_mf02_migrator/);
  assert.match(bootstrap, /GRANT USAGE, CREATE ON SCHEMA public TO nusantara_mf02_migrator/);
  assert.match(bootstrap, /ALTER DEFAULT PRIVILEGES FOR ROLE nusantara_mf02_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC/);
  assert.ok(bootstrap.indexOf("ALTER DEFAULT PRIVILEGES") < workflow.indexOf("prisma migrate deploy"));
});

test("runtime provisioning is invoked by verified postgres superuser without role membership shortcuts", () => {
  const provisionStep = workflow.indexOf("- name: Provision runtime DML allowlist");
  const nextStep = workflow.indexOf("\n      - name:", provisionStep + 1);
  assert.ok(provisionStep >= 0 && nextStep > provisionStep);
  const invocation = workflow.slice(provisionStep, nextStep);
  assert.match(invocation, /--username=postgres/);
  assert.match(invocation, /--dbname=nusantarainsight_ai_test < script\/provision-mf02-test-role\.sql/);
  assert.match(runtimeProvision, /session_user <> 'postgres' OR current_user <> 'postgres'/);
  assert.match(runtimeProvision, /rolname=session_user AND rolsuper/);

  const roleSwitch = runtimeProvision.indexOf("SET ROLE nusantara_mf02_lock_owner;");
  const roleReset = runtimeProvision.indexOf("RESET ROLE;", roleSwitch);
  assert.ok(roleSwitch > runtimeProvision.indexOf("BEGIN;"));
  assert.ok(roleReset > roleSwitch);
  assert.match(bootstrap, /m\.member IN \(SELECT oid FROM pg_roles WHERE rolname IN \('nusantara_mf02_migrator','nusantara_mf02_test','nusantara_mf02_lock_owner'\)\)/);
  for (const sql of [bootstrap, runtimeProvision]) {
    assert.doesNotMatch(sql, /GRANT\s+(?:nusantara_mf02_lock_owner|nusantara_mf02_migrator|nusantara_mf02_test)\s+TO\s+(?:nusantara_mf02_lock_owner|nusantara_mf02_migrator|nusantara_mf02_test)/i,
      "provisioning must not create role membership as a SET ROLE workaround");
  }
});

test("cluster assertions use postgres while pg_default_acl is checked in the target database", () => {
  const activeConnectionBefore = (needle) => {
    const needleIndex = bootstrap.indexOf(needle);
    assert.ok(needleIndex >= 0, `missing SQL assertion ${needle}`);
    const connections = [...bootstrap.matchAll(/^\\connect\s+(\S+)\s+(\S+)\s*$/gm)]
      .filter((match) => match.index < needleIndex);
    assert.ok(connections.length > 0, `missing explicit connection before ${needle}`);
    const active = connections.at(-1);
    return { database: active[1], role: active[2], index: active.index };
  };

  const databasePrivilege = activeConnectionBefore("effective database privilege assertion");
  assert.deepEqual({ database: databasePrivilege.database, role: databasePrivilege.role }, {
    database: "postgres",
    role: "postgres",
  });

  const defaultAcl = activeConnectionBefore("FROM pg_roles r JOIN pg_default_acl");
  assert.deepEqual({ database: defaultAcl.database, role: defaultAcl.role }, {
    database: "nusantarainsight_ai_test",
    role: "postgres",
  });
  const targetIdentityGate = bootstrap.indexOf(
    "current_database() IS DISTINCT FROM 'nusantarainsight_ai_test'",
    defaultAcl.index,
  );
  const defaultAclAssertion = bootstrap.indexOf("FROM pg_roles r JOIN pg_default_acl", defaultAcl.index);
  const targetIdentityGateEnd = bootstrap.indexOf("\n$$;", defaultAcl.index);
  assert.ok(targetIdentityGate >= 0 && targetIdentityGate < defaultAclAssertion);
  assert.ok(targetIdentityGateEnd > defaultAclAssertion);

  const alterDefaults = activeConnectionBefore("ALTER DEFAULT PRIVILEGES FOR ROLE nusantara_mf02_migrator");
  assert.deepEqual({ database: alterDefaults.database, role: alterDefaults.role }, {
    database: "nusantarainsight_ai_test",
    role: "nusantara_mf02_migrator",
  });
});

test("migrated type ACLs are diagnosed and normalized before strict runtime preflight", () => {
  const migrate = workflow.indexOf("prisma migrate deploy");
  const provision = workflow.indexOf("Provision runtime DML allowlist");
  const preflight = workflow.indexOf("Run strict two-client runtime preflight");
  assert.ok(migrate >= 0 && provision > migrate && preflight > provision);
  const diagnostic = runtimeProvision.indexOf("SELECT t.typname,");
  const sourceGate = runtimeProvision.indexOf("DO $mf02_verify_public_type_usage_source$");
  const cleanup = runtimeProvision.indexOf("DO $mf02_revoke_public_type_usage$");
  const typeAssertion = runtimeProvision.indexOf("MF-02 runtime type privilege set is invalid");
  assert.ok(diagnostic >= 0 && sourceGate > diagnostic && cleanup > sourceGate && typeAssertion > cleanup);
});

test("workflow service IP is a separate exact server-identity value while client URL remains fixed", () => {
  assert.match(workflow, /--filter 'ancestor=postgres:18\.2'/);
  assert.match(workflow, /MF02_POSTGRES_SERVER_ADDRESS=%s/);
  assert.match(workflow, /postgresql:\/\/nusantara_mf02_test@127\.0\.0\.1:5432\/nusantarainsight_ai_test/);
  assert.match(workflow, /postgresql:\/\/nusantara_mf02_migrator@127\.0\.0\.1:5432\/nusantarainsight_ai_test/);
  assert.match(targetLoader, /GITHUB_ACTIONS !== "true"/);
  assert.match(targetLoader, /isIP\(serverAddressOverride\) !== 4/);
  assert.match(runtimeProvision, /mf02\.expected_server_address/);
  assert.match(runtimeProvision, /current_setting\('server_version_num'\)::integer IS DISTINCT FROM 180002/);
});

test("dynamic server address override is GitHub-only and cannot retarget the client endpoint", () => {
  const moduleUrl = new URL("../../lib/mf02-integration-target.mjs", import.meta.url).href;
  const script = `import { MF02_INTEGRATION_TARGET as t } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify({host:t.host,serverAddress:t.serverAddress}));`;
  const baseEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GITHUB_ACTIONS: "true",
    MF02_POSTGRES_SERVER_ADDRESS: "172.18.0.8",
  };
  const accepted = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: baseEnv });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout), { host: "127.0.0.1", serverAddress: "172.18.0.8" });

  const localOverride = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...baseEnv, GITHUB_ACTIONS: "false" },
  });
  assert.notEqual(localOverride.status, 0);
  assert.doesNotMatch(localOverride.stderr, /postgresql:\/\/|password|secret/i);

  const invalidAddress = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...baseEnv, MF02_POSTGRES_SERVER_ADDRESS: "outside.example" },
  });
  assert.notEqual(invalidAddress.status, 0);
  assert.doesNotMatch(invalidAddress.stderr, /postgresql:\/\/|password|secret/i);
});

test("trigger proof distinguishes valid DML and catches only P0001 under rollback without EXECUTE", () => {
  assert.match(triggerProof, /current_user IS DISTINCT FROM 'nusantara_mf02_test'/);
  assert.match(triggerProof, /has_function_privilege\(current_user, 'public\.mf02_retry_actor_guard\(\)', 'EXECUTE'\)/);
  assert.match(triggerProof, /MF02_PRODUCT_MAPPING_COLUMN_PRIVILEGE_CONTRACT_FAILED/);
  assert.match(triggerProof, /INSERT INTO public\.\"ProductMapping\"/);
  assert.match(triggerProof, /UPDATE public\.\"ProductMapping\"[\s\S]*?status='VALIDATED'/);
  assert.match(triggerProof, /MF02_PRODUCT_MAPPING_TRIGGER_DML_FAILED/);
  const validDml = triggerProof.indexOf("-- Valid DML invokes the trigger and must succeed");
  const invalidDml = triggerProof.indexOf("DO $mf02_expect_invalid_retry$");
  assert.ok(validDml >= 0 && invalidDml > validDml, "valid attempt must precede the invalid manual retry");
  assert.match(triggerProof, /'INITIAL', 'mf02-trigger-proof-worker'/);
  assert.match(triggerProof, /'MANUAL_RETRY', 'mf02-trigger-proof-worker'/);
  assert.match(triggerProof, /GET STACKED DIAGNOSTICS observed_sqlstate = RETURNED_SQLSTATE/);
  assert.match(triggerProof, /IF observed_sqlstate <> 'P0001' THEN\s+RAISE;\s+END IF;/);
  assert.match(triggerProof, /RAISE NOTICE 'MF02_EXPECTED_TRIGGER_REJECTION %', observed_sqlstate/);
  assert.match(triggerProof, /IF observed_sqlstate IS NULL THEN\s+RAISE EXCEPTION 'MF02_TRIGGER_GUARD_DID_NOT_REJECT_INVALID_DML'/);
  assert.match(workflow, /grep -q 'MF02_EXPECTED_TRIGGER_REJECTION P0001'/);
  assert.match(triggerProof, /BEGIN;[\s\S]*DO \$mf02_expect_invalid_retry\$[\s\S]*ROLLBACK;\s*$/);
  assert.doesNotMatch(triggerProof, /ON_ERROR_STOP off|\\if :ERROR/);
  assert.doesNotMatch(triggerProof, /^\s*GRANT\b/im);
});

test("seven integration suites use their opt-in flags in a serial fail-fast runner", () => {
  for (const flag of [
    "MF02_RUN_POSTGRES_INTEGRATION",
    "MF02_RUN_OUTBOX_INTEGRATION",
    "MF02_RUN_OUTBOX_DISPATCHER_INTEGRATION",
    "MF02_RUN_OUTBOX_MATERIALIZER_INTEGRATION",
    "MF02_WORKER_STAGE_PG",
    "MF02_WORKER_STAGE_RETRY_PG",
    "MF02_WORKER_RELIABILITY_PG",
  ]) assert.ok(suiteRunner.includes(flag), `missing opt-in ${flag}`);
  assert.match(suiteRunner, /^set -euo pipefail/m);
  assert.doesNotMatch(suiteRunner, /&\s*$/m);
  assert.match(workflow, /Run the seven PostgreSQL integration suites serially/);
  assert.match(workflow, /if: always\(\)/);
  assert.match(workflow, /mf02-e2e-report\/summary\.md/);
});

test("Python suite target normalization is shared and independent of producer opt-in", () => {
  assert.match(pythonTarget, /def normalize_database_url\(raw_url/);
  assert.doesNotMatch(pythonTarget, /MF02_RUN_OUTBOX_INTEGRATION/);
  for (const source of [producerIntegration, dispatcherIntegration, materializerIntegration]) {
    assert.match(source, /from app\.tests\.mf02_test_target import EXPECTED, normalize_database_url/);
    assert.match(source, /normalize_database_url\(raw_url\)|normalize_database_url\(os\.environ\.get\("DATABASE_URL"\)\)/);
  }
  for (const source of [dispatcherIntegration, materializerIntegration]) {
    assert.doesNotMatch(source, /from app\.tests\.test_insight_outbox_producer_integration import/);
    assert.match(source, /MF02_RUN_OUTBOX_(?:DISPATCHER|MATERIALIZER)_INTEGRATION/);
    assert.match(source, /identity\["host"\] = urlsplit\((?:normalized_url|database_url)\)\.hostname/);
  }
  assert.match(producerIntegration, /MF02_RUN_OUTBOX_INTEGRATION/);
  assert.match(producerIntegration, /identity\["host"\] = urlsplit\(database_url\)\.hostname/);
});

test("final catalog verifier checks migrations, all-database privileges, function ACL, triggers, and Prisma isolation", () => {
  for (const expression of [
    "mf02_expected_migration_count",
    "rolled_back_at",
    "migration_row_count <> expected_count",
    "finished_at IS NULL AND rolled_back_at IS NULL",
    "has_database_privilege('nusantara_mf02_test'",
    "has_database_privilege('nusantara_mf02_migrator'",
    "has_function_privilege('nusantara_mf02_test'",
    "public.\"_prisma_migrations\"",
    "tgenabled='D'",
  ]) assert.ok(finalVerify.includes(expression), `missing final verification ${expression}`);
  assert.doesNotMatch(finalVerify, /^\s*(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE)\b/im);
});
