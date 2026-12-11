import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRequire } from "node:module";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(new URL("../../app/api/dataset-processing-stages/[stageId]/retry/route.ts", import.meta.url));

function loadPost({ userId = "user-1", prisma } = {}) {
  const source = readFileSync(routePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const sandbox = {
    exports,
    require(specifier) {
      if (specifier === "next/server") return { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } };
      if (specifier === "next-auth") return { getServerSession: async () => userId ? { user: { id: userId } } : null };
      if (specifier.includes("auth/[...nextauth]")) return { authOptions: {} };
      if (specifier === "@/lib/prisma") return { prisma };
      throw new Error(`Unexpected import: ${specifier}`);
    },
  };
  vm.runInNewContext(compiled, sandbox, { filename: routePath });
  return exports.POST;
}

function fakePrisma({ stage, requests = [], failCreate = false, failUpdate = false } = {}) {
  const state = {
    stage: structuredClone(stage ?? { id: "stage-1", ownerUserId: "user-1", status: "FAILED", retryCycle: 1,
      attemptCount: 4, nextAttemptAt: null, workerToken: null, leaseExpiresAt: null, heartbeatAt: null,
      completedAt: new Date("2026-01-01T00:00:00Z"), errorCategory: "processing_error", startedAt: new Date("2025-01-01T00:00:00Z") }),
    requests: structuredClone(requests),
    attempts: [{ stageId: "stage-1", retryCycle: 1, attemptNumber: 1, attemptKind: "INITIAL" }],
  };
  let queue = Promise.resolve();
  const prisma = {
    state,
    $transaction(callback) {
      const run = queue.then(async () => {
        const before = structuredClone(state);
        const tx = {
          async $queryRaw(strings) {
            assert.match(strings.join("?"), /FOR UPDATE/);
            return state.stage ? [{ ...state.stage }] : [];
          },
          async $executeRaw(strings, ...values) {
            assert.match(strings.join("?"), /UPDATE "DatasetProcessingStage"/);
            if (failUpdate) throw new Error("injected update failure");
            const [retryCycle] = values;
            Object.assign(state.stage, {
              status: "PENDING", retryCycle, attemptCount: 0, nextAttemptAt: new Date(),
              workerToken: null, leaseExpiresAt: null, heartbeatAt: null, completedAt: null,
              errorCategory: null,
            });
            return 1;
          },
          datasetProcessingStageRetryRequest: {
            async findUnique({ where }) {
              const { stageId, idempotencyKey } = where.stageId_idempotencyKey;
              return state.requests.find((item) => item.stageId === stageId && item.idempotencyKey === idempotencyKey) ?? null;
            },
            async create({ data }) {
              if (failCreate) throw new Error("injected create failure");
              state.requests.push({ id: `retry-${state.requests.length + 1}`, requestedAt: new Date(), ...data });
              return state.requests.at(-1);
            },
          },
        };
        try { return await callback(tx); }
        catch (error) { Object.assign(state, before); throw error; }
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
  return prisma;
}

function makeRequest(key) {
  return { headers: new Headers(key === undefined ? {} : { "Idempotency-Key": key }) };
}

const stageContext = { params: Promise.resolve({ stageId: "stage-1" }) };
const keyA = "8c0ea9c2-51d5-4c89-85d3-2bfe0d12b325";
const keyB = "d253fd1f-0213-463e-8eea-6b95e2f5b04c";

test("FAILED stage creates one new cycle and preserves historical attempts", async () => {
  const prisma = fakePrisma();
  const post = loadPost({ prisma });
  const response = await post(makeRequest(keyA), stageContext);
  assert.equal(response.status, 202);
  assert.equal(JSON.stringify(response.body), JSON.stringify({ status: "accepted", stageId: "stage-1", retryCycle: 2, idempotentReplay: false }));
  assert.equal(prisma.state.stage.status, "PENDING");
  assert.equal(prisma.state.stage.attemptCount, 0);
  assert.equal(prisma.state.stage.retryCycle, 2);
  assert.equal(prisma.state.stage.startedAt.toISOString(), "2025-01-01T00:00:00.000Z");
  assert.deepEqual(prisma.state.attempts, [{ stageId: "stage-1", retryCycle: 1, attemptNumber: 1, attemptKind: "INITIAL" }]);
  assert.equal(prisma.state.requests.length, 1);
});

test("same requester and idempotency key replay the prior cycle before status validation", async () => {
  const prisma = fakePrisma();
  const post = loadPost({ prisma });
  const first = await post(makeRequest(keyA), stageContext);
  const replay = await post(makeRequest(keyA), stageContext);
  assert.equal(first.status, 202);
  assert.equal(replay.status, 200);
  assert.equal(JSON.stringify(replay.body), JSON.stringify({ status: "accepted", stageId: "stage-1", retryCycle: 2, idempotentReplay: true }));
  assert.equal(prisma.state.stage.retryCycle, 2);
  assert.equal(prisma.state.requests.length, 1);
});

test("same key recorded for another requester returns a safe conflict", async () => {
  const prisma = fakePrisma({ requests: [{ id: "prior", stageId: "stage-1", retryCycle: 2,
    idempotencyKey: keyA, requestedByUserId: "user-2" }] });
  const response = await loadPost({ prisma })(makeRequest(keyA), stageContext);
  assert.equal(response.status, 409);
  assert.equal(response.body.code, "IDEMPOTENCY_KEY_CONFLICT");
  assert.equal(prisma.state.stage.status, "FAILED");
});

test("different key cannot create another cycle while stage is no longer FAILED", async () => {
  const prisma = fakePrisma({ stage: { id: "stage-1", ownerUserId: "user-1", status: "PENDING", retryCycle: 2 } });
  const response = await loadPost({ prisma })(makeRequest(keyB), stageContext);
  assert.equal(response.status, 409);
  assert.equal(response.body.code, "STAGE_NOT_FAILED");
  assert.equal(prisma.state.requests.length, 0);
  assert.equal(prisma.state.stage.retryCycle, 2);
});

test("concurrent same-key requests create exactly one cycle", async () => {
  const prisma = fakePrisma();
  const post = loadPost({ prisma });
  const results = await Promise.all([post(makeRequest(keyA), stageContext), post(makeRequest(keyA), stageContext)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 202]);
  assert.equal(prisma.state.stage.retryCycle, 2);
  assert.equal(prisma.state.requests.length, 1);
});

test("concurrent different-key requests create at most one cycle", async () => {
  const prisma = fakePrisma();
  const post = loadPost({ prisma });
  const results = await Promise.all([post(makeRequest(keyA), stageContext), post(makeRequest(keyB), stageContext)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [202, 409]);
  assert.equal(prisma.state.stage.retryCycle, 2);
  assert.equal(prisma.state.requests.length, 1);
});

test("authentication, ownership, and idempotency key validation are enforced", async () => {
  const unauthenticated = await loadPost({ prisma: fakePrisma(), userId: null })(makeRequest(keyA), stageContext);
  assert.equal(unauthenticated.status, 401);
  const missingKey = await loadPost({ prisma: fakePrisma() })(makeRequest(), stageContext);
  assert.equal(missingKey.status, 400);
  const invalidKey = await loadPost({ prisma: fakePrisma() })(makeRequest("not-a-uuid"), stageContext);
  assert.equal(invalidKey.body.code, "INVALID_IDEMPOTENCY_KEY");
  const otherOwner = fakePrisma({ stage: { id: "stage-1", ownerUserId: "someone-else", status: "FAILED", retryCycle: 1 } });
  const hidden = await loadPost({ prisma: otherOwner })(makeRequest(keyA), stageContext);
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.code, "STAGE_NOT_FOUND");
});

test("request creation and stage transition roll back together on either write failure", async () => {
  for (const options of [{ failCreate: true }, { failUpdate: true }]) {
    const prisma = fakePrisma(options);
    const response = await loadPost({ prisma })(makeRequest(keyA), stageContext);
    assert.equal(response.status, 500);
    assert.equal(prisma.state.stage.status, "FAILED");
    assert.equal(prisma.state.stage.retryCycle, 1);
    assert.equal(prisma.state.requests.length, 0);
  }
});
