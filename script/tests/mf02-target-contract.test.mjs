import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";
import { WORKER_INTEGRATION_TARGET } from "./dataset-processing-stage-worker-fixture-manifest.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("Node MF-02 suites share one exact approved target contract", () => {
  assert.deepEqual(WORKER_INTEGRATION_TARGET, MF02_INTEGRATION_TARGET);
  assert.ok(MF02_INTEGRATION_TARGET.allowedDatabaseOwners.includes("postgres"));
  assert.ok(MF02_INTEGRATION_TARGET.allowedObjectOwners.includes(MF02_INTEGRATION_TARGET.migrationRole));
  assert.ok(!MF02_INTEGRATION_TARGET.allowedDatabaseOwners.includes(MF02_INTEGRATION_TARGET.migrationRole));
  assert.ok(!MF02_INTEGRATION_TARGET.allowedObjectOwners.includes(MF02_INTEGRATION_TARGET.role));
  assert.equal(MF02_INTEGRATION_TARGET.lockFunctionOwner, "nusantara_mf02_lock_owner");
  assert.equal(MF02_INTEGRATION_TARGET.lockFunction, "public.mf02_lock_insight_inputs(jsonb)");
  assert.ok(!MF02_INTEGRATION_TARGET.allowedObjectOwners.includes(MF02_INTEGRATION_TARGET.lockFunctionOwner),
    "the dedicated lock owner stays outside the generic object-owner allowlist and is checked by exact function ownership assertions");
  const provisioning = read("../../script/provision-mf02-test-role.sql");
  assert.match(provisioning, /mf02_mapping_event_stale/);
  assert.match(provisioning, /public object owner is outside the reviewed allowlist/);
  const preflight = read("../../lib/mf02-worker-database-preflight.mjs");
  const runner = read("./run-mf02-postgresql-preflight.mjs");
  assert.match(preflight, /import \{ MF02_INTEGRATION_TARGET \} from "\.\/mf02-integration-target\.mjs"/);
  assert.match(runner, /import \{ MF02_INTEGRATION_TARGET \} from "\.\.\/\.\.\/lib\/mf02-integration-target\.mjs"/);
});

test("all four Python MF-02 suites resolve the same repository target JSON", () => {
  const shared = read("../../ai-service/app/tests/mf02_test_target.py");
  assert.match(shared, /mf02-integration-target\.json/);
  for (const path of [
    "../../ai-service/app/tests/test_keyword_stage_write_fencing_integration.py",
    "../../ai-service/app/tests/test_insight_outbox_producer_integration.py",
  ]) assert.match(read(path), /from app\.tests\.mf02_test_target import EXPECTED/);
  assert.match(shared, /def normalize_database_url\(raw_url/);
  for (const path of [
    "../../ai-service/app/tests/test_insight_outbox_producer_integration.py",
    "../../ai-service/app/tests/test_notification_outbox_dispatcher_integration.py",
    "../../ai-service/app/tests/test_notification_outbox_materializer_integration.py",
  ]) assert.match(read(path), /from app\.tests\.mf02_test_target import EXPECTED, normalize_database_url/);
  for (const path of [
    "../../ai-service/app/tests/test_notification_outbox_dispatcher_integration.py",
    "../../ai-service/app/tests/test_notification_outbox_materializer_integration.py",
  ]) assert.doesNotMatch(read(path), /test_insight_outbox_producer_integration/);
});
