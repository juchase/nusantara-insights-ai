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

const expected = { database: "nusantarainsight_ai_mf04_pgtest_fullreplay_20261205b", role: "nusantara_mf04_pgtest", host: "127.0.0.1", port: 5433, schema: "public" };
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required to run the MF02 PostgreSQL integration test");
let parsedDatabaseUrl;
try { parsedDatabaseUrl = new URL(databaseUrl); }
catch { throw new Error("DATABASE_URL must be a valid PostgreSQL URL"); }
if (parsedDatabaseUrl.protocol !== "postgresql:" && parsedDatabaseUrl.protocol !== "postgres:") throw new Error("DATABASE_URL must use the PostgreSQL protocol");
const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\//, ""));
const databaseRole = decodeURIComponent(parsedDatabaseUrl.username);
const schema = parsedDatabaseUrl.searchParams.get("schema") ?? "public";
if (parsedDatabaseUrl.hostname !== expected.host || Number(parsedDatabaseUrl.port) !== expected.port
  || databaseName !== expected.database || databaseRole !== expected.role || schema !== expected.schema) {
  throw new Error("DATABASE_URL target does not match the authorized PostgreSQL host, port, database, role, and schema");
}
test("PostgreSQL MF02 stage worker integration", async (t) => {
  let a;
  let b;
  let clientACreated = false;
  let clientBCreated = false;
  let identityVerified = false;
  let fixtureCreationStarted = false;
  const ids = { user: randomUUID(), dataset: randomUUID(), run: randomUUID(), product: randomUUID(), stages: [] };
  const uid = () => randomUUID();
  const stage = async ({ cycle = 1, count = 0, status = "PENDING", expiry = null, next = new Date(0), createdAt } = {}) => {
    const id = uid(); ids.stages.push(id);
    await a.datasetProcessingStage.create({ data: { id, taskKey: uid(), stageType: "SENTIMENT", status, ownerUserId: ids.user, triggerDatasetId: ids.dataset, uploadRunId: ids.run, subjectDatasetId: ids.dataset, subjectProductId: ids.product, retryCycle: cycle, inputFingerprint: uid(), processorVersion: "integration", attemptCount: count, workerToken: status === "PROCESSING" ? uid() : null, leaseExpiresAt: expiry, heartbeatAt: status === "PROCESSING" ? new Date() : null, nextAttemptAt: status === "PENDING" ? next : null, ...(createdAt ? { createdAt } : {}) } });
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
    a = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    clientACreated = true;
    b = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    clientBCreated = true;
    const identity = await a.$queryRaw`SELECT current_database() AS database, current_user AS role, host(inet_server_addr()) AS "serverAddress", inet_server_port() AS port, current_schema() AS schema`;
    const connected = identity[0];
    assert.equal(connected.database, expected.database, "connected database mismatch");
    assert.equal(connected.role, expected.role, "connected role mismatch");
    assert.equal(connected.port, expected.port, "connected server port mismatch");
    assert.equal(connected.schema, expected.schema, "connected schema mismatch");
    assert.ok(connected.serverAddress, "PostgreSQL did not report a server address; endpoint cannot be verified");
    assert.equal(connected.serverAddress, expected.host, "connected PostgreSQL server address mismatch");
    identityVerified = true;
    await runSubtest("database identity verified before fixtures", () => {
      assert.equal(connected.database, expected.database);
      assert.equal(connected.role, expected.role);
      assert.equal(connected.port, expected.port);
      assert.equal(connected.schema, expected.schema);
      assert.equal(connected.serverAddress, expected.host);
    });
    fixtureCreationStarted = true;
    await a.user.create({ data: { id: ids.user, email: `${uid()}@stage-worker.integration`, name: "Stage worker integration" } });
    await a.dataset.create({ data: { id: ids.dataset, ownerUserId: ids.user, type: "REVIEW", source: "integration", status: "READY" } });
    await a.datasetUploadRun.create({ data: { id: ids.run, uploadAttemptId: uid(), datasetId: ids.dataset, ownerUserId: ids.user, checksum: uid(), datasetType: "REVIEW", expectedBatchCount: 1, expectedRecordCount: 1, preRejectedCount: 0 } });
    await a.product.create({ data: { id: ids.product, userId: ids.user, datasetId: ids.dataset, name: "integration fixture" } });

    await runSubtest("concurrent claims are exclusive", async () => {
      const id = await stage();
      const claims = await Promise.all([claimDatasetProcessingStage(a), claimDatasetProcessingStage(b)]);
      assert.equal(claims.filter((x) => x?.stageId === id).length, 1);
    });
    await runSubtest("stale token cannot complete reassigned stage", async () => {
      const id = await stage({ createdAt: new Date("0001-01-01T00:00:00.000Z") });
      const old = await claimDatasetProcessingStage(a);
      assert.equal(old?.stageId, id, `initial worker failed to claim target stage ${id}; received ${old?.stageId ?? "no claim"}`);
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id}`;
      await recoverExpiredDatasetProcessingStages(b);
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "nextAttemptAt" = TIMESTAMP '0001-01-01 00:00:00' WHERE "id" = ${id} AND "status" = 'PENDING'::"DatasetProcessingStageStatus"`;
      const replacement = await claimDatasetProcessingStage(b);
      assert.equal(replacement?.stageId, id, `replacement worker failed to claim target stage ${id}; received ${replacement?.stageId ?? "no claim"}`);
      assert.notEqual(replacement.workerToken, old.workerToken, "replacement worker must have a distinct token");
      await assert.rejects(completeDatasetProcessingStage(a, { stageId: id, workerToken: old.workerToken }), /STAGE_CLAIM_LOST/);
    });
    await runSubtest("expired lease recovery schedules retry", async () => {
      const id = await stage(); const claim = await claimDatasetProcessingStage(a);
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${id}`;
      const result = await recoverExpiredDatasetProcessingStages(b);
      assert.ok(result.recovered.some((x) => x.stageId === id));
      assert.equal((await a.datasetProcessingStage.findUnique({ where: { id } })).status, "PENDING");
    });
    await runSubtest("heartbeat wins before recovery and extends lease", async () => {
      const id = await stage(); const c = await claimDatasetProcessingStage(a, { leaseMs: 60000 });
      assert.equal(await heartbeatDatasetProcessingStage(b, { stageId: id, workerToken: c.workerToken, leaseMs: 60000 }), true);
      assert.equal((await recoverExpiredDatasetProcessingStages(a)).recovered.some((x) => x.stageId === id), false);
    });
    await runSubtest("stage update failure rolls back successful attempt update", async () => {
      const id = await stage(); const c = await claimDatasetProcessingStage(a);
      const beforeStage = await b.datasetProcessingStage.findUnique({ where: { id } });
      const originalTransaction = a.$transaction.bind(a);
      let attemptUpdateCount = 0;
      const faultInjectedClient = Object.create(a);
      faultInjectedClient.$transaction = (callback, options) => originalTransaction(async (tx) => callback(new Proxy(tx, {
        get(target, property, receiver) {
          if (property === "datasetProcessingStage") return new Proxy(target.datasetProcessingStage, {
            get(stageDelegate, method, stageReceiver) {
              if (method === "updateMany") return async (...args) => {
                if (args[0]?.where?.id === id) throw new Error("integration injected stage update failure");
                return Reflect.get(stageDelegate, method, stageReceiver).apply(stageDelegate, args);
              };
              return Reflect.get(stageDelegate, method, stageReceiver);
            },
          });
          if (property === "datasetProcessingStageAttempt") return new Proxy(target.datasetProcessingStageAttempt, {
            get(attemptDelegate, method, attemptReceiver) {
              if (method === "updateMany") return async (...args) => {
                const result = await Reflect.get(attemptDelegate, method, attemptReceiver).apply(attemptDelegate, args);
                assert.equal(result.count, 1, "Attempt update must succeed before fault injection");
                attemptUpdateCount += 1;
                return result;
              };
              return Reflect.get(attemptDelegate, method, attemptReceiver);
            },
          });
          return Reflect.get(target, property, receiver);
        },
      })), options);
      await assert.rejects(completeDatasetProcessingStage(faultInjectedClient, { stageId: id, workerToken: c.workerToken }), /integration injected stage update failure/);
      assert.equal(attemptUpdateCount, 1, "Attempt mutation ran successfully inside the transaction");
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
        const id = await stage({ count: n - 1 }); const c = await claimDatasetProcessingStage(a);
        const before = Date.now();
        const result = await failDatasetProcessingStage(a, { stageId: id, workerToken: c.workerToken, errorCategory: "processing_error" });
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
    await runSubtest("permanent failure is terminal", async () => {
      const id = await stage(); const c = await claimDatasetProcessingStage(a);
      assert.equal((await failDatasetProcessingStage(a, { stageId: id, workerToken: c.workerToken, permanent: true })).terminal, true);
    });
    await runSubtest("mixed recovery batch skips manual cycles without aborting cycle one", async () => {
      const retry = await stage({ createdAt: new Date("0001-01-01T00:00:00.000Z") });
      const manual = await stage({ cycle: 2, count: 1, status: "PROCESSING", expiry: new Date(Date.now() - 60000), next: null });
      const c = await claimDatasetProcessingStage(a);
      assert.equal(c?.stageId, retry, `cycle-one recovery fixture failed to claim; received ${c?.stageId ?? "no claim"}`);
      await a.$executeRaw`UPDATE "DatasetProcessingStage" SET "leaseExpiresAt" = TIMESTAMP '0001-01-01 00:00:00' WHERE "id" = ${retry}`;
      const result = await recoverExpiredDatasetProcessingStages(b);
      assert.ok(result.recovered.some((x) => x.stageId === retry));
      const [cycleOne, manualCycle] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id: retry } }),
        b.datasetProcessingStage.findUnique({ where: { id: manual } }),
      ]);
      assert.equal(cycleOne.status, "PENDING");
      assert.equal(cycleOne.attemptCount, 1);
      assert.equal(cycleOne.errorCategory, "lease_expired");
      assert.equal(manualCycle.status, "PROCESSING");
      assert.ok(manualCycle.retryCycle > 1);
      assert.equal(manualCycle.attemptCount, 1);
    });
    await runSubtest("manual retry cycle is never claimed", async () => {
      const id = await stage({ cycle: 2 });
      const claim = await claimDatasetProcessingStage(a);
      assert.notEqual(claim?.stageId, id, `manual-cycle fixture ${id} must not be claimed`);
      const [persisted, attempts] = await Promise.all([
        b.datasetProcessingStage.findUnique({ where: { id } }),
        b.datasetProcessingStageAttempt.findMany({ where: { stageId: id } }),
      ]);
      assert.equal(persisted.status, "PENDING");
      assert.ok(persisted.retryCycle > 1);
      assert.equal(persisted.attemptCount, 0);
      assert.equal(attempts.length, 0);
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
    if (fixtureCreationStarted && identityVerified && a) {
      const cleanup = async (label, operation) => {
        try { await operation(); }
        catch (error) { cleanupErrors.push(new Error(`${label} failed: ${error.message}`, { cause: error })); }
      };
      if (ids.stages.length) await cleanup("stage attempt fixture cleanup", () => a.datasetProcessingStageAttempt.deleteMany({ where: { stageId: { in: ids.stages } } }));
      if (ids.stages.length) await cleanup("stage fixture cleanup", () => a.datasetProcessingStage.deleteMany({ where: { id: { in: ids.stages } } }));
      await cleanup("upload run fixture cleanup", () => a.datasetUploadRun.deleteMany({ where: { id: ids.run } }));
      await cleanup("product fixture cleanup", () => a.product.deleteMany({ where: { id: ids.product } }));
      await cleanup("dataset fixture cleanup", () => a.dataset.deleteMany({ where: { id: ids.dataset } }));
      await cleanup("user fixture cleanup", () => a.user.deleteMany({ where: { id: ids.user } }));
    }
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
