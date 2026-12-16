import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyKeywordSummaryFailure,
  createReviewAndEnqueueKeywordSummaryStage,
  enqueueKeywordSummaryStages,
  getKeywordSummaryStagePayload,
  keywordSummaryInputFingerprint,
  keywordSummaryTaskKey,
  processNextKeywordSummaryStage,
} from "../../lib/keyword-summary-stage.mjs";
import { lockKeywordSummaryProducts } from "../../lib/keyword-summary-lock.mjs";

const validRun = {
  id: "run-1", ownerUserId: "owner-1", datasetId: "review-ds",
  datasetType: "REVIEW", status: "COMPLETED",
  dataset: { id: "review-ds", ownerUserId: "owner-1", type: "REVIEW" },
};

function fakeKeywordProcessorPrisma({ heartbeats = [1, 1], payloadMode = "valid", throwAttemptUpdate = false } = {}) {
  const now = new Date("2026-12-05T00:00:00.000Z");
  const state = {
    stage: { id: "s1", stageType: "KEYWORD_SUMMARY", status: "PENDING", retryCycle: 1,
      attemptCount: 0, maxAttempts: 4, nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"),
      workerToken: null, leaseExpiresAt: null },
    attempts: [], calls: [],
  };
  const tx = {
    async $queryRaw(strings, ...values) {
      const sql = strings.join("?");
      state.calls.push({ op: "query", sql, values });
      if (sql.includes('"maxAttempts" < 1')) return [];
      if (sql.includes("'PENDING'::")) {
        return state.stage.status === "PENDING" ? [structuredClone(state.stage)] : [];
      }
      if (sql.includes("FOR UPDATE")) {
        if (sql.includes('FROM "DatasetProcessingStageAttempt"')) {
          const [stageId, retryCycle, attemptNumber, workerToken] = values;
          const attempt = state.attempts.find((item) => item.stageId === stageId
            && item.retryCycle === retryCycle && item.attemptNumber === attemptNumber
            && item.workerToken === workerToken && item.status === "RUNNING");
          return attempt ? [{ id: attempt.id }] : [];
        }
        return state.stage.status === "PROCESSING" && state.stage.retryCycle === values[1]
          && state.stage.workerToken === values[2]
          ? [structuredClone(state.stage)] : [];
      }
      if (sql.includes('"dbNow"')) {
        const delay = values.find((value) => typeof value === "number") ?? null;
        return [{ dbNow: now, nextAttemptAt: delay === null ? null : new Date(now.getTime() + delay) }];
      }
      return [];
    },
    async $executeRaw(strings, ...values) {
      const sql = strings.join("?");
      const isHeartbeat = sql.includes('SET "heartbeatAt"');
      state.calls.push({ op: isHeartbeat ? "heartbeat" : "execute", sql, values });
      if (sql.includes('"attemptCount" = ?') && sql.includes('SET "status"')) {
        Object.assign(state.stage, { status: "PROCESSING", attemptCount: values[0], workerToken: values[1],
          leaseExpiresAt: new Date(now.getTime() + values[2]), nextAttemptAt: null });
        return 1;
      }
      if (isHeartbeat) {
        const result = heartbeats.length ? heartbeats.shift() : 1;
        if (result === 1) {
          const [leaseMs, stageId, retryCycle, attemptNumber, workerToken] = values;
          if (state.stage.id !== stageId || state.stage.retryCycle !== retryCycle
              || state.stage.attemptCount !== attemptNumber || state.stage.workerToken !== workerToken
              || state.stage.status !== "PROCESSING") return 0;
          Object.assign(state.stage, { leaseExpiresAt: new Date(now.getTime() + leaseMs) });
        }
        return result;
      }
      return 0;
    },
    datasetProcessingStageAttempt: {
      async create({ data }) { state.calls.push({ op: "attempt.create", data }); state.attempts.push(structuredClone(data)); },
      async updateMany({ where, data }) {
        state.calls.push({ op: "attempt.update", where, data });
        if (throwAttemptUpdate) throw new Error("fake finalization failure");
        const attempt = state.attempts.find((item) => item.stageId === where.stageId
          && item.retryCycle === where.retryCycle
          && item.attemptNumber === where.attemptNumber && item.workerToken === where.workerToken
          && item.status === where.status);
        if (!attempt) return { count: 0 };
        Object.assign(attempt, data);
        return { count: 1 };
      },
    },
    datasetProcessingStage: {
      async updateMany({ where, data }) {
        state.calls.push({ op: "stage.update", where, data });
        if (state.stage.id !== where.id || state.stage.retryCycle !== where.retryCycle
          || state.stage.workerToken !== where.workerToken
          || state.stage.status !== where.status) return { count: 0 };
        Object.assign(state.stage, data);
        return { count: 1 };
      },
    },
  };
  const prisma = {
    state,
    async $transaction(callback) {
      const before = structuredClone({ stage: state.stage, attempts: state.attempts });
      try { return await callback(tx); }
      catch (error) {
        state.stage = before.stage;
        state.attempts = before.attempts;
        throw error;
      }
    },
    async $executeRaw(strings, ...values) {
      state.calls.push({ op: "heartbeat", values });
      return heartbeats.length ? heartbeats.shift() : 1;
    },
    datasetProcessingStage: {
      async findFirst({ where }) {
        state.calls.push({ op: "payload" });
        if (payloadMode === "error") throw new Error("SECRET_DATABASE_URL");
        if (payloadMode === "null") return null;
        return {
          ...state.stage,
          id: where.id,
          status: "PROCESSING",
          retryCycle: where.retryCycle,
          workerToken: where.workerToken,
          ownerUserId: "owner-1", uploadRunId: "run-1", triggerDatasetId: "review-ds",
          subjectDatasetId: "review-ds", subjectProductId: "p1", inputFingerprint: "fp",
          subjectProduct: { id: "p1", userId: "owner-1", datasetId: "review-ds", name: "Kopi A",
            dataset: { id: "review-ds", ownerUserId: "owner-1", type: "REVIEW" } },
          uploadRun: { id: "run-1", datasetId: "review-ds", ownerUserId: "owner-1", datasetType: "REVIEW",
            status: "COMPLETED", dataset: { id: "review-ds", ownerUserId: "owner-1", type: "REVIEW" } },
        };
      },
    },
  };
  return prisma;
}

function fakeReviewMutationPrisma({ completedRun = validRun, failStageCreate = false, productFound = true } = {}) {
  const product = { id: "p1", userId: "owner-1", datasetId: "review-ds", name: "Kopi A" };
  const state = { reviews: [], stages: new Map(), events: [] };
  const tx = {
    async $queryRaw(strings, ...values) {
      state.events.push({ kind: "lock", sql: strings.join("?"), values });
      return [{ locked: true }];
    },
    product: {
      async findFirst(args) {
        state.events.push({ kind: "product_scope" });
        assert.equal(args.where.userId, "owner-1");
        assert.deepEqual(args.where.dataset, { is: { type: "REVIEW", ownerUserId: "owner-1" } });
        return productFound ? product : null;
      },
      async findMany(args) {
        const ids = args.where.id?.in;
        const selected = ids ? [product].filter((item) => ids.includes(item.id)) : [product];
        state.events.push({ kind: args.select ? "product_ids" : "input_read" });
        if (args.select) return selected.map(({ id }) => ({ id }));
        return selected.map((item) => ({
          ...item,
          reviews: state.reviews.filter((review) => ["negative", "neutral"].includes(review.sentiment)),
        }));
      },
    },
    review: {
      async create({ data }) {
        state.events.push({ kind: "review_create" });
        const review = { id: `review-${state.reviews.length + 1}`, ...data };
        state.reviews.push(review);
        return review;
      },
    },
    datasetUploadRun: {
      async findFirst(args) {
        state.events.push({ kind: "run_lookup" });
        if (!completedRun || args.where.ownerUserId !== product.userId) return null;
        if (args.where.id && args.where.id !== completedRun.id) return null;
        if (args.where.datasetId && args.where.datasetId !== product.datasetId) return null;
        if (args.where.datasetType && args.where.datasetType !== "REVIEW") return null;
        if (args.where.status && args.where.status !== "COMPLETED") return null;
        return structuredClone(completedRun);
      },
    },
    datasetProcessingStage: {
      async findUnique({ where }) { return state.stages.get(where.taskKey) ?? null; },
      async create({ data }) {
        state.events.push({ kind: "stage_create" });
        if (failStageCreate) throw new Error("stage enqueue failed");
        const stage = { id: `stage-${state.stages.size + 1}`, ...data };
        state.stages.set(data.taskKey, stage);
        return stage;
      },
    },
  };
  const prisma = {
    async $transaction(callback) {
      const before = { reviews: structuredClone(state.reviews), stages: new Map(state.stages) };
      try { return await callback(tx); }
      catch (error) {
        state.reviews.splice(0, state.reviews.length, ...before.reviews);
        state.stages.clear();
        for (const [key, value] of before.stages) state.stages.set(key, value);
        throw error;
      }
    },
  };
  return { prisma, state };
}

test("keyword fingerprint is stable to review order and includes processor inputs", () => {
  const a = keywordSummaryInputFingerprint({ productName: "Kopi A", reviews: [
    { id: "r2", reviewText: "kurang enak", sentiment: "negative" },
    { id: "r1", reviewText: "lama", sentiment: "neutral" },
  ] });
  const b = keywordSummaryInputFingerprint({ productName: "Kopi A", reviews: [
    { id: "r1", reviewText: "lama", sentiment: "neutral" },
    { id: "r2", reviewText: "kurang enak", sentiment: "negative" },
  ] });
  assert.equal(a, b);
  assert.equal(a, "35cb06e81f5fd10dbe7b00a9ab2d17538e78eee2ae4b4a076c281c0e88fbafdb");
  assert.notEqual(a, keywordSummaryInputFingerprint({ productName: "Kopi B", reviews: [] }));
  assert.equal(keywordSummaryTaskKey("run-1", "p1", a), `mf02:keyword_summary:run-1:p1:${a}`);
});

test("enqueue requires a completed REVIEW upload run and creates deterministic product stages", async () => {
  let productQueryCount = 0;
  const events = [];
  const created = [];
  const tx = {
    async $queryRaw(strings, ...values) { events.push({ kind: "lock", sql: strings.join("?"), values }); return []; },
    datasetUploadRun: { findFirst: async () => validRun },
    product: { findMany: async (args) => {
      productQueryCount += 1;
      events.push({ kind: args.select ? "product_ids" : "input_read" });
      assert.deepEqual(args.where.dataset, { is: { type: "REVIEW", ownerUserId: "owner-1" } });
      return args.select ? [{ id: "p1" }] : [{ id: "p1", name: "Kopi A", reviews: [
        { id: "r1", reviewText: "pengiriman lama", sentiment: "negative" },
      ] }];
    } },
    datasetProcessingStage: {
      findUnique: async () => null,
      create: async ({ data }) => { created.push(data); return data; },
    },
  };
  const stages = await enqueueKeywordSummaryStages(tx, { uploadRunId: "run-1", ownerUserId: "owner-1" });
  assert.equal(productQueryCount, 2);
  assert.deepEqual(events.map((event) => event.kind), ["product_ids", "lock", "input_read"]);
  assert.equal(stages.length, 1);
  assert.equal(created[0].stageType, "KEYWORD_SUMMARY");
  assert.equal(created[0].taskKey, `mf02:keyword_summary:run-1:p1:${created[0].inputFingerprint}`);
  assert.equal(created[0].attemptCount, 0);
  assert.equal(created[0].maxAttempts, 4);

  tx.datasetUploadRun.findFirst = async () => validRun;
  tx.datasetProcessingStage.findUnique = async () => ({ ...created[0], maxAttempts: 5 });
  await assert.rejects(
    enqueueKeywordSummaryStages(tx, { uploadRunId: "run-1", ownerUserId: "owner-1" }),
    /KEYWORD_STAGE_RETRY_CONFIG_INVALID/,
  );

  tx.datasetUploadRun.findFirst = async () => ({ ...validRun, status: "PROCESSING" });
  assert.deepEqual(await enqueueKeywordSummaryStages(tx, { uploadRunId: "run-1", ownerUserId: "owner-1" }), []);
  assert.equal(productQueryCount, 4);
});

test("changed input creates a new task while repeated input reuses its task", async () => {
  const product = { id: "p1", name: "Kopi A", reviews: [{ id: "r1", reviewText: "lama", sentiment: "negative" }] };
  const persisted = new Map();
  const created = [];
  const tx = {
    async $queryRaw() { return []; },
    datasetUploadRun: { findFirst: async () => validRun },
    product: { findMany: async () => [product] },
    datasetProcessingStage: {
      findUnique: async ({ where }) => persisted.get(where.taskKey) ?? null,
      create: async ({ data }) => {
        const stage = { id: `stage-${created.length + 1}`, ...data };
        created.push(stage); persisted.set(data.taskKey, stage); return stage;
      },
    },
  };
  const [oldStage] = await enqueueKeywordSummaryStages(tx, { uploadRunId: "run-1", ownerUserId: "owner-1" });
  oldStage.status = "FAILED";
  oldStage.attemptHistory = [{ attemptNumber: 1, status: "PERMANENT_FAILED" }];
  product.reviews[0].reviewText = "rusak";
  const [newStage] = await enqueueKeywordSummaryStages(tx, { uploadRunId: "run-1", ownerUserId: "owner-1" });
  assert.notEqual(oldStage.id, newStage.id);
  assert.notEqual(oldStage.taskKey, newStage.taskKey);
  assert.equal(persisted.has(oldStage.taskKey), true);
  assert.equal(oldStage.status, "FAILED");
  assert.equal(oldStage.attemptHistory.length, 1);
  assert.equal(created.length, 2);
  const [retried] = await enqueueKeywordSummaryStages(tx, { uploadRunId: "run-1", ownerUserId: "owner-1" });
  assert.equal(retried.id, newStage.id);
  assert.equal(created.length, 2);
});

test("bulk upload enqueue creates at most one stage per Product after its final input is read", async () => {
  const products = [
    { id: "p1", name: "A", reviews: [{ id: "r1", reviewText: "rusak", sentiment: "negative" }] },
    { id: "p2", name: "B", reviews: [{ id: "r2", reviewText: "lama", sentiment: "neutral" }] },
  ];
  const created = [];
  const tx = {
    async $queryRaw() { return []; },
    datasetUploadRun: { findFirst: async () => validRun },
    product: { findMany: async (args) => args.select ? products.map(({ id }) => ({ id })) : products },
    datasetProcessingStage: {
      findUnique: async () => null,
      create: async ({ data }) => { created.push(data); return data; },
    },
  };
  await enqueueKeywordSummaryStages(tx, { uploadRunId: "run-1", ownerUserId: "owner-1" });
  assert.deepEqual(created.map((stage) => stage.subjectProductId), ["p1", "p2"]);
  assert.equal(new Set(created.map((stage) => stage.subjectProductId)).size, 2);
});

test("Review API mutation and stage enqueue share one transaction and Product lock", async () => {
  const { prisma, state } = fakeReviewMutationPrisma();
  const result = await createReviewAndEnqueueKeywordSummaryStage(prisma, {
    ownerUserId: "owner-1",
    productId: "p1",
    reviewData: { reviewText: "pengiriman lama", sentiment: "negative", rating: 2, reviewDate: new Date("2026-01-01") },
  });
  assert.equal(state.reviews.length, 1);
  assert.equal(state.stages.size, 1);
  assert.equal(result.enqueueStatus, "queued");
  assert.equal(result.stage.inputFingerprint, keywordSummaryInputFingerprint({
    productName: "Kopi A",
    reviews: [{ id: "review-1", reviewText: "pengiriman lama", sentiment: "negative" }],
  }));
  assert.deepEqual(state.events.map((event) => event.kind), [
    "lock", "product_scope", "review_create", "run_lookup", "run_lookup", "product_ids", "input_read", "stage_create",
  ]);
});

test("stage enqueue failure rolls back the Review mutation", async () => {
  const { prisma, state } = fakeReviewMutationPrisma({ failStageCreate: true });
  await assert.rejects(createReviewAndEnqueueKeywordSummaryStage(prisma, {
    ownerUserId: "owner-1",
    productId: "p1",
    reviewData: { reviewText: "pengiriman lama", sentiment: "negative", rating: 2 },
  }), /stage enqueue failed/);
  assert.equal(state.reviews.length, 0);
  assert.equal(state.stages.size, 0);
});

test("Review API input changes get new task identity while unchanged keyword input stays idempotent", async () => {
  const { prisma, state } = fakeReviewMutationPrisma();
  const create = (reviewText, sentiment = "negative") => createReviewAndEnqueueKeywordSummaryStage(prisma, {
    ownerUserId: "owner-1", productId: "p1",
    reviewData: { reviewText, sentiment, rating: 2, reviewDate: new Date(`2026-01-0${state.reviews.length + 1}`) },
  });
  const first = await create("pengiriman lama");
  const changed = await create("barang rusak");
  assert.notEqual(first.stage.taskKey, changed.stage.taskKey);
  assert.notEqual(first.stage.inputFingerprint, changed.stage.inputFingerprint);
  const unchanged = await create("pelayanan ramah", "positive");
  assert.equal(unchanged.stage.id, changed.stage.id);
  assert.equal(state.stages.size, 2);
  assert.equal(state.reviews.length, 3);
});

test("Review API enforces Product owner scope and reports upload-run limitation without inventing a run", async () => {
  const invalid = fakeReviewMutationPrisma({ productFound: false });
  await assert.rejects(createReviewAndEnqueueKeywordSummaryStage(invalid.prisma, {
    ownerUserId: "owner-1", productId: "p1", reviewData: { reviewText: "x", sentiment: "negative" },
  }), /KEYWORD_STAGE_PRODUCT_SCOPE_INVALID/);
  assert.equal(invalid.state.reviews.length, 0);

  const legacyDataset = fakeReviewMutationPrisma({ completedRun: null });
  const result = await createReviewAndEnqueueKeywordSummaryStage(legacyDataset.prisma, {
    ownerUserId: "owner-1", productId: "p1", reviewData: { reviewText: "x", sentiment: "negative" },
  });
  assert.equal(result.enqueueStatus, "no_completed_upload_run");
  assert.equal(result.stage, null);
  assert.equal(legacyDataset.state.reviews.length, 1);
});

test("API performs sentiment analysis before the transaction helper and keeps NLP out of it", () => {
  const route = readFileSync(fileURLToPath(new URL("../../app/api/reviews/route.ts", import.meta.url)), "utf8");
  const stageModule = readFileSync(fileURLToPath(new URL("../../lib/keyword-summary-stage.mjs", import.meta.url)), "utf8");
  assert.ok(route.indexOf("const sentimentResult = await analyzeSentimentInternally")
    < route.indexOf("const result = await createReviewAndEnqueueKeywordSummaryStage(prisma"));
  assert.doesNotMatch(stageModule, /\bnlp\s*\(/);
  assert.doesNotMatch(stageModule, /requestInternalService/);
});

test("legacy keyword endpoint remains separate and compatible", () => {
  const keywordRoute = readFileSync(fileURLToPath(new URL("../../ai-service/app/routes/keyword.py", import.meta.url)), "utf8");
  assert.match(keywordRoute, /@router\.post\("\/rebuild-keywords\/\{product_id\}"\)/);
  assert.match(keywordRoute, /updated = update_keyword_summary\(product_id\)/);
  assert.match(keywordRoute, /@router\.post\("\/update-keyword-summary\/\{product_id\}"\)/);
});

test("payload requires the owner, REVIEW dataset, Product, and completed upload run to agree", async () => {
  const stage = {
    id: "s1", retryCycle: 1, attemptCount: 1, ownerUserId: "owner-1", uploadRunId: "run-1", triggerDatasetId: "review-ds",
    subjectDatasetId: "review-ds", subjectProductId: "p1", inputFingerprint: "fp",
    subjectProduct: { id: "p1", userId: "owner-1", datasetId: "review-ds", name: "Kopi A",
      dataset: { id: "review-ds", ownerUserId: "owner-1", type: "REVIEW" } },
    uploadRun: { id: "run-1", datasetId: "review-ds", ownerUserId: "owner-1", datasetType: "REVIEW",
      status: "COMPLETED", dataset: { id: "review-ds", ownerUserId: "owner-1", type: "REVIEW" } },
  };
  let query;
  const prisma = { datasetProcessingStage: { findFirst: async (args) => {
    query = args;
    return stage.retryCycle === args.where.retryCycle && stage.attemptCount === args.where.attemptCount ? stage : null;
  } } };
  assert.deepEqual(await getKeywordSummaryStagePayload(prisma, { stageId: "s1", retryCycle: 1, attemptNumber: 1, workerToken: "t1" }), {
    stageId: "s1", retryCycle: 1, attemptNumber: 1, workerToken: "t1", ownerUserId: "owner-1", uploadRunId: "run-1",
    datasetId: "review-ds", productId: "p1", productName: "Kopi A", inputFingerprint: "fp",
  });
  assert.equal(query.where.retryCycle, 1);
  assert.equal(query.where.attemptCount, 1);
  assert.deepEqual(query.where.attempts.some, {
    retryCycle: 1, attemptNumber: 1, workerToken: "t1", status: "RUNNING",
  });
  stage.uploadRun.status = "PROCESSING";
  assert.equal(await getKeywordSummaryStagePayload(prisma, { stageId: "s1", retryCycle: 1, attemptNumber: 1, workerToken: "t1" }), null);
});

test("keyword payload scopes stage and active attempt to claimed manual retry cycle", async () => {
  const stage = {
    id: "s-manual", retryCycle: 3, attemptCount: 1, ownerUserId: "owner-1", uploadRunId: "run-1",
    triggerDatasetId: "review-ds", subjectDatasetId: "review-ds", subjectProductId: "p1", inputFingerprint: "fp",
    subjectProduct: { id: "p1", userId: "owner-1", datasetId: "review-ds", name: "Kopi A",
      dataset: { id: "review-ds", ownerUserId: "owner-1", type: "REVIEW" } },
    uploadRun: { id: "run-1", datasetId: "review-ds", ownerUserId: "owner-1", datasetType: "REVIEW",
      status: "COMPLETED", dataset: { id: "review-ds", ownerUserId: "owner-1", type: "REVIEW" } },
  };
  let query;
  const prisma = { datasetProcessingStage: { findFirst: async (args) => {
    query = args;
    return stage.retryCycle === args.where.retryCycle && stage.attemptCount === args.where.attemptCount ? stage : null;
  } } };
  const claim = { stageId: "s-manual", retryCycle: 3, attemptNumber: 1, workerToken: "manual-token" };
  assert.equal((await getKeywordSummaryStagePayload(prisma, claim)).productId, "p1");
  assert.equal(query.where.retryCycle, 3);
  assert.equal(query.where.attemptCount, 1);
  assert.deepEqual(query.where.attempts.some, {
    retryCycle: 3, attemptNumber: 1, workerToken: "manual-token", status: "RUNNING",
  });
  assert.equal(await getKeywordSummaryStagePayload(prisma, { ...claim, retryCycle: 1 }), null);
});

test("keyword failures distinguish invalid input from retryable dependency and processor failures", () => {
  assert.deepEqual(classifyKeywordSummaryFailure({ httpStatus: 422 }), { permanent: true, errorCategory: "invalid_input", errorCode: "http_422" });
  assert.deepEqual(classifyKeywordSummaryFailure({ httpStatus: 409, body: { detail: { code: "input_fingerprint_mismatch" } } }), { permanent: true, errorCategory: "stale_input", errorCode: "input_fingerprint_mismatch" });
  assert.deepEqual(classifyKeywordSummaryFailure({ httpStatus: 422, body: { detail: { code: "invalid_input_fingerprint" } } }), { permanent: true, errorCategory: "invalid_input", errorCode: "invalid_input_fingerprint" });
  assert.deepEqual(classifyKeywordSummaryFailure({ httpStatus: 409, body: { detail: { code: "stale_claim" } } }), { permanent: true, errorCategory: "stale_claim", staleClaim: true });
  assert.deepEqual(classifyKeywordSummaryFailure({ httpStatus: 503, body: { detail: { code: "database_unavailable" } } }), { permanent: false, errorCategory: "dependency_unavailable", errorCode: "database_unavailable" });
  assert.deepEqual(classifyKeywordSummaryFailure({ httpStatus: 503 }), { permanent: false, errorCategory: "dependency_unavailable", errorCode: "http_503" });
  assert.deepEqual(classifyKeywordSummaryFailure({ httpStatus: 429 }), { permanent: false, errorCategory: "dependency_unavailable", errorCode: "http_429" });
  assert.deepEqual(classifyKeywordSummaryFailure({ request: { ok: false, category: "timeout" } }), { permanent: false, errorCategory: "dependency_unavailable", errorCode: "internal_timeout" });
  assert.deepEqual(classifyKeywordSummaryFailure({ request: { ok: false, category: "service_unavailable" } }), { permanent: false, errorCategory: "dependency_unavailable", errorCode: "internal_service_unavailable" });
  for (const category of ["missing_secret", "unsafe_service_url", "redirect_rejected"]) {
    assert.deepEqual(classifyKeywordSummaryFailure({ request: { ok: false, category } }), {
      permanent: true, errorCategory: "invalid_input", errorCode: `internal_${category}`,
    });
  }
  assert.deepEqual(classifyKeywordSummaryFailure(), { permanent: false, errorCategory: "processing_error", errorCode: "keyword_processing_error" });
});

test("shared Product advisory lock uses the Python namespace and sorted unique IDs", async () => {
  const calls = [];
  const tx = { async $queryRaw(strings, ...values) { calls.push({ sql: strings.join("?"), values }); } };
  const locked = await lockKeywordSummaryProducts(tx, ["product-b", "product-a", "product-b"]);
  assert.deepEqual(locked, ["product-a", "product-b"]);
  assert.deepEqual(calls.map((call) => call.values[0]), locked);
  assert.equal(calls.every((call) => call.sql.includes("hashtextextended(?, 9102)")), true);
});

test("fake transaction advisory locks serialize workers for the same Product", async () => {
  const owners = new Map();
  const queues = new Map();
  const acquire = async (productId, owner) => {
    if (!owners.has(productId)) {
      owners.set(productId, owner);
      return;
    }
    await new Promise((resolve) => {
      const queue = queues.get(productId) ?? [];
      queue.push(() => { owners.set(productId, owner); resolve(); });
      queues.set(productId, queue);
    });
  };
  const release = (productId, owner) => {
    if (owners.get(productId) !== owner) return;
    const queue = queues.get(productId) ?? [];
    if (queue.length) queue.shift()();
    else owners.delete(productId);
  };
  const runTransaction = async (owner, work) => {
    const tx = { async $queryRaw(_strings, productId) { await acquire(productId, owner); } };
    try {
      await lockKeywordSummaryProducts(tx, ["product-1"]);
      await work();
    } finally {
      release("product-1", owner);
    }
  };

  let signalFirstStarted;
  const firstStarted = new Promise((resolve) => { signalFirstStarted = resolve; });
  let finishFirst;
  const firstGate = new Promise((resolve) => { finishFirst = resolve; });
  const first = runTransaction("first", async () => { signalFirstStarted(); await firstGate; });
  await firstStarted;
  let secondStarted = false;
  const second = runTransaction("second", async () => { secondStarted = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondStarted, false);
  finishFirst();
  await Promise.all([first, second]);
  assert.equal(secondStarted, true);
});

test("all application Review writers coordinate through the shared Product lock", () => {
  const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
  const upload = read("../../app/api/upload-dataset/route.ts");
  const reviews = read("../../app/api/reviews/route.ts");
  const stageModule = read("../../lib/keyword-summary-stage.mjs");
  const demoSpawn = read("../../app/api/demo/spawn/route.ts");
  const demoCleanup = read("../../app/api/demo/cleanup/route.ts");
  const demoAbuseGuards = read("../../lib/demo-abuse-guards.mjs");
  const reset = read("../../script/reset.ts");
  const seed = read("../../prisma/seed.ts");
  const importer = read("../../ai-service/scripts/import_demo_dataset.py");
  assert.ok(upload.indexOf("lockKeywordSummaryProducts(tx, resolvedProductIds)") < upload.indexOf('INSERT INTO "Review"'));
  assert.ok(upload.indexOf("keywordStages = await enqueueKeywordSummaryStages(tx", upload.indexOf("for (const planned of batchPlan)"))
    > upload.indexOf("for (const planned of batchPlan)"));
  assert.match(reviews, /createReviewAndEnqueueKeywordSummaryStage\(prisma/);
  assert.match(reviews, /reviewData:\s*\{/);
  assert.ok(stageModule.indexOf("lockKeywordSummaryProducts(tx, [productId])") < stageModule.indexOf("tx.review.create"));
  assert.ok(demoSpawn.indexOf("lockKeywordSummaryProducts(tx, [reviewProduct.id])") < demoSpawn.indexOf("tx.review.createMany"));
  assert.match(demoAbuseGuards, /export async function lockExpiredDemoUserIds[\s\S]*?FOR UPDATE/);
  assert.match(demoCleanup, /return NextResponse\.json\(\{ deleted \}\)/);
  const demoCleanupHelper = read("../../lib/demo-cleanup.mjs");
  assert.match(demoCleanup, /cleanupExpiredDemoAccounts\(tx, now\)/);
  assert.match(demoCleanupHelper, /lockExpiredDemoUserIds\(tx, now\)/);
  assert.ok(
    demoCleanupHelper.indexOf("lockKeywordSummaryProducts(tx, productIds)") <
      demoCleanupHelper.indexOf("tx.review.deleteMany"),
  );
  assert.ok(
    demoCleanupHelper.indexOf("lockKeywordSummaryProducts(tx, productIds)") <
      demoCleanupHelper.indexOf("tx.product.deleteMany"),
  );
    assert.doesNotMatch(
    demoCleanup,
    /\btx\.\w+\.(?:delete|deleteMany|update|updateMany|create|createMany)\s*\(/,
  );

  assert.ok(
    reset.indexOf("pg_advisory_xact_lock(hashtextextended(") <
      reset.indexOf("tx.review.deleteMany"),
  );
  assert.ok(seed.indexOf("pg_advisory_xact_lock(hashtextextended(") < seed.indexOf("tx.review.deleteMany"));
  assert.ok(importer.indexOf("pg_advisory_xact_lock(hashtextextended(:product_id, 9102))") < importer.indexOf('INSERT INTO "Review"'));
  assert.match(demoSpawn, /\/rebuild-keywords\//);
});

test("upload finalization enqueues atomically and dispatches keyword work only through the stage worker", () => {
  const routePath = fileURLToPath(new URL("../../app/api/upload-dataset/route.ts", import.meta.url));
  const source = readFileSync(routePath, "utf8");
  const finalization = source.indexOf('data: { status: "COMPLETED", completedAt: new Date() }');
  const enqueue = source.indexOf("keywordStages = await enqueueKeywordSummaryStages(tx", finalization);
  assert.ok(finalization >= 0 && enqueue > finalization);
  assert.match(source, /processNextKeywordSummaryStage\(\{/);
  for (const field of ["stage_id: stageId", "retry_cycle: retryCycle", "attempt_number: attemptNumber", "worker_token: workerToken", "signal,"]) {
    assert.ok(source.includes(field), `upload opportunistic dispatch forwards ${field}`);
  }
  assert.doesNotMatch(source, /if \(claimedAnyBatch && finalizedByThisRequest && datasetType === "REVIEW"\)[\s\S]{0,500}requestInternalService/);
});

test("persistent worker forwards claim identity and AbortSignal to Python", () => {
  const workerPath = fileURLToPath(new URL("../../script/keyword-summary-stage-worker.mjs", import.meta.url));
  const source = readFileSync(workerPath, "utf8");
  for (const field of ["stage_id: stageId", "retry_cycle: retryCycle", "attempt_number: attemptNumber", "worker_token: workerToken", "signal,"]) {
    assert.ok(source.includes(field), `persistent worker forwards ${field}`);
  }
});

test("first heartbeat failure returns stale without payload, request, or finalization", async () => {
  const prisma = fakeKeywordProcessorPrisma({ heartbeats: [0] });
  let requests = 0;
  assert.deepEqual(await processNextKeywordSummaryStage({
    prisma,
    requestKeywordSummary: async () => { requests += 1; return { ok: true, response: new Response(null) }; },
  }), { status: "stale" });
  assert.equal(requests, 0);
  assert.equal(prisma.state.calls.some((call) => call.op === "payload"), false);
  assert.equal(prisma.state.calls.some((call) => call.op === "attempt.update" || call.op === "stage.update"), false);
});

test("invalid payload is permanent and payload retrieval errors are retryable", async () => {
  const invalid = fakeKeywordProcessorPrisma({ payloadMode: "null" });
  const invalidResult = await processNextKeywordSummaryStage({ prisma: invalid, requestKeywordSummary: async () => assert.fail("request must not run") });
  assert.equal(invalidResult.status, "failed");
  assert.equal(invalidResult.permanent, true);
  assert.equal(invalid.state.calls.filter((call) => call.op === "attempt.update").length, 1);

  const unavailable = fakeKeywordProcessorPrisma({ payloadMode: "error" });
  const unavailableResult = await processNextKeywordSummaryStage({ prisma: unavailable, requestKeywordSummary: async () => assert.fail("request must not run") });
  assert.equal(unavailableResult.status, "failed");
  assert.equal(unavailableResult.permanent, false);
  assert.equal(unavailableResult.errorCategory, "dependency_unavailable");
  assert.equal(unavailableResult.error, "payload_unavailable");
  assert.equal(unavailableResult.error.includes("SECRET_DATABASE_URL"), false);
  assert.equal(unavailable.state.calls.filter((call) => call.op === "attempt.update").length, 1);
});

test("second heartbeat failure returns stale without requesting or finalizing", async () => {
  const prisma = fakeKeywordProcessorPrisma({ heartbeats: [1, 0] });
  let requests = 0;
  assert.deepEqual(await processNextKeywordSummaryStage({
    prisma,
    requestKeywordSummary: async () => { requests += 1; return { ok: true, response: new Response(null) }; },
  }), { status: "stale" });
  assert.equal(prisma.state.calls.filter((call) => call.op === "heartbeat").length, 2);
  assert.equal(requests, 0);
  assert.equal(prisma.state.calls.some((call) => call.op === "attempt.update" || call.op === "stage.update"), false);
});

test("successful non-JSON service response is canceled and completes exactly once", async () => {
  const prisma = fakeKeywordProcessorPrisma();
  let canceled = false;
  let requests = 0;
  const result = await processNextKeywordSummaryStage({
    prisma,
    requestKeywordSummary: async () => {
      requests += 1;
      return { ok: true, response: new Response(new ReadableStream({ cancel() { canceled = true; } }), { status: 200 }) };
    },
  });
  assert.deepEqual(result, { status: "success", productId: "p1" });
  assert.equal(requests, 1);
  assert.equal(canceled, true);
  assert.equal(prisma.state.calls.filter((call) => call.op === "attempt.update" && call.data.status === "SUCCEEDED").length, 1);
  assert.equal(prisma.state.stage.status, "COMPLETED");
});

test("worker forwards the validated claim identity from its payload to the AI request", async () => {
  const prisma = fakeKeywordProcessorPrisma();
  let received;
  const claims = [];
  const result = await processNextKeywordSummaryStage({
    prisma,
    onClaim: (claim) => claims.push(claim),
    requestKeywordSummary: async (payload) => {
      received = payload;
      return { ok: true, response: new Response(null) };
    },
  });
  assert.equal(result.status, "success");
  assert.deepEqual({
    stageId: received.stageId,
    retryCycle: received.retryCycle,
    attemptNumber: received.attemptNumber,
    workerToken: received.workerToken,
  }, {
    stageId: "s1", retryCycle: 1, attemptNumber: 1,
    workerToken: prisma.state.attempts[0].workerToken,
  });
  assert.deepEqual(claims, [{ stageId: "s1", retryCycle: 1, attemptNumber: 1 }]);
  assert.equal("workerToken" in claims[0], false);
});

test("Python stale-claim response is not automatically finalized or retried", async () => {
  const prisma = fakeKeywordProcessorPrisma();
  let requests = 0;
  const result = await processNextKeywordSummaryStage({
    prisma,
    requestKeywordSummary: async () => {
      requests += 1;
      return { ok: true, response: new Response(JSON.stringify({ detail: { code: "stale_claim", permanent: true } }), {
        status: 409, headers: { "content-type": "application/json" },
      }) };
    },
  });
  assert.deepEqual(result, { status: "stale", productId: "p1", errorCode: "stale_claim" });
  assert.equal(requests, 1);
  assert.equal(prisma.state.calls.some((call) => call.op === "attempt.update" || call.op === "stage.update"), false);
});

test("timeout, service unavailable, and HTTP errors finalize exactly once with classifier semantics", async () => {
  const failures = [
    { request: { ok: false, category: "timeout" }, permanent: false, category: "dependency_unavailable" },
    { request: { ok: false, category: "service_unavailable" }, permanent: false, category: "dependency_unavailable" },
    { request: { ok: true, response: new Response(JSON.stringify({ detail: { code: "invalid_input_fingerprint" } }), {
      status: 422, headers: { "content-type": "application/json" },
    }) }, permanent: true, category: "invalid_input" },
    { request: { ok: true, response: new Response("upstream unavailable", { status: 503 }) },
      permanent: false, category: "dependency_unavailable" },
  ];
  for (const item of failures) {
    const prisma = fakeKeywordProcessorPrisma();
    let calls = 0;
    const result = await processNextKeywordSummaryStage({
      prisma,
      requestKeywordSummary: async () => { calls += 1; return item.request; },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.permanent, item.permanent);
    assert.equal(result.errorCategory, item.category);
    assert.equal(calls, 1);
    assert.equal(prisma.state.calls.filter((call) => call.op === "attempt.update").length, 1);
  }
});

test("request finalization failure propagates and is not finalized a second time", async () => {
  const prisma = fakeKeywordProcessorPrisma({ throwAttemptUpdate: true });
  let requests = 0;
  await assert.rejects(processNextKeywordSummaryStage({
    prisma,
    requestKeywordSummary: async () => { requests += 1; return { ok: false, category: "service_unavailable" }; },
  }), /fake finalization failure/);
  assert.equal(requests, 1);
  assert.equal(prisma.state.calls.filter((call) => call.op === "attempt.update").length, 1);
  assert.equal(prisma.state.calls.some((call) => call.op === "stage.update"), false);
});

test("worker returns stable request error without exposing exception messages", async () => {
  const prisma = fakeKeywordProcessorPrisma();
  const result = await processNextKeywordSummaryStage({
    prisma,
    requestKeywordSummary: async () => { throw new Error("SECRET_DATABASE_URL"); },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "keyword_request_failed");
  assert.equal(result.errorCode, "keyword_processing_error");
  assert.equal(result.errorCategory, "processing_error");
  assert.equal(result.permanent, false);
  assert.equal(JSON.stringify(result).includes("SECRET_DATABASE_URL"), false);
  assert.equal(prisma.state.calls.filter((call) => call.op === "attempt.update").length, 1);
});

test("periodic heartbeat aborts the AI request and returns stale after claim loss", async () => {
  const prisma = fakeKeywordProcessorPrisma({ heartbeats: [1, 1, 0] });
  let requestStarted = false;
  let requestAborted = false;
  const result = await processNextKeywordSummaryStage({
    prisma,
    heartbeatIntervalMs: 5,
    requestKeywordSummary: ({ signal }) => {
      requestStarted = true;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          requestAborted = true;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    },
  });
  assert.deepEqual(result, { status: "stale" });
  assert.equal(requestStarted, true);
  assert.equal(requestAborted, true);
  assert.equal(prisma.state.calls.filter((call) => call.op === "heartbeat").length, 3);
  assert.equal(prisma.state.calls.some((call) => call.op === "attempt.update" || call.op === "stage.update"), false);
});

test("drain timeout signal aborts the AI request without failing or completing its claim", async () => {
  const prisma = fakeKeywordProcessorPrisma();
  const shutdown = new AbortController();
  let requestStarted = false;
  let requestAborted = false;
  const processing = processNextKeywordSummaryStage({
    prisma,
    signal: shutdown.signal,
    requestKeywordSummary: ({ signal }) => {
      requestStarted = true;
      setImmediate(() => shutdown.abort());
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          requestAborted = true;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    },
  });

  assert.deepEqual(await processing, { status: "interrupted" });
  assert.equal(requestStarted, true);
  assert.equal(requestAborted, true);
  assert.equal(prisma.state.calls.some((call) => call.op === "attempt.update" || call.op === "stage.update"), false);
});
