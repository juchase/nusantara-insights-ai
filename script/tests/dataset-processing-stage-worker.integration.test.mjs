import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";

import {
  claimDatasetProcessingStage,
  completeDatasetProcessingStage,
  failDatasetProcessingStage,
  heartbeatDatasetProcessingStage,
  recoverExpiredDatasetProcessingStages,
} from "../../lib/dataset-processing-stage-worker.mjs";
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
import {
  createPrismaPreflightAdapter,
  verifyWorkerDatabasePreflight,
  verifyWorkerClientPreflights,
} from "../../lib/mf02-worker-database-preflight.mjs";

const optedIn = process.env.MF02_WORKER_STAGE_PG === "1";
let expected;

function requireAuthorizedTarget() {
  expected = getAuthorizedWorkerIntegrationTarget();
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("DATABASE_URL is required when MF02_WORKER_STAGE_PG=1");
  let parsedDatabaseUrl;
  try { parsedDatabaseUrl = new URL(value); }
  catch { throw new Error("DATABASE_URL must be a valid PostgreSQL URL"); }
  if (parsedDatabaseUrl.protocol !== "postgresql:" && parsedDatabaseUrl.protocol !== "postgres:") throw new Error("DATABASE_URL must use the PostgreSQL protocol");
  const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\//, ""));
  const databaseRole = decodeURIComponent(parsedDatabaseUrl.username);
  const schema = parsedDatabaseUrl.searchParams.get("schema") ?? "public";
  if (parsedDatabaseUrl.hostname !== expected.host || Number(parsedDatabaseUrl.port) !== expected.port
    || databaseName !== expected.database || databaseRole !== expected.role || schema !== expected.schema) {
    throw new Error("DATABASE_URL target does not match the authorized PostgreSQL host, port, database, role, and schema");
  }
  return value;
}

function makeGate() {
  let resolveReached;
  let release;
  const reached = new Promise((resolve) => { resolveReached = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  return { reached, resolveReached, wait, release };
}

async function waitForGate(promise, failureCode, timeoutMs = 10_000) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(failureCode)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timeout); }
}

function instrumentClaimClient(client, onClaimResult) {
  return new Proxy(client, {
    get(target, property) {
      if (property !== "$transaction") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (callback, options) => target.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS "pid"`;
        const tracedTx = new Proxy(tx, {
          get(transactionTarget, txProperty) {
            if (txProperty === "$queryRaw") {
              return async (strings, ...values) => {
                const rows = await transactionTarget.$queryRaw(strings, ...values);
                const sql = strings.join("?");
                if (sql.includes('FROM "DatasetProcessingStage"') && sql.includes("FOR UPDATE SKIP LOCKED")) {
                  await onClaimResult({ pid, rows });
                }
                return rows;
              };
            }
            const value = Reflect.get(transactionTarget, txProperty, transactionTarget);
            return typeof value === "function" ? value.bind(transactionTarget) : value;
          },
        });
        return callback(tracedTx);
      }, options);
    },
  });
}

function instrumentFixtureClient(client, getManifest) {
  return new Proxy(client, {
    get(target, property) {
      if (property !== "$transaction") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (callback, options) => {
        const createdAttempts = [];
        const result = await target.$transaction(async (tx) => callback(new Proxy(tx, {
        get(transactionTarget, txProperty) {
          if (txProperty === "datasetProcessingStageAttempt") {
            const delegate = Reflect.get(transactionTarget, txProperty, transactionTarget);
            return new Proxy(delegate, {
              get(delegateTarget, method) {
                if (method === "create") {
                  return async (args) => {
                    const id = args.data?.id ?? randomUUID();
                    if (getManifest()) registerWorkerFixture(getManifest(), "attempt", id);
                    const created = await delegateTarget.create({ ...args, data: { ...args.data, id } });
                    if (getManifest()) createdAttempts.push(id);
                    return created;
                  };
                }
                const value = Reflect.get(delegateTarget, method, delegateTarget);
                return typeof value === "function" ? value.bind(delegateTarget) : value;
              },
            });
          }
          const value = Reflect.get(transactionTarget, txProperty, transactionTarget);
          return typeof value === "function" ? value.bind(transactionTarget) : value;
        },
      })), options);
        for (const id of createdAttempts) if (getManifest()) markWorkerFixtureCreated(getManifest(), "attempt", id);
        return result;
      };
    },
  });
}

test("PostgreSQL MF02 stage worker integration", { skip: !optedIn }, async (t) => {
  const databaseUrl = requireAuthorizedTarget();
  let a;
  let b;
  let clientACreated = false;
  let clientBCreated = false;
  let identityVerified = false;
  let preflightA;
  let preflightB;
  const ids = { user: randomUUID(), dataset: randomUUID(), run: randomUUID(), product: randomUUID() };
  let manifest;
  const uid = () => randomUUID();
  const stage = async ({ cycle = 1, count = 0, status = "PENDING", expiry = null, next = new Date(0), createdAt } = {}) => {
    const id = uid();
    const retryRequestId = cycle > 1 ? uid() : null;
    registerWorkerFixture(manifest, "stage", id);
    if (retryRequestId) registerWorkerFixture(manifest, "retryRequest", retryRequestId);
    const markers = workerFixtureOwnershipMarkers(manifest);
    await a.$transaction(async (tx) => {
      await tx.datasetProcessingStage.create({ data: { id, taskKey: markers.stageTaskKey(id), stageType: "SENTIMENT", status, ownerUserId: ids.user, triggerDatasetId: ids.dataset, uploadRunId: ids.run, subjectDatasetId: ids.dataset, subjectProductId: ids.product, retryCycle: cycle, inputFingerprint: uid(), processorVersion: "integration", attemptCount: count, workerToken: status === "PROCESSING" ? uid() : null, leaseExpiresAt: expiry, heartbeatAt: status === "PROCESSING" ? new Date() : null, nextAttemptAt: status === "PENDING" ? next : null, ...(createdAt ? { createdAt } : {}) } });
      if (retryRequestId) {
        await tx.datasetProcessingStageRetryRequest.create({ data: {
          id: retryRequestId,
          stageId: id,
          retryCycle: cycle,
          idempotencyKey: uid(),
          requestedByUserId: ids.user,
          requestedByUserRef: ids.user,
        } });
      }
      for (let attemptNumber = 1; attemptNumber <= count; attemptNumber += 1) {
        const manualFirstAttempt = cycle > 1 && attemptNumber === 1;
        await tx.datasetProcessingStageAttempt.create({ data: {
          id: uid(),
          stageId: id,
          retryCycle: cycle,
          attemptNumber,
          attemptKind: attemptNumber === 1 ? (cycle === 1 ? "INITIAL" : "MANUAL_RETRY") : "AUTOMATIC_RETRY",
          status: "TRANSIENT_FAILED",
          workerToken: uid(),
          terminal: false,
          ...(manualFirstAttempt ? { requestedByUserId: ids.user, requestedByUserRef: ids.user } : {}),
          startedAt: new Date(Date.now() - (count - attemptNumber + 2) * 1_000),
          finishedAt: new Date(Date.now() - (count - attemptNumber + 1) * 1_000),
          errorCategory: "processing_error",
        } });
      }
    });
    markWorkerFixtureCreated(manifest, "stage", id);
    if (retryRequestId) markWorkerFixtureCreated(manifest, "retryRequest", retryRequestId);
    return id;
  };
  let primaryError;
  let cleanupErrors = [];
  const subtestFailures = [];
  const runSubtest = async (name, fn) => {
    let failureCaptured = false;
    try {
      await t.test(name, async (subtest) => {
        try {
          await fn(subtest);
        } catch (error) {
          failureCaptured = true;
          subtestFailures.push({ name, error });
          throw error;
        }
      });
    } catch (error) {
      if (!failureCaptured) subtestFailures.push({ name, error });
    }
  };
  try {
    a = instrumentFixtureClient(new PrismaClient({ datasources: { db: { url: databaseUrl } } }), () => manifest);
    clientACreated = true;
    b = instrumentFixtureClient(new PrismaClient({ datasources: { db: { url: databaseUrl } } }), () => manifest);
    clientBCreated = true;
    [preflightA, preflightB] = await verifyWorkerClientPreflights([a, b], expected);
    const connectedA = preflightA.identity;
    const connectedB = preflightB.identity;
    assert.deepEqual(connectedB, connectedA, "Prisma clients must resolve to the same verified target and privilege snapshot");
    identityVerified = true;
    await runSubtest("both Prisma clients independently verify database identity before fixtures", () => {
      assert.deepEqual(connectedA, connectedB);
      assert.equal(preflightA.status, "PASS");
      assert.equal(preflightB.status, "PASS");
      assert.equal(connectedA.database_name, expected.database);
      assert.equal(connectedA.role_name, expected.role);
      assert.equal(connectedA.server_port, expected.port);
      assert.equal(connectedA.schema_name, expected.schema);
      assert.equal(connectedA.server_version_num, expected.serverVersionNum);
      assert.equal(connectedA.server_address, expected.serverAddress);
    });
    manifest = createWorkerFixtureManifest();
    const markers = workerFixtureOwnershipMarkers(manifest);
    t.diagnostic(`Worker fixture manifest: ${manifest.path}`);
    for (const [entity, id] of [["user", ids.user], ["dataset", ids.dataset], ["uploadRun", ids.run], ["product", ids.product]]) {
      registerWorkerFixture(manifest, entity, id);
    }
    await a.user.create({ data: { id: ids.user, email: markers.userEmail, name: "Stage worker integration" } }); markWorkerFixtureCreated(manifest, "user", ids.user);
    await a.dataset.create({ data: { id: ids.dataset, ownerUserId: ids.user, type: "REVIEW", source: markers.datasetSource, status: "READY" } }); markWorkerFixtureCreated(manifest, "dataset", ids.dataset);
    await a.datasetUploadRun.create({ data: { id: ids.run, uploadAttemptId: markers.uploadAttemptId, datasetId: ids.dataset, ownerUserId: ids.user, checksum: uid(), datasetType: "REVIEW", expectedBatchCount: 1, expectedRecordCount: 1, preRejectedCount: 0 } }); markWorkerFixtureCreated(manifest, "uploadRun", ids.run);
    await a.product.create({ data: { id: ids.product, userId: ids.user, datasetId: ids.dataset, name: markers.productName } }); markWorkerFixtureCreated(manifest, "product", ids.product);

    await runSubtest("concurrent claims are exclusive", async () => {
      const id = await stage();
      const firstLock = makeGate();
      const secondEvaluated = makeGate();
      const releaseFirst = makeGate();
      let firstPid;
      let secondPid;
      let claimA;
      let claimB;
      let barrierError;
      try {
        const tracedA = instrumentClaimClient(a, async ({ pid, rows }) => {
          firstPid = pid;
          firstLock.resolveReached(rows);
          if (rows.some((row) => row.id === id)) await releaseFirst.wait;
        });
        claimA = claimDatasetProcessingStage(tracedA, { stageId: id });
        const firstRows = await waitForGate(firstLock.reached, "FIRST_CLAIM_DID_NOT_REACH_LOCKED_SELECT");
        assert.equal(firstRows.filter((row) => row.id === id).length, 1);

        const tracedB = instrumentClaimClient(b, async ({ pid, rows }) => {
          secondPid = pid;
          secondEvaluated.resolveReached(rows);
        });
        claimB = claimDatasetProcessingStage(tracedB, { stageId: id });
        const secondRows = await waitForGate(secondEvaluated.reached, "SECOND_CLAIM_DID_NOT_EVALUATE_SELECT");
        assert.equal(secondRows.some((row) => row.id === id), false);
      } catch (error) {
        barrierError = error;
      } finally {
        releaseFirst.release();
      }
      const settled = await Promise.allSettled([claimA, claimB].filter(Boolean));
      const rejected = settled.find((result) => result.status === "rejected");
      if (rejected) throw rejected.reason;
      if (barrierError) throw barrierError;
      const [resultA, resultB] = settled.map((result) => result.value);
      assert.notEqual(firstPid, secondPid);
      assert.equal([resultA, resultB].filter((claim) => claim?.stageId === id).length, 1);
    });
    await runSubtest("stale token cannot complete reassigned stage", async () => {
      const id = await stage({ createdAt: new Date("0001-01-01T00:00:00.000Z") });
      const old = await claimDatasetProcessingStage(a, { stageId: id });
      assert.equal(old?.stageId, id, `initial worker failed to claim target stage ${id}; received ${old?.stageId ?? "no claim"}`);
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id}`;
      await recoverExpiredDatasetProcessingStages(b, { stageIds: [id] });
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "nextAttemptAt" = TIMESTAMP '0001-01-01 00:00:00' WHERE "id" = ${id} AND "status" = 'PENDING'::"DatasetProcessingStageStatus"`;
      const replacement = await claimDatasetProcessingStage(b, { stageId: id });
      assert.equal(replacement?.stageId, id, `replacement worker failed to claim target stage ${id}; received ${replacement?.stageId ?? "no claim"}`);
      assert.notEqual(replacement.workerToken, old.workerToken, "replacement worker must have a distinct token");
      await assert.rejects(completeDatasetProcessingStage(a, { stageId: id, retryCycle: old.retryCycle, workerToken: old.workerToken }), /STAGE_CLAIM_LOST/);
    });
    await runSubtest("expired lease recovery schedules retry", async () => {
      const id = await stage(); const claim = await claimDatasetProcessingStage(a, { stageId: id });
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id}`;
      const result = await recoverExpiredDatasetProcessingStages(b, { stageIds: [id] });
      assert.ok(result.recovered.some((x) => x.stageId === id));
      assert.equal((await a.datasetProcessingStage.findUnique({ where: { id } })).status, "PENDING");
    });
    await runSubtest("heartbeat wins before recovery and extends lease", async () => {
      const id = await stage(); const c = await claimDatasetProcessingStage(a, { stageId: id, leaseMs: 60000 });
      assert.equal(await heartbeatDatasetProcessingStage(b, { stageId: id, retryCycle: c.retryCycle, workerToken: c.workerToken, leaseMs: 60000 }), true);
      assert.equal((await recoverExpiredDatasetProcessingStages(a, { stageIds: [id] })).recovered.some((x) => x.stageId === id), false);
    });
    await runSubtest("heartbeat rejects a missing active Attempt", async () => {
      const id = await stage();
      const claim = await claimDatasetProcessingStage(a, { stageId: id });
      const before = await a.datasetProcessingStage.findUnique({ where: { id } });
      await a.datasetProcessingStageAttempt.deleteMany({ where: {
        stageId: id, retryCycle: claim.retryCycle, attemptNumber: claim.attemptNumber, workerToken: claim.workerToken,
      } });
      assert.equal(await heartbeatDatasetProcessingStage(b, claim), false);
      const after = await b.datasetProcessingStage.findUnique({ where: { id } });
      assert.equal(after.leaseExpiresAt.getTime(), before.leaseExpiresAt.getTime());
      assert.equal(after.heartbeatAt.getTime(), before.heartbeatAt.getTime());
    });
    await runSubtest("heartbeat rejects an Attempt that is no longer RUNNING", async () => {
      const id = await stage();
      const claim = await claimDatasetProcessingStage(a, { stageId: id });
      const before = await a.datasetProcessingStage.findUnique({ where: { id } });
      await a.datasetProcessingStageAttempt.updateMany({
        where: { stageId: id, retryCycle: claim.retryCycle, attemptNumber: claim.attemptNumber, workerToken: claim.workerToken, status: "RUNNING" },
        data: { status: "PERMANENT_FAILED", terminal: true, finishedAt: new Date(), errorCategory: "processing_error" },
      });
      assert.equal(await heartbeatDatasetProcessingStage(b, claim), false);
      const after = await b.datasetProcessingStage.findUnique({ where: { id } });
      assert.equal(after.leaseExpiresAt.getTime(), before.leaseExpiresAt.getTime());
      assert.equal(after.heartbeatAt.getTime(), before.heartbeatAt.getTime());
    });
    await runSubtest("heartbeat rejects wrong worker token and retry cycle", async () => {
      const id = await stage();
      const claim = await claimDatasetProcessingStage(a, { stageId: id });
      const before = await a.datasetProcessingStage.findUnique({ where: { id } });
      assert.equal(await heartbeatDatasetProcessingStage(b, { ...claim, workerToken: uid() }), false);
      assert.equal(await heartbeatDatasetProcessingStage(b, { ...claim, retryCycle: claim.retryCycle + 1 }), false);
      const after = await b.datasetProcessingStage.findUnique({ where: { id } });
      assert.equal(after.leaseExpiresAt.getTime(), before.leaseExpiresAt.getTime());
      assert.equal(after.heartbeatAt.getTime(), before.heartbeatAt.getTime());
    });
    await runSubtest("successful Stage and Attempt writes both roll back after injected Stage failure", async () => {
      const id = await stage(); const c = await claimDatasetProcessingStage(a, { stageId: id });
      const beforeStage = await b.datasetProcessingStage.findUnique({ where: { id } });
      let attemptUpdateCount = 0;
      let stageUpdateCount = 0;
      const originalClient = a;
      const faultInjectedClient = {
        $transaction(callback, options) {
          return originalClient.$transaction((transactionClient) => callback(new Proxy(transactionClient, {
            get(target, property) {
              if (property === "datasetProcessingStage") return new Proxy(target.datasetProcessingStage, {
                get(delegate, method) {
                  const operation = Reflect.get(delegate, method, delegate);
                  if (method === "updateMany") return async (...args) => {
                    const result = await operation.apply(delegate, args);
                    if (args[0]?.where?.id === id) {
                      assert.equal(result.count, 1, "Stage update must succeed before fault injection");
                      stageUpdateCount += 1;
                      throw new Error("integration injected stage update failure");
                    }
                    return result;
                  };
                  return typeof operation === "function" ? operation.bind(delegate) : operation;
                },
              });
              if (property === "datasetProcessingStageAttempt") return new Proxy(target.datasetProcessingStageAttempt, {
                get(delegate, method) {
                  const operation = Reflect.get(delegate, method, delegate);
                  if (method === "updateMany") return async (...args) => {
                    const result = await operation.apply(delegate, args);
                    assert.equal(result.count, 1, "Attempt update must succeed before fault injection");
                    attemptUpdateCount += 1;
                    return result;
                  };
                  return typeof operation === "function" ? operation.bind(delegate) : operation;
                },
              });
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          })), options);
        },
      };
      await assert.rejects(completeDatasetProcessingStage(faultInjectedClient, { stageId: id, retryCycle: c.retryCycle, workerToken: c.workerToken }), /integration injected stage update failure/);
      assert.equal(attemptUpdateCount, 1, "Attempt mutation ran successfully inside the transaction");
      assert.equal(stageUpdateCount, 1, "Stage mutation ran successfully before the injected transaction failure");
      const [attempt, afterStage] = await Promise.all([
        b.datasetProcessingStageAttempt.findFirst({ where: { stageId: id } }),
        b.datasetProcessingStage.findUnique({ where: { id } }),
      ]);
      assert.equal(attempt.status, "RUNNING", "Attempt update must be rolled back to its pre-transaction state");
      assert.equal(attempt.finishedAt, null);
      assert.deepEqual(afterStage, beforeStage, "Stage must be unchanged after transaction rollback");
    });
    await runSubtest("retry delays and fourth attempt terminal", async () => {
      for (const [n, delay] of [[1, 60000], [2, 300000], [3, 900000], [4, null]]) {
        const id = await stage({ count: n - 1 }); const c = await claimDatasetProcessingStage(a, { stageId: id });
        const before = Date.now();
        const result = await failDatasetProcessingStage(a, { stageId: id, retryCycle: c.retryCycle, workerToken: c.workerToken, errorCategory: "processing_error" });
        const after = Date.now();
        const [persisted, attempt] = await Promise.all([
          b.datasetProcessingStage.findUnique({ where: { id } }),
          b.datasetProcessingStageAttempt.findFirst({ where: { stageId: id, attemptNumber: n } }),
        ]);
        assert.equal(result.terminal, n === 4);
        assert.equal(persisted.attemptCount, n);
        assert.equal(persisted.errorCategory, "processing_error");
        assert.equal(persisted.status, n === 4 ? "FAILED" : "PENDING");
        assert.equal(attempt.terminal, n === 4);
        assert.equal(attempt.status, "TRANSIENT_FAILED");
        if (delay) {
          assert.ok(persisted.nextAttemptAt instanceof Date);
          assert.ok(persisted.nextAttemptAt.getTime() >= before + delay - 3000);
          assert.ok(persisted.nextAttemptAt.getTime() <= after + delay + 3000);
        } else assert.equal(persisted.nextAttemptAt, null);
      }
    });
    await runSubtest("manual cycle fourth attempt is AUTOMATIC_RETRY and a fifth claim is impossible", async () => {
      const id = await stage({ cycle: 2, count: 3 });
      const claim = await claimDatasetProcessingStage(a, { stageId: id });
      assert.equal(claim.attemptNumber, 4);
      const fourth = await b.datasetProcessingStageAttempt.findFirst({ where: {
        stageId: id, retryCycle: 2, attemptNumber: 4,
      } });
      assert.equal(fourth.attemptKind, "AUTOMATIC_RETRY");
      assert.equal(fourth.status, "RUNNING");
      const failed = await failDatasetProcessingStage(a, { ...claim, errorCategory: "processing_error" });
      assert.equal(failed.terminal, true);
      assert.equal(await claimDatasetProcessingStage(b, { stageId: id }), null);
      const [persisted, attempts] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findMany({ where: { stageId: id, retryCycle: 2 } }),
      ]);
      assert.equal(persisted.status, "FAILED");
      assert.equal(persisted.attemptCount, 4);
      assert.equal(attempts.length, 4);
      assert.equal(attempts.some((attempt) => attempt.attemptNumber === 5), false);
    });
    await runSubtest("permanent failure is terminal", async () => {
      const id = await stage(); const c = await claimDatasetProcessingStage(a, { stageId: id });
      assert.equal((await failDatasetProcessingStage(a, { stageId: id, retryCycle: c.retryCycle, workerToken: c.workerToken, permanent: true })).terminal, true);
    });
    await runSubtest("manual retry cycle is claimed with its requester and completed", async () => {
      const id = await stage({ cycle: 2 });
      const claim = await claimDatasetProcessingStage(a, { stageId: id });
      assert.equal(claim?.stageId, id);
      assert.equal(claim.retryCycle, 2);
      assert.equal(claim.attemptNumber, 1);
      const attempt = await b.datasetProcessingStageAttempt.findFirst({ where: { stageId: id, retryCycle: 2 } });
      assert.equal(attempt.attemptKind, "MANUAL_RETRY");
      assert.equal(attempt.requestedByUserId, ids.user);
      assert.equal(attempt.requestedByUserRef, ids.user);
      assert.equal(await heartbeatDatasetProcessingStage(b, { ...claim, leaseMs: 60000 }), true);
      assert.equal(await completeDatasetProcessingStage(a, claim), true);
      const completed = await b.datasetProcessingStage.findUnique({ where: { id } });
      assert.equal(completed.status, "COMPLETED");
      assert.equal(completed.retryCycle, 2);
      assert.equal(completed.attemptCount, 1);
      const completedAttempt = await b.datasetProcessingStageAttempt.findFirst({ where: {
        stageId: id, retryCycle: 2, attemptNumber: 1,
      } });
      assert.equal(completedAttempt.status, "SUCCEEDED");
      assert.equal(completedAttempt.terminal, true);
      assert.ok(completedAttempt.finishedAt instanceof Date);
      assert.equal(completedAttempt.errorCategory, null);
    });
    await runSubtest("cycle-one worker cannot mutate a claimed manual cycle", async () => {
      const id = await stage();
      const old = await claimDatasetProcessingStage(a, { stageId: id });
      assert.equal((await failDatasetProcessingStage(a, { ...old, permanent: true, errorCategory: "invalid_input" })).terminal, true);
      const retryRequestId = uid();
      registerWorkerFixture(manifest, "retryRequest", retryRequestId);
      await a.$transaction(async (tx) => {
        await tx.datasetProcessingStageRetryRequest.create({ data: {
          id: retryRequestId, stageId: id, retryCycle: 2, idempotencyKey: uid(),
          requestedByUserId: ids.user, requestedByUserRef: ids.user,
        } });
        const updated = await tx.$executeRaw`
          UPDATE "DatasetProcessingStage"
          SET "status" = 'PENDING'::"DatasetProcessingStageStatus",
              "retryCycle" = 2,
              "attemptCount" = 0,
              "nextAttemptAt" = clock_timestamp(),
              "workerToken" = NULL,
              "leaseExpiresAt" = NULL,
              "heartbeatAt" = NULL,
              "completedAt" = NULL,
              "errorCategory" = NULL,
              "updatedAt" = clock_timestamp()
          WHERE "id" = ${id} AND "status" = 'FAILED'::"DatasetProcessingStageStatus"
        `;
        assert.equal(updated, 1, "manual retry fixture must transition the failed stage");
      });
      markWorkerFixtureCreated(manifest, "retryRequest", retryRequestId);
      const current = await claimDatasetProcessingStage(b, { stageId: id });
      assert.equal(current.retryCycle, 2);
      assert.equal(await heartbeatDatasetProcessingStage(a, old), false);
      await assert.rejects(completeDatasetProcessingStage(a, old), /STAGE_CLAIM_LOST/);
      await assert.rejects(failDatasetProcessingStage(a, old), /STAGE_CLAIM_LOST/);
      const [stageAfter, attempts] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findMany({ where: { stageId: id }, orderBy: { retryCycle: "asc" } }),
      ]);
      assert.equal(stageAfter.status, "PROCESSING");
      assert.equal(stageAfter.retryCycle, 2);
      assert.equal(stageAfter.workerToken, current.workerToken);
      assert.deepEqual(attempts.map(({ retryCycle, status }) => [retryCycle, status]), [
        [1, "PERMANENT_FAILED"], [2, "RUNNING"],
      ]);
    });
    await runSubtest("manual cycle recovery handles only its active attempt", async () => {
      const id = await stage({ cycle: 3 });
      const claim = await claimDatasetProcessingStage(a, { stageId: id });
      assert.equal(claim.retryCycle, 3);
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id}`;
      const result = await recoverExpiredDatasetProcessingStages(b, { stageIds: [id] });
      assert.ok(result.recovered.some((item) => item.stageId === id));
      const [persisted, attempts] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findMany({ where: { stageId: id }, orderBy: { retryCycle: "asc" } }),
      ]);
      assert.equal(persisted.status, "PENDING");
      assert.equal(persisted.retryCycle, 3);
      assert.equal(persisted.attemptCount, 1);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].retryCycle, 3);
      assert.equal(attempts[0].attemptKind, "MANUAL_RETRY");
      assert.equal(attempts[0].status, "TRANSIENT_FAILED");
    });
    if (subtestFailures.length) {
      primaryError = new AggregateError(
        subtestFailures.map(({ name, error }) => new Error(`Subtest failed: ${name}`, { cause: error })),
        `${subtestFailures.length} integration subtest(s) failed`,
      );
      throw primaryError;
    }
  } catch (error) {
    primaryError ??= error;
  } finally {
    if (identityVerified && a && manifest) {
      try {
        const cleanupPreflight = await verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(a), expected);
        const result = await cleanupWorkerFixtureRows(a, manifest, cleanupPreflight.cleanupAuthorization);
        if (!result.complete) throw new Error("Fixture cleanup incomplete; per-fixture results retained in manifest");
        markWorkerFixtureManifestCleaned(manifest);
        t.diagnostic(`Fixture cleanup completed for manifest ${manifest.path}: ${JSON.stringify(result.fixtures)}`);
      } catch (error) {
        const recovery = `Cleanup is incomplete; manifest retained at ${manifest.path}. Review it, then run: node script/tests/cleanup-dataset-processing-stage-worker-fixtures.mjs "${manifest.path}"`;
        cleanupErrors.push(new Error(`${recovery}. ${error.message}`, { cause: error }));
      }
    }
    if (manifest) closeWorkerFixtureManifest(manifest);
    const disconnect = async (label, client, created) => {
      if (!created || !client) return;
      try { await client.$disconnect(); }
      catch (error) { cleanupErrors.push(new Error(`${label} disconnect failed: ${error.message}`, { cause: error })); }
    };
    await disconnect("PrismaClient A", a, clientACreated);
    await disconnect("PrismaClient B", b, clientBCreated);
  }
  if (primaryError) {
    if (cleanupErrors.length) primaryError.cleanupErrors = cleanupErrors;
    throw primaryError;
  }
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Integration fixture cleanup or PrismaClient disconnect failed");
});
