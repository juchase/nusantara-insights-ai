import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { after, before } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";



import { getAuthorizedWorkerIntegrationTarget } from "./dataset-processing-stage-worker-fixture-manifest.mjs";
import { verifyWorkerClientPreflights } from "../../lib/mf02-worker-database-preflight.mjs";

// Opt-in PostgreSQL integration test for the MF-02 manual retry route.
// Default discovery must skip. The authorized target is resolved only inside
// the before hook after MF02_WORKER_STAGE_RETRY_PG=1; DATABASE_URL is never
// read at module import time.
const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(new URL("../../app/api/dataset-processing-stages/[stageId]/retry/route.ts", import.meta.url));
const optedIn = process.env.MF02_WORKER_STAGE_RETRY_PG === "1";
let expectedTarget;

let databaseUrl;
let clients = [];
let ownerPrisma;
let requesterPrisma;
let observerPrisma;
const fixtureIds = {
  users: [],
  datasets: [],
  products: [],
  uploadRuns: [],
  stages: [],
  attempts: [],
  retryRequests: [],
};

function safeTargetError(code) {
  return new Error(code);
}

async function readDatabaseIdentity(prisma) {
  const [identity] = await prisma.$queryRaw`
    SELECT current_database() AS "database",
           current_user AS "role",
           current_schema() AS "schema",
           inet_server_addr()::text AS "serverAddress",
           current_setting('port')::integer AS "port",
           current_setting('server_version_num')::integer AS "serverVersionNum"
  `;
  return identity;
}

function assertDatabaseIdentity(identity, url) {
  const serverAddress = String(identity.serverAddress ?? "").split("/")[0];
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw safeTargetError("MF02_RETRY_TARGET_REJECTED_PROTOCOL");
  }
  if (url.hostname !== expectedTarget.host
      || Number(url.port) !== expectedTarget.port
      || decodeURIComponent(url.username) !== expectedTarget.role
      || identity.database !== expectedTarget.database
      || identity.role !== expectedTarget.role
      || identity.schema !== expectedTarget.schema
      || serverAddress !== expectedTarget.serverAddress
      || Number(identity.port) !== expectedTarget.port
      || Number(identity.serverVersionNum) !== expectedTarget.serverVersionNum) {
    throw safeTargetError("MF02_RETRY_DATABASE_IDENTITY_MISMATCH");
  }
}

function assertPrismaApi(prisma) {
  for (const method of ["$transaction", "$queryRaw", "$executeRaw", "$disconnect"]) {
    if (typeof prisma[method] !== "function") {
      throw safeTargetError(`PRISMA_METHOD_UNAVAILABLE:${method}`);
    }
  }

  const requiredModelMethods = {
    user: ["create", "delete", "deleteMany", "findUnique"],
    dataset: ["create", "deleteMany"],
    product: ["create", "deleteMany"],
    datasetUploadRun: ["create", "deleteMany"],
    datasetProcessingStage: ["create", "deleteMany", "findUniqueOrThrow", "update"],
    datasetProcessingStageAttempt: ["count", "create", "deleteMany", "findMany"],
    datasetProcessingStageRetryRequest: ["create", "deleteMany", "findMany", "findUnique", "findUniqueOrThrow"],
  };

  for (const [delegateName, methods] of Object.entries(requiredModelMethods)) {
    const delegate = prisma[delegateName];
    if (!delegate) throw safeTargetError(`PRISMA_DELEGATE_UNAVAILABLE:${delegateName}`);
    for (const method of methods) {
      if (typeof delegate[method] !== "function") {
        throw safeTargetError(`PRISMA_METHOD_UNAVAILABLE:${delegateName}.${method}`);
      }
    }
  }
}

function makeRoutePost({ prisma, requesterId, transactionProxy } = {}) {
  const source = readFileSync(routePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const sandbox = {
    exports,
    require(specifier) {
      if (specifier === "next/server") {
        return { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } };
      }
      if (specifier === "next-auth") {
        return { getServerSession: async () => requesterId ? { user: { id: requesterId } } : null };
      }
      if (specifier.includes("auth/[...nextauth]")) return { authOptions: {} };
      if (specifier === "@/lib/prisma") return { prisma: transactionProxy ?? instrumentClient(prisma) };
      throw new Error("Unexpected route dependency");
    },
  };
  vm.runInNewContext(compiled, sandbox, { filename: routePath });
  return exports.POST;
}

function makeRequest(idempotencyKey) {
  return { headers: new Headers({ "Idempotency-Key": idempotencyKey }) };
}

function makeContext(stageId) {
  return { params: Promise.resolve({ stageId }) };
}

function makeGate() {
  let release;
  let resolveReached;
  const reached = new Promise((resolve) => { resolveReached = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  return { reached, release, resolveReached, wait };
}

async function waitForGate(promise, failureCode, timeoutMs = 10_000) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(safeTargetError(failureCode)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function instrumentClient(client, { afterStageLock, beforeStageLock, failAfterStageUpdate } = {}) {
  return new Proxy(client, {
    get(target, property) {
      if (property !== "$transaction") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (callback, options) => target.$transaction(async (tx) => {
        const [backend] = await tx.$queryRaw`SELECT pg_backend_pid() AS "pid"`;
        const transactionClient = new Proxy(tx, {
          get(transactionTarget, txProperty) {
            if (txProperty === "$queryRaw") {
              return async (strings, ...values) => {
                const sql = strings.join("?");
                if (sql.includes('FROM "DatasetProcessingStage"') && sql.includes("FOR UPDATE")) {
                  await beforeStageLock?.(backend.pid);
                  const rows = await transactionTarget.$queryRaw(strings, ...values);
                  await afterStageLock?.(backend.pid);
                  return rows;
                }
                return transactionTarget.$queryRaw(strings, ...values);
              };
            }
            if (txProperty === "$executeRaw" && failAfterStageUpdate) {
              return async (strings, ...values) => {
                const sql = strings.join("?");
                const result = await transactionTarget.$executeRaw(strings, ...values);
                if (sql.includes('UPDATE "DatasetProcessingStage"')) {
                  failAfterStageUpdate(result);
                  throw new Error("injected post-update transaction failure");
                }
                return result;
              };
            }
            if (txProperty === "datasetProcessingStageRetryRequest") {
              const delegate = Reflect.get(transactionTarget, txProperty, transactionTarget);
              return new Proxy(delegate, {
                get(delegateTarget, delegateProperty) {
                  if (delegateProperty === "create") {
                    return async (args) => {
                      const stageId = args.data?.stageId;
                      const id = args.data?.id ?? randomUUID();
                      if (fixtureIds?.stages.includes(stageId)
                          && !fixtureIds.retryRequests.includes(id)) {
                        fixtureIds.retryRequests.push(id);
                      }
                      return delegateTarget.create({ ...args, data: { ...args.data, id } });
                    };
                  }
                  const value = Reflect.get(delegateTarget, delegateProperty, delegateTarget);
                  return typeof value === "function" ? value.bind(delegateTarget) : value;
                },
              });
            }
            const value = Reflect.get(transactionTarget, txProperty, transactionTarget);
            return typeof value === "function" ? value.bind(transactionTarget) : value;
          },
        });
        return callback(transactionClient);
      }, options);
    },
  });
}

async function createUser(label) {
  const id = randomUUID();
  fixtureIds.users.push(id);
  const record = await ownerPrisma.user.create({
    data: { id, email: `mf02-retry-${label}-${id}@example.invalid`, name: `MF02 retry ${label}` },
    select: { id: true },
  });
  return record.id;
}

async function createFixture({ pending = false } = {}) {
  const ownerId = await createUser("owner");
  const datasetId = randomUUID();
  fixtureIds.datasets.push(datasetId);
  await ownerPrisma.dataset.create({
    data: {
      id: datasetId,
      ownerUserId: ownerId,
      type: "REVIEW",
      source: "mf02_manual_retry_integration",
      displayName: `MF02 retry fixture ${datasetId}`,
      status: "PROCESSED",
    },
  });

  const productId = randomUUID();
  fixtureIds.products.push(productId);
  await ownerPrisma.product.create({
    data: { id: productId, userId: ownerId, datasetId, name: `MF02 Retry ${productId}` },
  });

  const uploadRunId = randomUUID();
  const uploadAttemptId = randomUUID();
  fixtureIds.uploadRuns.push(uploadRunId);
  await ownerPrisma.datasetUploadRun.create({
    data: {
      id: uploadRunId,
      uploadAttemptId,
      datasetId,
      ownerUserId: ownerId,
      checksum: randomUUID().replaceAll("-", ""),
      datasetType: "REVIEW",
      expectedBatchCount: 1,
      expectedRecordCount: 1,
      preRejectedCount: 0,
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });

  const stageId = randomUUID();
  fixtureIds.stages.push(stageId);
  await ownerPrisma.datasetProcessingStage.create({
    data: {
      id: stageId,
      taskKey: `mf02-retry-test:${stageId}`,
      stageType: "KEYWORD_SUMMARY",
      status: pending ? "PENDING" : "FAILED",
      ownerUserId: ownerId,
      triggerDatasetId: datasetId,
      uploadRunId,
      subjectDatasetId: datasetId,
      subjectProductId: productId,
      retryCycle: 1,
      inputFingerprint: randomUUID().replaceAll("-", ""),
      processorVersion: "mf02-manual-retry-integration-test",
      attemptCount: pending ? 0 : 4,
      maxAttempts: 4,
      nextAttemptAt: pending ? new Date() : null,
      startedAt: pending ? null : new Date(Date.now() - 60_000),
      completedAt: null,
      errorCategory: pending ? null : "processing_error",
    },
  });

  if (!pending) {
    const attempts = [
      { attemptNumber: 1, attemptKind: "INITIAL", status: "TRANSIENT_FAILED", terminal: false },
      { attemptNumber: 2, attemptKind: "AUTOMATIC_RETRY", status: "TRANSIENT_FAILED", terminal: false },
      { attemptNumber: 3, attemptKind: "AUTOMATIC_RETRY", status: "TRANSIENT_FAILED", terminal: false },
      { attemptNumber: 4, attemptKind: "AUTOMATIC_RETRY", status: "PERMANENT_FAILED", terminal: true },
    ];
    for (const attempt of attempts) {
      const attemptId = randomUUID();
      fixtureIds.attempts.push(attemptId);
      const { terminal: fixtureTerminal, ...attemptFields } = attempt;
      const terminalForDatabase = attemptFields.status === "PERMANENT_FAILED"
        || attemptFields.attemptNumber === 4;
      assert.equal(fixtureTerminal, terminalForDatabase);
      await ownerPrisma.datasetProcessingStageAttempt.create({
        data: {
          id: attemptId,
          stageId,
          retryCycle: 1,
          ...attemptFields,
          terminal: terminalForDatabase,
          workerToken: randomUUID(),
          startedAt: new Date(Date.now() - 120_000 + attempt.attemptNumber * 1_000),
          finishedAt: new Date(Date.now() - 60_000 + attempt.attemptNumber * 1_000),
          errorCategory: "processing_error",
        },
      });
    }
  }

  return { ownerId, datasetId, productId, uploadRunId, stageId };
}

async function captureRetryRequestIds(stageIds) {
  if (stageIds.length === 0) return;
  const requests = await ownerPrisma.datasetProcessingStageRetryRequest.findMany({
    where: { stageId: { in: stageIds } },
    select: { id: true },
  });
  for (const { id } of requests) {
    if (!fixtureIds.retryRequests.includes(id)) fixtureIds.retryRequests.push(id);
  }
}

async function cleanupFixtures() {
  if (!ownerPrisma || !fixtureIds) return;
  await captureRetryRequestIds(fixtureIds.stages);
  if (fixtureIds.retryRequests.length) {
    await ownerPrisma.datasetProcessingStageRetryRequest.deleteMany({ where: { id: { in: fixtureIds.retryRequests } } });
  }
  if (fixtureIds.attempts.length) {
    await ownerPrisma.datasetProcessingStageAttempt.deleteMany({ where: { id: { in: fixtureIds.attempts } } });
  }
  if (fixtureIds.stages.length) {
    await ownerPrisma.datasetProcessingStage.deleteMany({ where: { id: { in: fixtureIds.stages } } });
  }
  if (fixtureIds.uploadRuns.length) {
    await ownerPrisma.datasetUploadRun.deleteMany({ where: { id: { in: fixtureIds.uploadRuns } } });
  }
  if (fixtureIds.products.length) {
    await ownerPrisma.product.deleteMany({ where: { id: { in: fixtureIds.products } } });
  }
  if (fixtureIds.datasets.length) {
    await ownerPrisma.dataset.deleteMany({ where: { id: { in: fixtureIds.datasets } } });
  }
  if (fixtureIds.users.length) {
    await ownerPrisma.user.deleteMany({ where: { id: { in: fixtureIds.users } } });
  }
  for (const ids of Object.values(fixtureIds)) ids.length = 0;
}

async function withFixture(run) {
  try {
    const fixture = await createFixture();
    await run(fixture);
  } finally {
    await cleanupFixtures();
  }
}

async function readStage(stageId) {
  return ownerPrisma.datasetProcessingStage.findUniqueOrThrow({ where: { id: stageId } });
}

async function readRequests(stageId) {
  return ownerPrisma.datasetProcessingStageRetryRequest.findMany({
    where: { stageId }, orderBy: { retryCycle: "asc" },
  });
}

async function assertFailedState(stageId, expectedRequests = 0) {
  const stage = await readStage(stageId);
  assert.equal(stage.status, "FAILED");
  assert.equal(stage.retryCycle, 1);
  assert.equal(stage.attemptCount, 4);
  assert.equal((await readRequests(stageId)).length, expectedRequests);
  const attempts = await ownerPrisma.datasetProcessingStageAttempt.findMany({
    where: { stageId }, orderBy: { attemptNumber: "asc" },
  });
  assert.deepEqual(attempts.map(({ retryCycle, attemptNumber }) => [retryCycle, attemptNumber]),
    [[1, 1], [1, 2], [1, 3], [1, 4]]);
}

async function assertPendingRetryState(stageId, expectedRequests = 1) {
  const stage = await readStage(stageId);
  assert.equal(stage.status, "PENDING");
  assert.equal(stage.retryCycle, 2);
  assert.equal(stage.attemptCount, 0);
  assert.equal((await readRequests(stageId)).length, expectedRequests);
  const attempts = await ownerPrisma.datasetProcessingStageAttempt.findMany({
    where: { stageId }, orderBy: [{ retryCycle: "asc" }, { attemptNumber: "asc" }],
  });
  assert.deepEqual(attempts.map(({ retryCycle, attemptNumber }) => [retryCycle, attemptNumber]),
    [[1, 1], [1, 2], [1, 3], [1, 4]]);
}

before(async () => {
  if (!optedIn) return;
  // Resolve the single reviewed target only after explicit suite opt-in.
  expectedTarget = getAuthorizedWorkerIntegrationTarget();
  databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw safeTargetError("DATABASE_URL_REQUIRED_FOR_MF02_RETRY_INTEGRATION");
  let parsed;
  try { parsed = new URL(databaseUrl); } catch { throw safeTargetError("DATABASE_URL_INVALID"); }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw safeTargetError("MF02_RETRY_TARGET_REJECTED_PROTOCOL");
  }
  if (parsed.hostname !== expectedTarget.host
      || Number(parsed.port) !== expectedTarget.port
      || decodeURIComponent(parsed.username) !== expectedTarget.role
      || decodeURIComponent(parsed.pathname.replace(/^\//, "")) !== expectedTarget.database
      || (parsed.searchParams.get("schema") ?? "public") !== expectedTarget.schema) {
    throw safeTargetError("MF02_RETRY_URL_IDENTITY_MISMATCH");
  }

  const { PrismaClient } = await import("@prisma/client");
  clients = [new PrismaClient({ datasources: { db: { url: databaseUrl } } }),
    new PrismaClient({ datasources: { db: { url: databaseUrl } } }),
    new PrismaClient({ datasources: { db: { url: databaseUrl } } })];
  [ownerPrisma, requesterPrisma, observerPrisma] = clients;
  for (const client of clients) assertPrismaApi(client);
  for (const client of clients) {
    let identity;
    try {
      identity = await readDatabaseIdentity(client);
    } catch {
      throw safeTargetError("MF02_RETRY_IDENTITY_CHECK_FAILED");
    }
    assertDatabaseIdentity(identity, parsed);
  }
  await verifyWorkerClientPreflights(clients, expectedTarget);
});

after(async () => {
  try { await cleanupFixtures(); } finally {
    await Promise.all(clients.map((client) => client.$disconnect()));
  }
});

test("non-FAILED stage returns 409 without creating a retry request", { skip: !optedIn }, async () => {
  try {
    const fixture = await createFixture({ pending: true });
    const response = await makeRoutePost({ prisma: ownerPrisma, requesterId: fixture.ownerId })(
      makeRequest(randomUUID()), makeContext(fixture.stageId));
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "STAGE_NOT_FAILED");
    const stage = await readStage(fixture.stageId);
    assert.equal(stage.status, "PENDING");
    assert.equal(stage.retryCycle, 1);
    assert.equal(stage.attemptCount, 0);
    assert.equal((await readRequests(fixture.stageId)).length, 0);
    assert.equal((await ownerPrisma.datasetProcessingStageAttempt.count({ where: { stageId: fixture.stageId } })), 0);
  } finally { await cleanupFixtures(); }
});

test("successful retry and same-key replay preserve one cycle and historical attempts", { skip: !optedIn }, async () => {
  await withFixture(async ({ ownerId, stageId }) => {
    const post = makeRoutePost({ prisma: ownerPrisma, requesterId: ownerId });
    const key = randomUUID();
    const first = await post(makeRequest(key), makeContext(stageId));
    assert.equal(first.status, 202);
    assert.deepEqual(JSON.parse(JSON.stringify(first.body)), {
      status: "accepted", stageId, retryCycle: 2, idempotentReplay: false,
    });
    const afterFirst = await readStage(stageId);
    assert.equal(afterFirst.status, "PENDING");
    assert.equal(afterFirst.retryCycle, 2);
    assert.equal(afterFirst.attemptCount, 0);
    const requests = await readRequests(stageId);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].idempotencyKey, key);
    assert.equal(requests[0].requestedByUserId, ownerId);
    assert.equal(requests[0].requestedByUserRef, ownerId);

    const replay = await post(makeRequest(key), makeContext(stageId));
    assert.equal(replay.status, 200);
    assert.deepEqual(JSON.parse(JSON.stringify(replay.body)), {
      status: "accepted", stageId, retryCycle: 2, idempotentReplay: true,
    });
    assert.equal((await readStage(stageId)).retryCycle, 2);
    assert.equal((await readRequests(stageId)).length, 1);
    const attempts = await ownerPrisma.datasetProcessingStageAttempt.findMany({
      where: { stageId }, orderBy: [{ retryCycle: "asc" }, { attemptNumber: "asc" }],
    });
    assert.equal(attempts.length, 4);
    assert.deepEqual(attempts.map(({ retryCycle, attemptNumber }) => [retryCycle, attemptNumber]),
      [[1, 1], [1, 2], [1, 3], [1, 4]]);
  });
});

test("different key after stage becomes PENDING returns 409 without another cycle", { skip: !optedIn }, async () => {
  await withFixture(async ({ ownerId, stageId }) => {
    const post = makeRoutePost({ prisma: ownerPrisma, requesterId: ownerId });
    assert.equal((await post(makeRequest(randomUUID()), makeContext(stageId))).status, 202);
    const response = await post(makeRequest(randomUUID()), makeContext(stageId));
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "STAGE_NOT_FAILED");
    await assertPendingRetryState(stageId, 1);
  });
});

test("same key with a different recorded requester returns idempotency conflict", { skip: !optedIn }, async () => {
  await withFixture(async ({ ownerId, stageId }) => {
    const otherRequesterId = await createUser("requester");
    const key = randomUUID();
    const retryRequestId = randomUUID();
    fixtureIds.retryRequests.push(retryRequestId);
    await ownerPrisma.datasetProcessingStageRetryRequest.create({ data: {
      id: retryRequestId,
      stageId,
      retryCycle: 2,
      idempotencyKey: key,
      requestedByUserId: otherRequesterId,
      requestedByUserRef: otherRequesterId,
    } });

    const response = await makeRoutePost({ prisma: ownerPrisma, requesterId: ownerId })(
      makeRequest(key), makeContext(stageId));
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "IDEMPOTENCY_KEY_CONFLICT");
    await assertFailedState(stageId, 1);
    const stored = await ownerPrisma.datasetProcessingStageRetryRequest.findUniqueOrThrow({ where: { id: retryRequestId } });
    assert.equal(stored.requestedByUserId, otherRequesterId);
    assert.equal(stored.requestedByUserRef, otherRequesterId);
  });
});

test("failure after the real stage UPDATE rolls back both route writes", { skip: !optedIn }, async () => {
  await withFixture(async ({ ownerId, stageId }) => {
    let stageRowsUpdatedInsideTransaction;
    const injected = makeRoutePost({
      prisma: ownerPrisma,
      requesterId: ownerId,
      transactionProxy: instrumentClient(ownerPrisma, {
        failAfterStageUpdate: (rowCount) => { stageRowsUpdatedInsideTransaction = rowCount; },
      }),
    });
    const response = await injected(makeRequest(randomUUID()), makeContext(stageId));
    assert.equal(stageRowsUpdatedInsideTransaction, 1);
    assert.equal(response.status, 500);
    assert.equal(response.body.code, "RETRY_REQUEST_FAILED");
    await assertFailedState(stageId, 0);
  });
});

async function waitForStageLockWait(pid, blockerPid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [activity] = await observerPrisma.$queryRaw`
      SELECT wait_event_type AS "waitEventType",
             pg_blocking_pids(pid) AS "blockingPids"
      FROM pg_stat_activity
      WHERE pid = ${pid}
    `;
    if (activity?.waitEventType === "Lock" && activity.blockingPids.includes(blockerPid)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw safeTargetError("POSTGRES_STAGE_LOCK_CONTENTION_NOT_OBSERVED");
}

for (const sameKey of [true, false]) {
  test(`concurrent independent clients serialize retry requests (${sameKey ? "same key" : "different keys"})`, { skip: !optedIn }, async () => {
    await withFixture(async ({ ownerId, stageId }) => {
      const firstHasLock = makeGate();
      const secondStartedLock = makeGate();
      const allowFirstToContinue = makeGate();
      let firstPid;
      let secondPid;
      const clientA = instrumentClient(ownerPrisma, {
        afterStageLock: async (pid) => { firstPid = pid; firstHasLock.resolveReached(pid); await allowFirstToContinue.wait; },
      });
      const clientB = instrumentClient(requesterPrisma, {
        beforeStageLock: async (pid) => { secondPid = pid; secondStartedLock.resolveReached(pid); },
      });
      const postA = makeRoutePost({ prisma: ownerPrisma, requesterId: ownerId, transactionProxy: clientA });
      const postB = makeRoutePost({ prisma: requesterPrisma, requesterId: ownerId, transactionProxy: clientB });
      const keyA = randomUUID();
      const keyB = sameKey ? keyA : randomUUID();
      const resultA = postA(makeRequest(keyA), makeContext(stageId));
      let resultB;
      let contentionError;
      try {
        await waitForGate(firstHasLock.reached, "FIRST_RETRY_DID_NOT_REACH_STAGE_LOCK");
        resultB = postB(makeRequest(keyB), makeContext(stageId));
        await waitForGate(secondStartedLock.reached, "SECOND_RETRY_DID_NOT_REACH_STAGE_LOCK");
        await waitForStageLockWait(secondPid, firstPid);
      } catch (error) {
        contentionError = error;
      } finally {
        allowFirstToContinue.release();
      }
      const settled = await Promise.allSettled(resultB ? [resultA, resultB] : [resultA]);
      const rejected = settled.find((entry) => entry.status === "rejected");
      if (rejected) throw rejected.reason;
      if (contentionError) throw contentionError;
      const [responseA, responseB] = settled.map((entry) => entry.value);
      assert.notEqual(firstPid, secondPid);
      if (sameKey) {
        assert.deepEqual([responseA.status, responseB.status].sort(), [200, 202]);
        assert.equal((await readStage(stageId)).retryCycle, 2);
        assert.equal((await readRequests(stageId)).length, 1);
      } else {
        assert.deepEqual([responseA.status, responseB.status].sort(), [202, 409]);
        assert.equal((await readStage(stageId)).retryCycle, 2);
        assert.equal((await readRequests(stageId)).length, 1);
        assert.ok([responseA, responseB].some((response) => response.body.code === "STAGE_NOT_FAILED"));
      }
      const attempts = await ownerPrisma.datasetProcessingStageAttempt.findMany({ where: { stageId } });
      assert.equal(attempts.length, 4);
      assert.deepEqual(attempts.map(({ retryCycle }) => retryCycle), [1, 1, 1, 1]);
    });
  });
}

test("requester reference SET NULL preserves snapshot without deleting stage owner", { skip: !optedIn }, async () => {
  try {
    const fixture = await createFixture();
    const requesterId = await createUser("deletable-requester");
    const retryRequestId = randomUUID();
    fixtureIds.retryRequests.push(retryRequestId);
    await ownerPrisma.$transaction(async (tx) => {
      await tx.datasetProcessingStage.update({
        where: { id: fixture.stageId },
        data: { status: "PENDING", retryCycle: 2, attemptCount: 0, nextAttemptAt: new Date(), errorCategory: null },
      });
      await tx.datasetProcessingStageRetryRequest.create({ data: {
        id: retryRequestId,
        stageId: fixture.stageId,
        retryCycle: 2,
        idempotencyKey: randomUUID(),
        requestedByUserId: requesterId,
        requestedByUserRef: requesterId,
      } });
    });

    await ownerPrisma.user.delete({ where: { id: requesterId } });
    const stored = await ownerPrisma.datasetProcessingStageRetryRequest.findUniqueOrThrow({ where: { id: retryRequestId } });
    assert.equal(stored.requestedByUserId, requesterId);
    assert.equal(stored.requestedByUserRef, null);
    assert.ok(await ownerPrisma.user.findUnique({ where: { id: fixture.ownerId } }));
    const stage = await readStage(fixture.stageId);
    assert.equal(stage.ownerUserId, fixture.ownerId);
    assert.equal(stage.retryCycle, 2);
  } finally { await cleanupFixtures(); }
});
