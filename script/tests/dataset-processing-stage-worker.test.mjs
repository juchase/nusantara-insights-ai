import assert from "node:assert/strict";
import test from "node:test";

import {
  claimDatasetProcessingStage,
  completeDatasetProcessingStage,
  failDatasetProcessingStage,
  heartbeatDatasetProcessingStage,
  recoverExpiredDatasetProcessingStages,
  STAGE_RETRY_DELAYS_MS,
} from "../../lib/dataset-processing-stage-worker.mjs";

function fakePrisma({
  stage = { id: "s1", retryCycle: 1, attemptCount: 0, maxAttempts: 4, status: "PENDING",
    nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"), workerToken: null, leaseExpiresAt: null },
  stages,
  attempts = [],
  retryRequests = [],
  token = "token-1",
  now = new Date("2026-12-05T00:00:00.000Z"),
} = {}) {
  const calls = [];
  const state = {
    stages: structuredClone(stages ?? (stage ? [stage] : [])),
    attempts: structuredClone(attempts),
    retryRequests: structuredClone(retryRequests),
    related: { marker: "preserve-me" },
  };
  state.stages = state.stages.map((candidate) => ({ stageType: "SENTIMENT", ...candidate }));
  let failures = { create: false, attemptUpdate: false, stageUpdate: false, claimUpdate: false };
  const stageForId = (id) => state.stages.find((candidate) => candidate.id === id);
  const validOwnedStage = (id, retryCycle, workerToken) => {
    const candidate = stageForId(id);
    return candidate && candidate.status === "PROCESSING" && candidate.workerToken === workerToken
      && candidate.retryCycle === retryCycle && candidate.leaseExpiresAt instanceof Date && candidate.leaseExpiresAt > now
      ? candidate : null;
  };
  const applyUpdate = (rows, where, data) => {
    const matches = rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value));
    for (const row of matches) Object.assign(row, structuredClone(data));
    return matches.length;
  };
  const tx = {
    async $queryRaw(strings, ...values) {
      const sql = strings.join("?"); calls.push({ op: "query", sql, values });
      if (sql.includes('"maxAttempts" < 1')) {
        const requestedId = values.at(-1);
        return state.stages.filter((candidate) => candidate.stageType === "KEYWORD_SUMMARY"
          && candidate.status === "PENDING" && (candidate.maxAttempts < 1 || candidate.maxAttempts > 4)
          && (requestedId == null || candidate.id === requestedId)).map(({ id }) => ({ id }));
      }
      if (sql.includes('"skippedManualCycles"')) {
        const scopedIds = values[2] === false ? values[3] : null;
        const skippedManualCycles = state.stages.filter((candidate) => candidate.status === "PROCESSING"
          && candidate.leaseExpiresAt instanceof Date && candidate.leaseExpiresAt <= now && candidate.retryCycle > 1
          && (!scopedIds || scopedIds.includes(candidate.id))).length;
        return [{ skippedManualCycles }];
      }
      if (sql.includes("PENDING")) {
        const candidate = state.stages.find((item) => item.status === "PENDING"
          && item.attemptCount < item.maxAttempts && item.nextAttemptAt instanceof Date && item.nextAttemptAt <= now);
        return candidate ? [structuredClone(candidate)] : [];
      }
      if (sql.includes('"dbNow"')) {
        const delayMs = values.find((value) => typeof value === "number") ?? null;
        return [{ dbNow: new Date(now), nextAttemptAt: delayMs === null ? null : new Date(now.getTime() + delayMs) }];
      }
      if (sql.includes("SKIP LOCKED")) {
        const scopedIds = values[2] === false ? values[3] : null;
        return state.stages.filter((item) => item.status === "PROCESSING"
          && item.leaseExpiresAt instanceof Date && item.leaseExpiresAt <= now
          && (!scopedIds || scopedIds.includes(item.id))).map((item) => structuredClone(item));
      }
      if (sql.includes('"retryCycle" > 1')) {
        return state.stages.filter((item) => item.status === "PROCESSING" && item.retryCycle > 1
          && item.leaseExpiresAt instanceof Date && item.leaseExpiresAt <= now).map((item) => structuredClone(item));
      }
      if (sql.includes('FROM "DatasetProcessingStageAttempt"') && sql.includes("FOR UPDATE")) {
        const [stageId, retryCycle, attemptNumber, workerToken] = values;
        return state.attempts.filter((attempt) => attempt.stageId === stageId
          && attempt.retryCycle === retryCycle && attempt.attemptNumber === attemptNumber
          && attempt.workerToken === workerToken && attempt.status === "RUNNING")
          .map(({ id }) => ({ id: id ?? `${stageId}:${retryCycle}:${attemptNumber}` }));
      }
      if (sql.includes("FOR UPDATE")) {
        const candidate = validOwnedStage(values[0], values[1], values[2]);
        return candidate ? [{ ...structuredClone(candidate), workerToken: candidate.workerToken }] : [];
      }
      return [];
    },
    async $executeRaw(strings, ...values) {
      const sql = strings.join("?"); calls.push({ op: "execute", sql, values });
      if (sql.includes("UPDATE \"DatasetProcessingStage\"") && sql.includes('"attemptCount" = ?')
          && sql.includes('SET "status" = ')) {
        if (failures.claimUpdate) return 0;
        const [attemptCount, workerToken, leaseMs, id, retryCycle, previousAttemptCount] = values;
        const candidate = stageForId(id);
        if (!candidate || candidate.status !== "PENDING" || candidate.retryCycle !== retryCycle
          || candidate.attemptCount !== previousAttemptCount || candidate.nextAttemptAt > now) return 0;
        Object.assign(candidate, { status: "PROCESSING", attemptCount, workerToken,
          leaseExpiresAt: new Date(now.getTime() + leaseMs), heartbeatAt: new Date(now), startedAt: candidate.startedAt ?? new Date(now),
          completedAt: null, nextAttemptAt: null, errorCategory: null, updatedAt: new Date(now) });
        return 1;
      }
      if (sql.includes('"heartbeatAt"')) {
        const [leaseMs, id, retryCycle, attemptNumber, workerToken] = values;
        const candidate = validOwnedStage(id, retryCycle, workerToken);
        if (!candidate || candidate.attemptCount !== attemptNumber) return 0;
        Object.assign(candidate, { heartbeatAt: new Date(now), leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: new Date(now) });
        return 1;
      }
      return 0;
    },
    datasetProcessingStageAttempt: {
      async create(args) {
        calls.push({ op: "attempt.create", args });
        if (failures.create) throw Error("fake create failure");
        state.attempts.push(structuredClone(args.data));
        return args.data;
      },
      async updateMany(args) {
        calls.push({ op: "attempt.update", args });
        if (failures.attemptUpdate) throw Error("fake attempt update failure");
        return { count: applyUpdate(state.attempts, args.where, args.data) };
      },
    },
    datasetProcessingStageRetryRequest: {
      async findUnique({ where }) {
        calls.push({ op: "retryRequest.findUnique", where });
        const { stageId, retryCycle } = where.stageId_retryCycle;
        return structuredClone(state.retryRequests.find((item) => item.stageId === stageId
          && item.retryCycle === retryCycle) ?? null);
      },
    },
    datasetProcessingStage: { async updateMany(args) {
      calls.push({ op: "stage.update", args });
      if (failures.stageUpdate) throw Error("fake stage update failure");
      return { count: applyUpdate(state.stages, args.where, args.data) };
    } },
  };
  return {
    calls, state,
    setFailure(name, value) { failures[name] = value; },
    async $transaction(callback) {
      const snapshot = structuredClone(state);
      try { return await callback(tx); }
      catch (error) {
        for (const key of Object.keys(state)) delete state[key];
        Object.assign(state, snapshot);
        throw error;
      }
    },
    async $executeRaw(strings, ...values) { return tx.$executeRaw(strings, ...values); },
    async $queryRaw(strings) { return tx.$queryRaw(strings); },
  };
}

function processingFixture({ token = "token-1", attemptCount = 1, retryCycle = 1, now,
  maxAttempts = 4,
  stageType = "SENTIMENT",
  leaseExpiresAt = new Date("2026-12-05T00:01:00.000Z"), status = "PROCESSING" } = {}) {
  return fakePrisma({
    token,
    now,
    stage: { id: "s1", stageType, retryCycle, attemptCount, maxAttempts, status, workerToken: token,
      leaseExpiresAt, nextAttemptAt: null },
    attempts: [{ stageId: "s1", retryCycle, attemptNumber: attemptCount, workerToken: token, status: "RUNNING", terminal: false }],
  });
}

test("claim creates INITIAL then AUTOMATIC_RETRY attempts in cycle one", async () => {
  const first = fakePrisma();
  const claim1 = await claimDatasetProcessingStage(first);
  assert.equal(first.calls.find((x) => x.op === "attempt.create").args.data.attemptKind, "INITIAL");
  assert.equal(claim1.retryCycle, 1);
  const retry = fakePrisma({ stage: { id: "s1", retryCycle: 1, attemptCount: 1, maxAttempts: 4,
    status: "PENDING", nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"), workerToken: null, leaseExpiresAt: null } });
  await claimDatasetProcessingStage(retry);
  assert.equal(retry.calls.find((x) => x.op === "attempt.create").args.data.attemptKind, "AUTOMATIC_RETRY");
});

test("manual retry cycles use their durable requester snapshot for the first attempt", async () => {
  for (const retryCycle of [2, 3]) {
    const stageId = `s${retryCycle}`;
    const p = fakePrisma({
      stage: { id: stageId, status: "PENDING", retryCycle, attemptCount: 0, maxAttempts: 4,
        nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"), workerToken: null, leaseExpiresAt: null },
      retryRequests: [{ stageId, retryCycle, requestedByUserId: "requester-snapshot", requestedByUserRef: null }],
    });
    const claim = await claimDatasetProcessingStage(p);
    const attempt = p.calls.find((x) => x.op === "attempt.create").args.data;
    const claimSql = p.calls.find((call) => call.op === "query" && call.sql.includes("FOR UPDATE SKIP LOCKED"));
    assert.equal(claim.retryCycle, retryCycle);
    assert.doesNotMatch(claimSql.sql, /"retryCycle"\s*=\s*1/);
    assert.equal(attempt.retryCycle, retryCycle);
    assert.equal(attempt.attemptNumber, 1);
    assert.equal(attempt.attemptKind, "MANUAL_RETRY");
    assert.equal(attempt.requestedByUserId, "requester-snapshot");
    assert.equal(attempt.requestedByUserRef, null);
  }
});

test("manual cycle cannot be claimed without its matching RetryRequest", async () => {
  const p = fakePrisma({ stage: { id: "s2", status: "PENDING", retryCycle: 2, attemptCount: 0, maxAttempts: 4,
    nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"), workerToken: null, leaseExpiresAt: null } });
  await assert.rejects(claimDatasetProcessingStage(p), /MANUAL_RETRY_REQUEST_MISSING/);
  assert.equal(p.state.attempts.length, 0);
});

test("manual cycle automatic retry remains in its cycle and uses AUTOMATIC_RETRY", async () => {
  const p = fakePrisma({
    stage: { id: "s2", status: "PENDING", retryCycle: 2, attemptCount: 1, maxAttempts: 4,
      nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"), workerToken: null, leaseExpiresAt: null },
    attempts: [{ stageId: "s2", retryCycle: 2, attemptNumber: 1, attemptKind: "MANUAL_RETRY", status: "TRANSIENT_FAILED" }],
  });
  const claim = await claimDatasetProcessingStage(p);
  const attempt = p.calls.find((x) => x.op === "attempt.create").args.data;
  assert.equal(claim.retryCycle, 2);
  assert.equal(attempt.retryCycle, 2);
  assert.equal(attempt.attemptNumber, 2);
  assert.equal(attempt.attemptKind, "AUTOMATIC_RETRY");
  assert.equal(attempt.requestedByUserId, undefined);
});

test("claim can be fenced to a stage type and exact stage id", async () => {
  const p = fakePrisma();
  await claimDatasetProcessingStage(p, { stageType: "KEYWORD_SUMMARY", stageId: "s1" });
  const pendingQuery = p.calls.find((call) => call.op === "query" && call.sql.includes("PENDING")
    && call.sql.includes("FOR UPDATE SKIP LOCKED"));
  assert.match(pendingQuery.sql, /"stageType" = \?/);
  assert.match(pendingQuery.sql, /"id" = \?/);
  assert.deepEqual(pendingQuery.values.slice(0, 3), ["KEYWORD_SUMMARY", "KEYWORD_SUMMARY", "s1"]);
});

test("heartbeat and completion use token-fenced mutations", async () => {
  const p = processingFixture();
  const heartbeat = await heartbeatDatasetProcessingStage(p, { stageId: "s1", retryCycle: 1, workerToken: "token-1" });
  assert.equal(heartbeat, true, JSON.stringify(p.calls));
  assert.match(p.calls.at(-1).sql, /"retryCycle" = \?/);
  assert.match(p.calls.at(-1).sql, /"workerToken" = \?/);
  await completeDatasetProcessingStage(p, { stageId: "s1", retryCycle: 1, workerToken: "token-1" });
  assert.equal(p.calls.some((x) => x.op === "attempt.update"), true);
  assert.equal(p.calls.some((x) => x.op === "stage.update"), true);
});

test("cycle fencing rejects an old-cycle worker for heartbeat, complete, and fail", async () => {
  const p = processingFixture({ retryCycle: 2, attemptCount: 1, token: "cycle-2-token" });
  assert.equal(await heartbeatDatasetProcessingStage(p, {
    stageId: "s1", retryCycle: 1, workerToken: "cycle-2-token",
  }), false);
  await assert.rejects(completeDatasetProcessingStage(p, {
    stageId: "s1", retryCycle: 1, workerToken: "cycle-2-token",
  }), /STAGE_CLAIM_LOST/);
  await assert.rejects(failDatasetProcessingStage(p, {
    stageId: "s1", retryCycle: 1, workerToken: "cycle-2-token",
  }), /STAGE_CLAIM_LOST/);
  assert.equal(p.state.stages[0].retryCycle, 2);
  assert.equal(p.state.stages[0].leaseExpiresAt.toISOString(), "2026-12-05T00:01:00.000Z");
  assert.equal(p.state.attempts[0].status, "RUNNING");
});

test("cycle fencing rejects an old token even when the retry cycle matches", async () => {
  const p = processingFixture({ retryCycle: 2, attemptCount: 1, token: "new-token" });
  assert.equal(await heartbeatDatasetProcessingStage(p, {
    stageId: "s1", retryCycle: 2, workerToken: "old-token",
  }), false);
  await assert.rejects(completeDatasetProcessingStage(p, {
    stageId: "s1", retryCycle: 2, workerToken: "old-token",
  }), /STAGE_CLAIM_LOST/);
});

test("complete finalizes the active attempt in a manual retry cycle", async () => {
  const p = processingFixture({ retryCycle: 2, attemptCount: 1, token: "cycle-2-token" });
  assert.equal(await completeDatasetProcessingStage(p, {
    stageId: "s1", retryCycle: 2, workerToken: "cycle-2-token",
  }), true);
  assert.equal(p.state.stages[0].retryCycle, 2);
  assert.equal(p.state.stages[0].status, "COMPLETED");
  assert.equal(p.state.attempts[0].retryCycle, 2);
  assert.equal(p.state.attempts[0].status, "SUCCEEDED");
});

test("manual cycle retries retain cycle identity and the existing delay policy", async () => {
  const p = processingFixture({ retryCycle: 3, attemptCount: 2, token: "cycle-3-token" });
  const result = await failDatasetProcessingStage(p, {
    stageId: "s1", retryCycle: 3, workerToken: "cycle-3-token", errorCategory: "dependency_unavailable",
  });
  assert.equal(result.terminal, false);
  assert.equal(result.nextAttemptAt.getTime(), Date.parse("2026-12-05T00:00:00.000Z") + 300_000);
  assert.equal(p.state.stages[0].retryCycle, 3);
  assert.equal(p.state.stages[0].attemptCount, 2);
  assert.equal(p.state.attempts[0].retryCycle, 3);
});

test("expired lease on the fourth manual-cycle attempt is terminal without creating another attempt", async () => {
  const p = processingFixture({ retryCycle: 2, attemptCount: 4, token: "cycle-2-fourth-token",
    leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") });
  const result = await recoverExpiredDatasetProcessingStages(p);
  const recoverySql = p.calls.find((call) => call.op === "query" && call.sql.includes("FOR UPDATE SKIP LOCKED"));
  assert.doesNotMatch(recoverySql.sql, /"retryCycle"\s*=\s*1/);
  assert.equal(result.recovered[0].terminal, true);
  assert.equal(p.state.stages[0].status, "FAILED");
  assert.equal(p.state.stages[0].retryCycle, 2);
  assert.equal(p.state.stages[0].attemptCount, 4);
  assert.equal(p.state.attempts.length, 1);
  assert.equal(p.state.attempts[0].status, "TRANSIENT_FAILED");
  assert.equal(p.calls.some((call) => call.op === "attempt.create"), false);
});

test("retry delays are 1, 5, and 15 minutes; fourth attempt terminates", async () => {
  assert.deepEqual(STAGE_RETRY_DELAYS_MS, [60_000, 300_000, 900_000]);
  for (const [attemptCount, terminal] of [[1, false], [2, false], [3, false], [4, true]]) {
    const p = processingFixture({ attemptCount });
    const result = await failDatasetProcessingStage(p, { stageId: "s1", retryCycle: 1, workerToken: "token-1", errorCategory: "unexpected" });
    assert.equal(result.terminal, terminal);
  }
});

test("custom maxAttempts controls terminal failure", async () => {
  const p = processingFixture({ attemptCount: 2, maxAttempts: 2 });
  const result = await failDatasetProcessingStage(p, {
    stageId: "s1",
    retryCycle: 1,
    workerToken: "token-1",
    errorCategory: "unexpected",
  });
  assert.equal(result.terminal, true);

  const recovery = processingFixture({
    attemptCount: 2,
    maxAttempts: 2,
    token: "old",
    leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z"),
  });
  const recovered = await recoverExpiredDatasetProcessingStages(recovery);
  assert.equal(recovered.recovered[0].terminal, true);
});

test("KEYWORD_SUMMARY retry counts 1, 2, and 4 use bounded delays and terminal attempts", async () => {
  const cases = [
    { maxAttempts: 1, attemptCount: 1, terminal: true, delay: null },
    { maxAttempts: 2, attemptCount: 1, terminal: false, delay: 60_000 },
    { maxAttempts: 2, attemptCount: 2, terminal: true, delay: null },
    { maxAttempts: 4, attemptCount: 1, terminal: false, delay: 60_000 },
    { maxAttempts: 4, attemptCount: 2, terminal: false, delay: 300_000 },
    { maxAttempts: 4, attemptCount: 3, terminal: false, delay: 900_000 },
    { maxAttempts: 4, attemptCount: 4, terminal: true, delay: null },
  ];
  for (const item of cases) {
    const p = processingFixture({ ...item, stageType: "KEYWORD_SUMMARY" });
    const result = await failDatasetProcessingStage(p, { stageId: "s1", retryCycle: 1, workerToken: "token-1" });
    assert.equal(result.terminal, item.terminal);
    assert.equal(result.nextAttemptAt?.getTime() ?? null,
      item.delay === null ? null : p.calls.find((call) => call.op === "query" && call.sql.includes('"dbNow"'))?.values
        .find((value) => typeof value === "number") + Date.parse("2026-12-05T00:00:00.000Z"));
  }
});

test("invalid retry configuration is rejected only for KEYWORD_SUMMARY", async () => {
  for (const maxAttempts of [0, -1, 1.5, 5]) {
    const pending = fakePrisma({ stage: { id: "s1", stageType: "KEYWORD_SUMMARY", retryCycle: 1,
      attemptCount: 0, maxAttempts, status: "PENDING", nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"),
      workerToken: null, leaseExpiresAt: null } });
    await assert.rejects(claimDatasetProcessingStage(pending, { stageType: "KEYWORD_SUMMARY" }),
      /KEYWORD_STAGE_RETRY_CONFIG_INVALID/);
    assert.equal(pending.calls.some((call) => call.op === "attempt.create"), false);

    const processing = processingFixture({ stageType: "KEYWORD_SUMMARY", maxAttempts, attemptCount: 1 });
    await assert.rejects(failDatasetProcessingStage(processing, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }),
      /KEYWORD_STAGE_RETRY_CONFIG_INVALID/);

    const recovery = processingFixture({ stageType: "KEYWORD_SUMMARY", maxAttempts, attemptCount: 1,
      token: "old", leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") });
    await assert.rejects(recoverExpiredDatasetProcessingStages(recovery, { stageType: "KEYWORD_SUMMARY" }),
      /KEYWORD_STAGE_RETRY_CONFIG_INVALID/);
  }

  const otherType = fakePrisma({ stage: { id: "s1", stageType: "SENTIMENT", retryCycle: 1,
    attemptCount: 0, maxAttempts: 5, status: "PENDING", nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"),
    workerToken: null, leaseExpiresAt: null } });
  assert.ok(await claimDatasetProcessingStage(otherType));
});

test("expired KEYWORD_SUMMARY recovery applies the same retry schedule", async () => {
  for (const item of [
    { attemptCount: 1, terminal: false, delay: 60_000 },
    { attemptCount: 2, terminal: false, delay: 300_000 },
    { attemptCount: 3, terminal: false, delay: 900_000 },
    { attemptCount: 4, terminal: true, delay: null },
  ]) {
    const p = processingFixture({ ...item, stageType: "KEYWORD_SUMMARY", token: "old",
      leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") });
    const result = await recoverExpiredDatasetProcessingStages(p, { stageType: "KEYWORD_SUMMARY" });
    assert.equal(result.recovered[0].terminal, item.terminal);
    assert.equal(result.recovered[0].nextAttemptAt?.getTime() ?? null,
      item.delay === null ? null : Date.parse("2026-12-05T00:00:00.000Z") + item.delay);
  }
});

test("permanent failure and expired-lease recovery are terminal/fenced correctly", async () => {
  const p = processingFixture({ attemptCount: 1, stageType: "KEYWORD_SUMMARY" });
  assert.equal((await failDatasetProcessingStage(p, { stageId: "s1", retryCycle: 1, workerToken: "token-1", permanent: true })).terminal, true);
  const recovery = processingFixture({ attemptCount: 4, stageType: "KEYWORD_SUMMARY", token: "old",
    leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") });
  const result = await recoverExpiredDatasetProcessingStages(recovery);
  assert.equal(result.recovered[0].terminal, true);
  assert.equal(result.recoveredCount, 1);
  assert.equal(result.skippedManualCycles, 0);
  assert.equal(recovery.calls.some((x) => x.op === "attempt.update"), true);
});

test("expired-stage recovery can be limited to one stage type", async () => {
  const recovery = processingFixture({ attemptCount: 1, leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") });
  await recoverExpiredDatasetProcessingStages(recovery, { stageType: "KEYWORD_SUMMARY" });
  const recoveryQuery = recovery.calls.find((call) => call.op === "query" && call.sql.includes("SKIP LOCKED"));
  assert.match(recoveryQuery.sql, /"stageType" = \?/);
  assert.equal(recoveryQuery.values[0], "KEYWORD_SUMMARY");
  assert.equal(recoveryQuery.values[1], "KEYWORD_SUMMARY");
});

test("expired-stage recovery can be limited to exact stage IDs", async () => {
  const recovery = fakePrisma({
    stages: [
      { id: "owned-stage", retryCycle: 1, attemptCount: 1, maxAttempts: 4, status: "PROCESSING",
        workerToken: "owned-token", leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") },
      { id: "unrelated-stage", retryCycle: 1, attemptCount: 1, maxAttempts: 4, status: "PROCESSING",
        workerToken: "unrelated-token", leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") },
    ],
    attempts: [
      { stageId: "owned-stage", retryCycle: 1, attemptNumber: 1, workerToken: "owned-token", status: "RUNNING", terminal: false },
      { stageId: "unrelated-stage", retryCycle: 1, attemptNumber: 1, workerToken: "unrelated-token", status: "RUNNING", terminal: false },
    ],
  });
  const result = await recoverExpiredDatasetProcessingStages(recovery, { stageIds: ["owned-stage"] });
  assert.deepEqual(result.recovered.map((item) => item.stageId), ["owned-stage"]);
  const recoveryQuery = recovery.calls.find((call) => call.op === "query" && call.sql.includes("SKIP LOCKED"));
  assert.match(recoveryQuery.sql, /"id" = ANY/);
  assert.deepEqual(recoveryQuery.values.find(Array.isArray), ["owned-stage"]);
});

test("expired lease recovery processes manual cycles and finalizes only the active cycle attempt", async () => {
  const p = fakePrisma({
    stages: [
      { id: "manual-stage", retryCycle: 3, attemptCount: 2, maxAttempts: 4, status: "PROCESSING",
        workerToken: "active-token", leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") },
    ],
    attempts: [
      { stageId: "manual-stage", retryCycle: 1, attemptNumber: 1, workerToken: "old-token", status: "RUNNING", terminal: false },
      { stageId: "manual-stage", retryCycle: 3, attemptNumber: 2, workerToken: "active-token", status: "RUNNING", terminal: false },
    ],
  });
  const result = await recoverExpiredDatasetProcessingStages(p);
  assert.deepEqual(result.recovered.map(({ stageId }) => stageId), ["manual-stage"]);
  assert.equal(result.recovered[0].terminal, false);
  assert.equal(p.state.stages[0].retryCycle, 3);
  assert.equal(p.state.stages[0].status, "PENDING");
  assert.equal(p.state.attempts[0].status, "RUNNING");
  assert.equal(p.state.attempts[1].status, "TRANSIENT_FAILED");
  assert.equal(p.state.attempts[1].errorCategory, "lease_expired");
});

test("expired-stage recovery rejects invalid stage ID scopes", async () => {
  const recovery = processingFixture();
  await assert.rejects(recoverExpiredDatasetProcessingStages(recovery, { stageIds: ["valid", ""] }), /stageIds must be null or an array of non-empty strings/);
  assert.equal(recovery.calls.length, 0);
});

test("claim transaction error propagates when attempt creation fails", async () => {
  const p = fakePrisma(); p.setFailure("create", true);
  await assert.rejects(claimDatasetProcessingStage(p), /fake create failure/);
});

test("heartbeat requires the matching active RUNNING attempt and current worker identity", async () => {
  const missingAttempt = processingFixture();
  missingAttempt.state.attempts = [];
  const missingBefore = structuredClone(missingAttempt.state.stages[0]);
  assert.equal(await heartbeatDatasetProcessingStage(missingAttempt, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), false);
  assert.deepEqual(missingAttempt.state.stages[0], missingBefore);
  assert.equal(missingAttempt.calls.some((call) => call.op === "execute"), false);

  const nonRunningAttempt = processingFixture();
  nonRunningAttempt.state.attempts[0].status = "SUCCEEDED";
  const nonRunningBefore = structuredClone(nonRunningAttempt.state.stages[0]);
  assert.equal(await heartbeatDatasetProcessingStage(nonRunningAttempt, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), false);
  assert.deepEqual(nonRunningAttempt.state.stages[0], nonRunningBefore);
  assert.equal(nonRunningAttempt.calls.some((call) => call.op === "execute"), false);

  const wrongToken = processingFixture();
  assert.equal(await heartbeatDatasetProcessingStage(wrongToken, { stageId: "s1", retryCycle: 1, workerToken: "wrong" }), false);

  const wrongCycle = processingFixture();
  assert.equal(await heartbeatDatasetProcessingStage(wrongCycle, { stageId: "s1", retryCycle: 2, workerToken: "token-1" }), false);

  const oldWorker = processingFixture({ token: "new-token", retryCycle: 2, attemptCount: 1 });
  assert.equal(await heartbeatDatasetProcessingStage(oldWorker, { stageId: "s1", retryCycle: 1, workerToken: "old-token" }), false);

  const expired = processingFixture({ leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") });
  assert.equal(await heartbeatDatasetProcessingStage(expired, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), false);

  const notProcessing = processingFixture({ status: "PENDING" });
  assert.equal(await heartbeatDatasetProcessingStage(notProcessing, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), false);
});

test("complete rejects wrong token and expired lease", async () => {
  const wrongToken = processingFixture();
  await assert.rejects(completeDatasetProcessingStage(wrongToken, { stageId: "s1", retryCycle: 1, workerToken: "wrong" }), /STAGE_CLAIM_LOST/);

  const expired = processingFixture({ leaseExpiresAt: new Date("2026-12-04T23:59:00.000Z") });
  await assert.rejects(completeDatasetProcessingStage(expired, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), /STAGE_CLAIM_LOST/);
});

test("fail rejects wrong token and a stale worker after ownership changes", async () => {
  const wrongToken = processingFixture();
  await assert.rejects(failDatasetProcessingStage(wrongToken, { stageId: "s1", retryCycle: 1, workerToken: "wrong" }), /STAGE_CLAIM_LOST/);

  const ownershipChanged = processingFixture({ token: "new-owner" });
  const before = structuredClone(ownershipChanged.state);
  await assert.rejects(completeDatasetProcessingStage(ownershipChanged, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), /STAGE_CLAIM_LOST/);
  assert.deepEqual(ownershipChanged.state, before);
});

test("claim rolls back Attempt creation when conditional Stage update returns zero", async () => {
  const p = fakePrisma();
  const before = structuredClone(p.state);
  p.setFailure("claimUpdate", true);
  await assert.rejects(claimDatasetProcessingStage(p), /STAGE_CLAIM_LOST/);
  assert.deepEqual(p.state, before);
});

test("complete and fail roll back the full fake state when Attempt update fails", async () => {
  for (const operation of [completeDatasetProcessingStage, failDatasetProcessingStage]) {
    const p = processingFixture();
    const before = structuredClone(p.state);
    p.setFailure("attemptUpdate", true);
    await assert.rejects(operation(p, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), /fake attempt update failure/);
    assert.deepEqual(p.state, before);
  }
});

test("complete and fail roll back Attempt changes when conditional Stage update returns zero", async () => {
  for (const operation of [completeDatasetProcessingStage, failDatasetProcessingStage]) {
    const p = processingFixture();
    const before = structuredClone(p.state);
    p.setFailure("stageUpdate", true);
    await assert.rejects(operation(p, { stageId: "s1", retryCycle: 1, workerToken: "token-1" }), /fake stage update failure/);
    assert.deepEqual(p.state, before);
  }
});
