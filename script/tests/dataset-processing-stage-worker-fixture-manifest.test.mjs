import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  closeWorkerFixtureManifest,
  cleanupWorkerFixtureRows,
  createWorkerFixtureManifest,
  markWorkerFixtureCreated,
  readWorkerFixtureManifest,
  registerWorkerFixture,
  workerFixtureOwnershipMarkers,
} from "./dataset-processing-stage-worker-fixture-manifest.mjs";

const ids = {
  user: "77777777-7777-4777-8777-777777777777",
  dataset: "66666666-6666-4666-8666-666666666666",
  uploadRun: "44444444-4444-4444-8444-444444444444",
  product: "55555555-5555-4555-8555-555555555555",
  stage: "33333333-3333-4333-8333-333333333333",
  retryRequest: "88888888-8888-4888-8888-888888888888",
  attempt: "99999999-9999-4999-8999-999999999999",
};

function seedRows(manifest, overrides = {}) {
  const marker = workerFixtureOwnershipMarkers(manifest);
  return {
    user: { id: ids.user, email: overrides.userEmail ?? marker.userEmail },
    dataset: { id: ids.dataset, ownerUserId: ids.user, source: marker.datasetSource },
    uploadRun: { id: ids.uploadRun, uploadAttemptId: marker.uploadAttemptId, datasetId: ids.dataset, ownerUserId: ids.user },
    product: { id: ids.product, name: marker.productName, userId: ids.user, datasetId: ids.dataset },
    stage: { id: ids.stage, taskKey: marker.stageTaskKey(ids.stage), ownerUserId: ids.user, triggerDatasetId: ids.dataset, uploadRunId: ids.uploadRun, subjectDatasetId: ids.dataset, subjectProductId: ids.product },
    retryRequest: { id: ids.retryRequest, stageId: ids.stage, requestedByUserId: ids.user, requestedByUserRef: ids.user },
    attempt: { id: ids.attempt, stageId: ids.stage, requestedByUserId: null, requestedByUserRef: null },
  };
}

function fakePrisma(seed, { failOnDeleteNumber = 0 } = {}) {
  const delegates = {
    user: "user", dataset: "dataset", uploadRun: "datasetUploadRun", product: "product",
    stage: "datasetProcessingStage", attempt: "datasetProcessingStageAttempt",
    retryRequest: "datasetProcessingStageRetryRequest",
  };
  const rows = new Map(Object.entries(seed).map(([entity, row]) => [entity, new Map([[row.id, { ...row }]])]));
  const calls = [];
  return {
    rows,
    calls,
    async $transaction(callback) {
      const draft = new Map([...rows].map(([entity, items]) => [entity, new Map([...items].map(([id, row]) => [id, { ...row }]))]));
      const tx = Object.fromEntries(Object.entries(delegates).map(([entity, name]) => [name, {
        async findUnique({ where }) { return draft.get(entity).get(where.id) ?? null; },
        async deleteMany({ where }) {
          calls.push({ entity, where });
          if (calls.length === failOnDeleteNumber) throw new Error("injected delete failure");
          const row = draft.get(entity).get(where.id);
          if (!row || Object.entries(where).some(([key, value]) => row[key] !== value)) return { count: 0 };
          draft.get(entity).delete(where.id);
          return { count: 1 };
        },
      }]));
      const value = await callback(tx);
      for (const [entity, items] of draft) rows.set(entity, items);
      return value;
    },
  };
}

function prepareAll(manifest, { markCreated = false } = {}) {
  for (const [entity, id] of Object.entries(ids)) {
    registerWorkerFixture(manifest, entity, id);
    if (markCreated) markWorkerFixtureCreated(manifest, entity, id);
  }
}

test("cleanup DML is blocked without a client-bound successful preflight", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mf02-fixture-manifest-"));
  let manifest;
  try {
    manifest = createWorkerFixtureManifest({ baseDirectory: directory });
    prepareAll(manifest); // Simulates process loss after INSERT but before CREATED is flushed.
    const db = fakePrisma(seedRows(manifest));
    closeWorkerFixtureManifest(manifest);
    const recovered = readWorkerFixtureManifest(manifest.path);
    assert.ok([...recovered.fixtures.values()].every((fixture) => fixture.state === "PREPARED"));

    await assert.rejects(cleanupWorkerFixtureRows(db, recovered), /successful preflight/);
    assert.equal(db.calls.length, 0);
    assert.ok([...db.rows.values()].every((items) => items.size === 1));
    assert.ok([...recovered.fixtures.values()].every((fixture) => fixture.state === "PREPARED"));
  } finally {
    if (manifest && !manifest.closed) closeWorkerFixtureManifest(manifest);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an ID collision cannot invoke cleanup before client-bound preflight", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mf02-fixture-collision-"));
  let manifest;
  try {
    manifest = createWorkerFixtureManifest({ baseDirectory: directory });
    prepareAll(manifest); // PREPARED only: insertion did not succeed for the collided user ID.
    const db = fakePrisma(seedRows(manifest, { userEmail: "pre-existing@example.invalid" }));
    await assert.rejects(cleanupWorkerFixtureRows(db, manifest), /successful preflight/);
    assert.equal(db.calls.length, 0, "all ownership must be verified before the first DELETE");
    assert.equal(db.rows.get("user").has(ids.user), true);
    assert.equal(manifest.cleanupComplete, false);
  } finally {
    if (manifest && !manifest.closed) closeWorkerFixtureManifest(manifest);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cleanup retry remains blocked and leaves fixture rows untouched without authorization", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mf02-fixture-retry-"));
  let manifest;
  try {
    manifest = createWorkerFixtureManifest({ baseDirectory: directory });
    prepareAll(manifest, { markCreated: true });
    const db = fakePrisma(seedRows(manifest), { failOnDeleteNumber: 2 });
    await assert.rejects(cleanupWorkerFixtureRows(db, manifest), /successful preflight/);
    assert.ok([...db.rows.values()].every((items) => items.size === 1), "preflight failure leaves all rows untouched");
    assert.equal(manifest.cleanupComplete, false);
    assert.equal(db.calls.length, 0);
    assert.equal(db.rows.get("user").has(ids.user), true);
  } finally {
    if (manifest && !manifest.closed) closeWorkerFixtureManifest(manifest);
    rmSync(directory, { recursive: true, force: true });
  }
});
