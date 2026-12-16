import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";

import {
  claimDatasetProcessingStage,
  completeDatasetProcessingStage,
  failDatasetProcessingStage,
  recoverExpiredDatasetProcessingStages,
} from "../../lib/dataset-processing-stage-worker.mjs";
import { processNextKeywordSummaryStage } from "../../lib/keyword-summary-stage.mjs";
import { runKeywordSummaryWorker } from "../../lib/keyword-summary-worker-runtime.mjs";
import { createPrismaPreflightAdapter, verifyWorkerClientPreflights, verifyWorkerDatabasePreflight } from "../../lib/mf02-worker-database-preflight.mjs";
import {
  closeWorkerFixtureManifest,
  createWorkerFixtureManifest,
  markWorkerFixtureCreated,
  markWorkerFixtureManifestCleaned,
  registerWorkerFixture,
  getAuthorizedWorkerIntegrationTarget,
  workerFixtureOwnershipMarkers,
  cleanupWorkerFixtureRows,
} from "./dataset-processing-stage-worker-fixture-manifest.mjs";

const optedIn = process.env.MF02_WORKER_RELIABILITY_PG === "1";
let expected;

async function waitWithin(promise, code, timeoutMs = 10_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(code)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function requireAuthorizedUrl() {
  expected = getAuthorizedWorkerIntegrationTarget();
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("DATABASE_URL is required when MF02_WORKER_RELIABILITY_PG=1");
  let url;
  try { url = new URL(value); }
  catch { throw new Error("DATABASE_URL is invalid; no credentials were printed"); }
  const target = {
    host: url.hostname,
    port: Number(url.port),
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
    role: decodeURIComponent(url.username),
    schema: url.searchParams.get("schema") ?? "public",
  };
  if ((url.protocol !== "postgresql:" && url.protocol !== "postgres:")
      || target.host !== expected.host || target.port !== expected.port
      || target.database !== expected.database || target.role !== expected.role
      || target.schema !== expected.schema) {
    throw new Error("DATABASE_URL does not identify the approved disposable target; no credentials were printed");
  }
  return value;
}

function fixtureClient(client, getManifest) {
  return new Proxy(client, {
    get(target, property) {
      if (property !== "$transaction") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (callback, options) => {
        const createdAttempts = [];
        const result = await target.$transaction((tx) => callback(new Proxy(tx, {
        get(transaction, txProperty) {
          if (txProperty === "datasetProcessingStageAttempt") {
            const delegate = Reflect.get(transaction, txProperty, transaction);
            return new Proxy(delegate, {
              get(delegateTarget, method) {
                const operation = Reflect.get(delegateTarget, method, delegateTarget);
                if (method === "create") return async (args) => {
                  const id = args.data?.id ?? randomUUID();
                  if (getManifest()) registerWorkerFixture(getManifest(), "attempt", id);
                  const created = await operation.call(delegateTarget, { ...args, data: { ...args.data, id } });
                  if (getManifest()) createdAttempts.push(id);
                  return created;
                };
                return typeof operation === "function" ? operation.bind(delegateTarget) : operation;
              },
            });
          }
          const value = Reflect.get(transaction, txProperty, transaction);
          return typeof value === "function" ? value.bind(transaction) : value;
        },
      })), options);
        for (const id of createdAttempts) if (getManifest()) markWorkerFixtureCreated(getManifest(), "attempt", id);
        return result;
      };
    },
  });
}

test("MF02 Keyword Summary worker reliability on the authorized test PostgreSQL target", { skip: !optedIn }, async (t) => {
  const databaseUrl = requireAuthorizedUrl();
  let rawA;
  let rawB;
  let a;
  let b;
  let manifest;
  let identityVerified = false;
  let preflightA;
  let preflightB;
  let aDisconnectedByWorker = false;
  let teardownError;
  const ids = { user: randomUUID(), dataset: randomUUID(), product: randomUUID(), uploadRun: randomUUID() };
  const uid = () => randomUUID();
  const stageIds = new Set();
  let markers;

  const verifyIdentity = async (client, label) => {
    const rows = await client.$queryRaw`SELECT current_database() AS "database", current_user AS "role", host(inet_server_addr()) AS "serverAddress", inet_server_port() AS "port", current_schema() AS "schema", current_setting('server_version_num')::integer AS "serverVersionNum"`;
    assert.equal(rows.length, 1, `${label} must return one PostgreSQL identity row`);
    const row = rows[0];
    assert.equal(row.database, expected.database, `${label} database mismatch`);
    assert.equal(row.role, expected.role, `${label} role mismatch`);
    assert.equal(row.serverAddress, expected.serverAddress, `${label} server address mismatch`);
    assert.equal(row.port, expected.port, `${label} port mismatch`);
    assert.equal(row.schema, expected.schema, `${label} schema mismatch`);
    assert.equal(row.serverVersionNum, expected.serverVersionNum, `${label} PostgreSQL version mismatch`);
    return row;
  };

  const makeStage = async () => {
    const id = uid();
    stageIds.add(id);
    registerWorkerFixture(manifest, "stage", id);
    await a.datasetProcessingStage.create({ data: {
      id,
      taskKey: markers.stageTaskKey(id),
      stageType: "KEYWORD_SUMMARY",
      status: "PENDING",
      ownerUserId: ids.user,
      triggerDatasetId: ids.dataset,
      uploadRunId: ids.uploadRun,
      subjectDatasetId: ids.dataset,
      subjectProductId: ids.product,
      retryCycle: 1,
      inputFingerprint: uid(),
      processorVersion: "worker-reliability-integration",
      attemptCount: 0,
      maxAttempts: 4,
      nextAttemptAt: new Date(0),
    } });
    markWorkerFixtureCreated(manifest, "stage", id);
    return id;
  };

  try {
    rawA = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    rawB = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const identityA = await verifyIdentity(rawA, "Prisma client A");
    const identityB = await verifyIdentity(rawB, "Prisma client B");
    assert.deepEqual(identityB, identityA, "both clients must connect to the same authorized target");
    a = fixtureClient(rawA, () => manifest);
    b = fixtureClient(rawB, () => manifest);
    [preflightA, preflightB] = await verifyWorkerClientPreflights([a, b], expected);
    assert.deepEqual(preflightB.identity, preflightA.identity, "both clients must pass the same privilege preflight");
    identityVerified = true;

    manifest = createWorkerFixtureManifest();
    markers = workerFixtureOwnershipMarkers(manifest);
    t.diagnostic(`Worker reliability fixture manifest: ${manifest.path}`);
    for (const [entity, id] of Object.entries(ids)) registerWorkerFixture(manifest, entity, id);

    await a.user.create({ data: { id: ids.user, email: markers.userEmail, name: "Worker reliability test" } }); markWorkerFixtureCreated(manifest, "user", ids.user);
    await a.dataset.create({ data: { id: ids.dataset, ownerUserId: ids.user, type: "REVIEW", source: markers.datasetSource, status: "READY" } }); markWorkerFixtureCreated(manifest, "dataset", ids.dataset);
    await a.product.create({ data: { id: ids.product, userId: ids.user, datasetId: ids.dataset, name: markers.productName } }); markWorkerFixtureCreated(manifest, "product", ids.product);
    await a.datasetUploadRun.create({ data: {
      id: ids.uploadRun,
      uploadAttemptId: markers.uploadAttemptId,
      datasetId: ids.dataset,
      ownerUserId: ids.user,
      checksum: uid(),
      datasetType: "REVIEW",
      expectedBatchCount: 1,
      expectedRecordCount: 1,
      preRejectedCount: 0,
      status: "COMPLETED",
      completedAt: new Date(),
    } });
    markWorkerFixtureCreated(manifest, "uploadRun", ids.uploadRun);

    await t.test("stopped worker lease is recovered once and attempt history survives", async () => {
      const id = await makeStage();
      const oldClaim = await claimDatasetProcessingStage(a, { stageType: "KEYWORD_SUMMARY", stageId: id });
      assert.equal(oldClaim.attemptNumber, 1);
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id}`;

      const firstRecovery = await recoverExpiredDatasetProcessingStages(b, { stageType: "KEYWORD_SUMMARY", stageIds: [id] });
      assert.equal(firstRecovery.recoveredCount, 1);
      const [pending, oldAttempt] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findFirst({ where: { stageId: id, retryCycle: 1, attemptNumber: 1 } }),
      ]);
      assert.equal(pending.status, "PENDING");
      assert.equal(pending.attemptCount, 1);
      assert.equal(oldAttempt.status, "TRANSIENT_FAILED");
      assert.equal(oldAttempt.errorCategory, "lease_expired");

      await b.$executeRaw`UPDATE "DatasetProcessingStage" SET "nextAttemptAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id} AND "status" = 'PENDING'::"DatasetProcessingStageStatus"`;
      const replacement = await claimDatasetProcessingStage(b, { stageType: "KEYWORD_SUMMARY", stageId: id });
      assert.equal(replacement.attemptNumber, 2);
      await assert.rejects(completeDatasetProcessingStage(a, oldClaim), /STAGE_CLAIM_LOST/);
      await assert.rejects(failDatasetProcessingStage(a, { ...oldClaim, errorCategory: "processing_error" }), /STAGE_CLAIM_LOST/);

      const [currentStage, attempts] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findMany({ where: { stageId: id, retryCycle: 1 }, orderBy: { attemptNumber: "asc" } }),
      ]);
      assert.equal(currentStage.status, "PROCESSING");
      assert.equal(currentStage.attemptCount, 2);
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts.map((attempt) => [attempt.attemptNumber, attempt.status]), [[1, "TRANSIENT_FAILED"], [2, "RUNNING"]]);
      assert.equal(await completeDatasetProcessingStage(b, replacement), true);
      assert.equal((await b.datasetProcessingStage.findUnique({ where: { id } })).status, "COMPLETED");
    });

    await t.test("old cycle worker cannot complete or fail a manually retried cycle", async () => {
      const id = await makeStage();
      const oldClaim = await claimDatasetProcessingStage(a, { stageType: "KEYWORD_SUMMARY", stageId: id });
      await failDatasetProcessingStage(a, { ...oldClaim, permanent: true, errorCategory: "invalid_input" });

      const retryRequestId = uid();
      registerWorkerFixture(manifest, "retryRequest", retryRequestId);
      await a.$transaction(async (tx) => {
        await tx.datasetProcessingStageRetryRequest.create({ data: {
          id: retryRequestId,
          stageId: id,
          retryCycle: 2,
          idempotencyKey: uid(),
          requestedByUserId: ids.user,
          requestedByUserRef: ids.user,
        } });
        const updated = await tx.$executeRaw`
          UPDATE "DatasetProcessingStage"
          SET "status" = 'PENDING'::"DatasetProcessingStageStatus", "retryCycle" = 2,
              "attemptCount" = 0, "nextAttemptAt" = clock_timestamp(), "workerToken" = NULL,
              "leaseExpiresAt" = NULL, "heartbeatAt" = NULL, "completedAt" = NULL,
              "errorCategory" = NULL, "updatedAt" = clock_timestamp()
          WHERE "id" = ${id} AND "status" = 'FAILED'::"DatasetProcessingStageStatus"
        `;
        assert.equal(updated, 1);
      });
      markWorkerFixtureCreated(manifest, "retryRequest", retryRequestId);
      const current = await claimDatasetProcessingStage(b, { stageType: "KEYWORD_SUMMARY", stageId: id });
      assert.equal(current.retryCycle, 2);
      await assert.rejects(completeDatasetProcessingStage(a, oldClaim), /STAGE_CLAIM_LOST/);
      await assert.rejects(failDatasetProcessingStage(a, { ...oldClaim, errorCategory: "processing_error" }), /STAGE_CLAIM_LOST/);
      const [stage, attempts] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findMany({ where: { stageId: id }, orderBy: [{ retryCycle: "asc" }, { attemptNumber: "asc" }] }),
      ]);
      assert.equal(stage.status, "PROCESSING");
      assert.equal(stage.retryCycle, 2);
      assert.equal(stage.workerToken, current.workerToken);
      assert.deepEqual(attempts.map((attempt) => [attempt.retryCycle, attempt.status]), [[1, "PERMANENT_FAILED"], [2, "RUNNING"]]);
    });

    await t.test("drain timeout leaves the claim unfinalized; restarted worker recovers it", async () => {
      const id = await makeStage();
      const shutdown = new AbortController();
      let requestStarted;
      const started = new Promise((resolve) => { requestStarted = resolve; });
      let requestAborted;
      const aborted = new Promise((resolve) => { requestAborted = resolve; });

      const runtime = runKeywordSummaryWorker({
        prisma: a,
        signal: shutdown.signal,
        pollIntervalMs: 100,
        drainTimeoutMs: 100,
        recoverExpired: (client) => recoverExpiredDatasetProcessingStages(client, { stageType: "KEYWORD_SUMMARY", stageIds: [id] }),
        processNext: (args) => processNextKeywordSummaryStage({ ...args, stageId: id, heartbeatIntervalMs: 60_000 }),
        requestKeywordSummary: ({ signal }) => {
          requestStarted();
          return new Promise((_, reject) => signal.addEventListener("abort", () => {
            requestAborted();
            reject(new DOMException("integration request aborted", "AbortError"));
          }, { once: true }));
        },
        logger: { info() {}, warn() {}, error() {} },
      });

      try {
        await waitWithin(started, "KEYWORD_REQUEST_DID_NOT_START");
        shutdown.abort();
        await waitWithin(runtime, "WORKER_DRAIN_DID_NOT_FINISH");
        aDisconnectedByWorker = true;
        await waitWithin(aborted, "KEYWORD_REQUEST_WAS_NOT_ABORTED");
      } finally {
        shutdown.abort();
        await runtime;
        aDisconnectedByWorker = true;
      }

      const [unfinalized, runningAttempt] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findFirst({ where: { stageId: id, retryCycle: 1, attemptNumber: 1 } }),
      ]);
      assert.equal(unfinalized.status, "PROCESSING");
      assert.equal(unfinalized.attemptCount, 1);
      assert.equal(runningAttempt.status, "RUNNING");

      const restartedRaw = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
      const restarted = fixtureClient(restartedRaw, () => manifest);
      try {
        await verifyIdentity(restartedRaw, "restarted Prisma client");
        const restartedPreflight = await verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(restarted), expected);
        assert.equal(restartedPreflight.status, "PASS");
        await restarted.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id}`;
        const recovered = await recoverExpiredDatasetProcessingStages(restarted, { stageType: "KEYWORD_SUMMARY", stageIds: [id] });
        assert.equal(recovered.recoveredCount, 1);
        const [stage, attempts] = await Promise.all([
          restarted.datasetProcessingStage.findUnique({ where: { id } }),
          restarted.datasetProcessingStageAttempt.findMany({ where: { stageId: id, retryCycle: 1 }, orderBy: { attemptNumber: "asc" } }),
        ]);
        assert.equal(stage.status, "PENDING");
        assert.equal(stage.attemptCount, 1);
        assert.equal(attempts.length, 1, "recovery must not create a duplicate attempt");
        assert.equal(attempts[0].status, "TRANSIENT_FAILED");
        assert.equal(attempts[0].errorCategory, "lease_expired");
      } finally {
        await restarted.$disconnect();
      }
    });
  } finally {
    if (identityVerified && manifest && b) {
      try {
        const cleanupPreflight = await verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(b), expected);
        const result = await cleanupWorkerFixtureRows(b, manifest, cleanupPreflight.cleanupAuthorization);
        if (!result.complete) throw new Error("Fixture cleanup incomplete; per-fixture results retained in manifest");
        markWorkerFixtureManifestCleaned(manifest);
        t.diagnostic(`Fixture cleanup completed for ${manifest.path}: ${JSON.stringify(result.fixtures)}`);
      } catch (error) {
        t.diagnostic(`Fixture cleanup incomplete; manifest retained at ${manifest.path}; rerun the documented cleanup command. ${error.name}`);
        teardownError = new Error(`Fixture cleanup incomplete; manifest retained at ${manifest.path}`);
      }
    }
    if (manifest) closeWorkerFixtureManifest(manifest);
    if (rawA && !aDisconnectedByWorker) {
      try { await rawA.$disconnect(); }
      catch { teardownError ??= new Error("Prisma client A disconnect failed"); }
    }
    if (rawB) {
      try { await rawB.$disconnect(); }
      catch { teardownError ??= new Error("Prisma client B disconnect failed"); }
    }
  }
  if (teardownError) throw teardownError;
});
