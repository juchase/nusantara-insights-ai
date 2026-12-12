import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { WORKER_INTEGRATION_TARGET, getAuthorizedWorkerIntegrationTarget } from "./dataset-processing-stage-worker-fixture-manifest.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("worker PostgreSQL target uses the single exact MF-02 test contract", () => {
  assert.equal(WORKER_INTEGRATION_TARGET.host, "127.0.0.1");
  assert.equal(WORKER_INTEGRATION_TARGET.port, 5432);
  assert.equal(WORKER_INTEGRATION_TARGET.database, "nusantarainsight_ai_test");
  assert.equal(WORKER_INTEGRATION_TARGET.role, "nusantara_mf02_test");
  assert.deepEqual(getAuthorizedWorkerIntegrationTarget(), WORKER_INTEGRATION_TARGET);
});

test("both Prisma clients in each integration suite pass privilege preflight before fixture DML", () => {
  const suites = [
    ["./dataset-processing-stage-worker.integration.test.mjs", "a.user.create"],
    ["./keyword-summary-worker-reliability.integration.test.mjs", "a.user.create"],
  ];
  for (const [path, firstWrite] of suites) {
    const source = read(path);
    const aPreflight = source.indexOf("verifyWorkerClientPreflights([a, b], expected)");
    const write = source.indexOf(`await ${firstWrite}`);
    assert.ok(aPreflight >= 0, `${path} must preflight both clients as one fail-closed operation`);
    assert.ok(write > aPreflight, `${path} must not fixture-write before both preflights pass`);
  }
  const retry = read("./dataset-processing-stage-retry.integration.test.mjs");
  const retryHook = retry.slice(retry.indexOf("before(async () => {"), retry.indexOf("after(async () => {"));
  assert.ok(retryHook.indexOf("verifyWorkerClientPreflights(clients, expectedTarget)") > retryHook.indexOf("assertDatabaseIdentity(identity, parsed)"),
    "the three retry-route clients must pass target and privilege preflight before the suite starts fixture DML");
  const reliability = read("./keyword-summary-worker-reliability.integration.test.mjs");
  assert.ok(reliability.indexOf("const restartedPreflight = await verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(restarted), expected)")
    < reliability.indexOf("await restarted.$executeRaw"), "the restarted Prisma client must pass preflight before recovery DML");
});

test("cleanup DML callsites re-run preflight on the exact client before passing authorization", () => {
  const worker = read("./dataset-processing-stage-worker.integration.test.mjs");
  const reliability = read("./keyword-summary-worker-reliability.integration.test.mjs");
  const cli = read("./cleanup-dataset-processing-stage-worker-fixtures.mjs");
  assert.ok(worker.lastIndexOf("verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(a), expected)")
    < worker.indexOf("cleanupWorkerFixtureRows(a, manifest, cleanupPreflight.cleanupAuthorization)"));
  assert.ok(reliability.lastIndexOf("verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(b), expected)")
    < reliability.indexOf("cleanupWorkerFixtureRows(b, manifest, cleanupPreflight.cleanupAuthorization)"));
  assert.ok(cli.indexOf("verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(prisma), target)")
    < cli.indexOf("cleanupWorkerFixtureRows(prisma, manifest, preflight.cleanupAuthorization)"));
  const manifest = read("./dataset-processing-stage-worker-fixture-manifest.mjs");
  assert.ok(manifest.indexOf("assertWorkerCleanupAuthorization(cleanupAuthorization, prisma, manifest?.target)")
    < manifest.indexOf("await prisma.$transaction(async (tx)"));
});
