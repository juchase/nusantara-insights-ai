import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import * as internalSentiment from "../../lib/internal-sentiment-client.mjs";
import * as datasetLifecycle from "../../lib/dataset-upload-lifecycle.mjs";
import * as reviewPersistence from "../../lib/review-upload-persistence.mjs";
import * as salesValidation from "../../lib/sales-upload-validation.mjs";
import * as uploadAiPipeline from "../../lib/upload-ai-pipeline.mjs";
import * as uploadBatchLedger from "../../lib/upload-batch-ledger.mjs";
import * as uploadBatchPersistence from "../../lib/upload-batch-persistence.mjs";
import * as uploadFileValidation from "../../lib/upload-file-validation.mjs";
import * as uploadTestHook from "../../lib/upload-test-hook.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(
  new URL("../../app/api/upload-dataset/route.ts", import.meta.url),
);
const compiledRoute = ts.transpileModule(readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

const UPLOAD_ID = "00000000-0000-4000-8000-000000000001";

function cloneForResponse(run, include, state) {
  return {
    ...run,
    ...(include?.batches
      ? {
          batches: [...state.batches.values()]
            .filter((batch) => batch.uploadRunId === run.id)
            .sort((a, b) => a.batchNumber - b.batchNumber)
            .map((batch) => ({ ...batch })),
        }
      : {}),
    ...(include?.dataset
      ? {
          dataset: state.dataset.has(run.datasetId)
            ? { ...state.dataset.get(run.datasetId) }
            : null,
        }
      : {}),
  };
}

function createFakePrisma(seed = {}) {
  const state = {
    dataset: new Map(),
    uploadRuns: new Map(),
    batches: new Map(),
    products: new Map(),
    sales: new Map(),
    reviews: [],
    notifications: [],
  };
  for (const row of seed.dataset ?? []) state.dataset.set(row.id, { ...row });
  for (const row of seed.uploadRuns ?? []) state.uploadRuns.set(row.id, { ...row });
  for (const row of seed.batches ?? []) state.batches.set(row.id, { ...row });
  for (const row of seed.products ?? []) state.products.set(row.id, { ...row });
  for (const row of seed.sales ?? []) state.sales.set(row.id, { ...row });

  const delegates = {
    user: {
      async findUnique({ where }) {
        return where.id === "user-1" ? { id: "user-1", email: "test@example.test" } : null;
      },
    },
    dataset: {
      async create({ data }) {
        if (state.dataset.has(data.id)) {
          const error = new Error("Duplicate dataset");
          error.code = "P2002";
          throw error;
        }
        const row = {
          ...data,
          rowsAccepted: 0,
          rowsRejected: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        state.dataset.set(row.id, row);
        return { ...row };
      },
      async findFirst({ where }) {
        const row = state.dataset.get(where.id);
        if (!row || row.ownerUserId !== where.ownerUserId) return null;
        return { ...row };
      },
      async update({ where, data }) {
        const key = where.id_ownerUserId;
        const row = state.dataset.get(key?.id);
        if (!row || row.ownerUserId !== key.ownerUserId) {
          throw new Error("Dataset not found");
        }
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      },
    },
    datasetUploadRun: {
      async create({ data, include }) {
        if ([...state.uploadRuns.values()].some((item) => item.uploadAttemptId === data.uploadAttemptId)) {
          const error = new Error("Duplicate upload run");
          error.code = "P2002";
          throw error;
        }
        const datasetKey = data.dataset.connect.id_ownerUserId;
        const id = randomUUID();
        const run = {
          id,
          uploadAttemptId: data.uploadAttemptId,
          datasetId: datasetKey.id,
          ownerUserId: datasetKey.ownerUserId,
          checksum: data.checksum,
          datasetType: data.datasetType,
          expectedBatchCount: data.expectedBatchCount,
          expectedRecordCount: data.expectedRecordCount,
          preRejectedCount: data.preRejectedCount,
          status: data.status ?? "PROCESSING",
          createdAt: new Date(),
          updatedAt: new Date(),
          completedAt: null,
        };
        state.uploadRuns.set(id, run);
        for (const batch of data.batches?.create ?? []) {
          const batchId = randomUUID();
          state.batches.set(batchId, {
            id: batchId,
            uploadRunId: id,
            ownerUserId: datasetKey.ownerUserId,
            batchNumber: batch.batchNumber,
            sourceRecordStart: batch.sourceRecordStart,
            sourceRecordEndExclusive: batch.sourceRecordEndExclusive,
            recordCount: batch.recordCount,
            status: "PENDING",
            attemptCount: 0,
            workerToken: null,
            leaseExpiresAt: null,
            heartbeatAt: null,
            startedAt: null,
            completedAt: null,
            acceptedCount: 0,
            rejectedCount: 0,
            reviewCreatedCount: 0,
            reviewMatchedCount: 0,
            sentimentSummary: null,
            errorCategory: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        }
        return cloneForResponse(run, include, state);
      },
      async findFirst({ where, include }) {
        const run = [...state.uploadRuns.values()].find(
          (item) =>
            (where.id === undefined || item.id === where.id) &&
            (where.ownerUserId === undefined || item.ownerUserId === where.ownerUserId) &&
            (where.uploadAttemptId === undefined || item.uploadAttemptId === where.uploadAttemptId),
        );
        return run ? cloneForResponse(run, include, state) : null;
      },
      async update({ where, data }) {
        const key = where.id_ownerUserId;
        const run = state.uploadRuns.get(key?.id);
        if (!run || run.ownerUserId !== key.ownerUserId) {
          throw new Error("DatasetUploadRun not found");
        }
        Object.assign(run, data, { updatedAt: new Date() });
        return { ...run };
      },
    },
    product: {
      async findFirst({ where }) {
        const product = [...state.products.values()].find(
          (item) =>
            item.datasetId === where.datasetId &&
            item.userId === where.userId &&
            item.externalProductKey === where.externalProductKey,
        );
        return product ? { ...product } : null;
      },
      async create({ data }) {
        const product = { id: randomUUID(), ...data };
        state.products.set(product.id, product);
        return { ...product };
      },
      async findMany({ where }) {
        return [...state.products.values()]
          .filter(
            (product) =>
              (where?.datasetId === undefined || product.datasetId === where.datasetId) &&
              (where?.userId === undefined || product.userId === where.userId),
          )
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((product) => ({ ...product }));
      },
    },
    sales: {
      async upsert({ where, update, create }) {
        const key = `${where.productId_date.productId}:${new Date(where.productId_date.date).toISOString()}`;
        const row = {
          id: randomUUID(),
          productId: where.productId_date.productId,
          date: where.productId_date.date,
          quantity: update?.quantity ?? create.quantity,
        };
        state.sales.set(key, row);
        return { ...row };
      },
      async findMany() {
        const seen = new Set();
        return [...state.sales.values()]
          .filter((sale) => {
            if (seen.has(sale.productId)) return false;
            seen.add(sale.productId);
            return true;
          })
          .map((sale) => ({ productId: sale.productId }));
      },
    },
    datasetUploadBatch: {
      async updateMany({ where, data }) {
        let count = 0;
        for (const batch of state.batches.values()) {
          if (where.id !== undefined && batch.id !== where.id) continue;
          if (where.uploadRunId !== undefined && batch.uploadRunId !== where.uploadRunId) continue;
          if (where.ownerUserId !== undefined && batch.ownerUserId !== where.ownerUserId) continue;
          if (where.workerToken !== undefined && batch.workerToken !== where.workerToken) continue;
          if (where.status !== undefined && batch.status !== where.status) continue;
          Object.assign(batch, data, { updatedAt: new Date() });
          count += 1;
        }
        return { count };
      },
      async findMany({ where }) {
        return [...state.batches.values()]
          .filter(
            (batch) =>
              (where?.uploadRunId === undefined || batch.uploadRunId === where.uploadRunId) &&
              (where?.ownerUserId === undefined || batch.ownerUserId === where.ownerUserId) &&
              (where?.status === undefined || batch.status === where.status),
          )
          .sort((a, b) => a.batchNumber - b.batchNumber)
          .map((batch) => ({ ...batch }));
      },
      async aggregate({ where }) {
        const matching = [...state.batches.values()].filter(
          (batch) =>
            (where?.uploadRunId === undefined || batch.uploadRunId === where.uploadRunId) &&
            (where?.ownerUserId === undefined || batch.ownerUserId === where.ownerUserId) &&
            (where?.status === undefined || batch.status === where.status),
        );
        const sum = (field) =>
          matching.reduce((total, batch) => total + (batch[field] ?? 0), 0);
        return {
          _sum: {
            reviewCreatedCount: sum("reviewCreatedCount"),
            reviewMatchedCount: sum("reviewMatchedCount"),
          },
        };
      },
    },
    notification: {
      async create({ data }) {
        const notification = { id: randomUUID(), ...data };
        state.notifications.push(notification);
        return { ...notification };
      },
    },
  };

  const tx = {
    ...delegates,
    async $executeRaw(strings, ...values) {
      const sql = Array.from(strings).join("?");
      if (
        sql.includes('UPDATE "DatasetUploadBatch"') &&
        sql.includes('"attemptCount" = "attemptCount" + 1')
      ) {
        const [workerToken, leaseMs, batchId, uploadRunId, ownerUserId] = values;
        const batch = state.batches.get(batchId);
        if (
          !batch ||
          batch.uploadRunId !== uploadRunId ||
          batch.ownerUserId !== ownerUserId ||
          !["PENDING", "FAILED"].includes(batch.status)
        ) {
          return 0;
        }
        const now = new Date();
        Object.assign(batch, {
          status: "PROCESSING",
          attemptCount: batch.attemptCount + 1,
          workerToken,
          leaseExpiresAt: new Date(now.getTime() + Number(leaseMs)),
          heartbeatAt: now,
          startedAt: batch.startedAt ?? now,
          completedAt: null,
          errorCategory: null,
          updatedAt: now,
        });
        return 1;
      }
      if (sql.includes('UPDATE "DatasetUploadBatch"') && sql.includes('"heartbeatAt" = clock_timestamp()')) {
        const [leaseMs, batchId, ownerUserId, workerToken] = values;
        const batch = state.batches.get(batchId);
        if (
          !batch ||
          batch.ownerUserId !== ownerUserId ||
          batch.workerToken !== workerToken ||
          batch.status !== "PROCESSING" ||
          !batch.leaseExpiresAt ||
          batch.leaseExpiresAt.getTime() <= Date.now()
        ) {
          return 0;
        }
        const now = new Date();
        Object.assign(batch, {
          heartbeatAt: now,
          leaseExpiresAt: new Date(now.getTime() + Number(leaseMs)),
          updatedAt: now,
        });
        return 1;
      }
      return 0;
    },
    async $queryRaw(strings, ...values) {
      const sql = Array.from(strings).join("?");
      if (sql.includes('FROM "DatasetUploadBatch"') && sql.includes("FOR UPDATE")) {
        const [batchId, uploadRunId, ownerUserId, workerToken] = values;
        const batch = state.batches.get(batchId);
        if (
          !batch ||
          batch.uploadRunId !== uploadRunId ||
          batch.ownerUserId !== ownerUserId ||
          batch.workerToken !== workerToken ||
          batch.status !== "PROCESSING" ||
          !batch.leaseExpiresAt ||
          batch.leaseExpiresAt.getTime() <= Date.now()
        ) {
          return [];
        }
        return [{ id: batch.id }];
      }
      if (sql.includes('FROM "DatasetUploadRun"') && sql.includes("FOR UPDATE")) {
        const [runId, ownerUserId] = values;
        const run = state.uploadRuns.get(runId);
        return run && run.ownerUserId === ownerUserId ? [{ id: run.id }] : [];
      }
      if (sql.includes('INSERT INTO "Review"')) {
        const [id, productId, reviewText, rating, sentiment, reviewDate, aspect] = values;
        const duplicate = state.reviews.some(
          (review) =>
            review.productId === productId &&
            review.reviewText === reviewText &&
            new Date(review.reviewDate).getTime() === new Date(reviewDate).getTime(),
        );
        if (duplicate) return [];
        state.reviews.push({
          id,
          productId,
          reviewText,
          rating,
          sentiment,
          reviewDate,
          aspect,
        });
        return [{ id }];
      }
      return [];
    },
  };

  const prisma = {
    ...delegates,
    ...tx,
    async $transaction(callback) {
      return callback(tx);
    },
  };

  return { prisma, state };
}

function makeUploadRequest({
  csv,
  datasetType = "REVIEW",
  uploadId = UPLOAD_ID,
  dataThroughDate,
  headers = {},
}) {
  const file = {
    name: datasetType === "SALES" ? "sales.csv" : "reviews.csv",
    size: Buffer.byteLength(csv, "utf8"),
    type: "text/csv",
    text: async () => csv,
    arrayBuffer: async () => Buffer.from(csv, "utf8"),
  };
  const entries = new Map([
    ["file", file],
    ["datasetType", datasetType],
    ["uploadId", uploadId],
  ]);
  if (dataThroughDate !== undefined) entries.set("dataThroughDate", dataThroughDate);
  return {
    headers: new Headers(headers),
    formData: async () => ({
      get: (key) => entries.get(key) ?? null,
    }),
  };
}

function dateOnlyOffset(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

function reviewCsv(rows) {
  return [
    "product,productId,date,reviewText,rating",
    ...rows.map((row) => `"${row.product}",${row.productId},${row.date},${row.reviewText},${row.rating}`),
  ].join("\n");
}

function loadUploadRoute(options = {}) {
  const { prisma, state } = createFakePrisma(options.seed);
  const sentimentCalls = [];
  const fetchCalls = [];
  const internalServiceRequests = [];
  const enqueueSalesCalls = [];
  const enqueueKeywordCalls = [];
  const routeEnv = {
    INTERNAL_API_SECRET: "test-only-secret",
    ...(options.env ?? {}),
  };
  const analyzeSentimentInternally = async (args) => {
    sentimentCalls.push(args.text);
    if (options.onAnalyze) {
      const override = await options.onAnalyze(args);
      if (override !== undefined) return override;
    }
    return internalSentiment.analyzeSentimentInternally({
      ...args,
      fetchImpl: async (_url, request) => {
        const body = JSON.parse(request.body);
        fetchCalls.push(body.text);
        if (options.fetchImpl) return options.fetchImpl(body.text);
        return new Response(JSON.stringify({ sentiment: "positive" }), { status: 200 });
      },
    });
  };
  const modules = {
    "next/server": {
      NextResponse: {
        json: (body, init = {}) => ({ body, status: init.status ?? 200 }),
      },
    },
    "next-auth": {
      getServerSession: async () => (options.session === null ? null : { user: { id: "user-1" } }),
    },
    "../auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": { prisma },
    "@/lib/aspect-extractor": { extractAspect: () => "produk" },
    "@/lib/internal-sentiment-client.mjs": {
      ...internalSentiment,
      resolveSentimentServiceUrl: (env) =>
        internalSentiment.resolveSentimentServiceUrl(env ?? routeEnv),
      analyzeSentimentInternally,
    },
    "@/lib/internal-api-client.mjs": {
      requestInternalService: async (request) => {
        internalServiceRequests.push(request);
        return {
          ok: true,
          response: new Response("{}", { status: 200 }),
        };
      },
    },
    "@/lib/keyword-summary-lock.mjs": {
      lockKeywordSummaryProducts: async (_tx, productIds) => productIds,
    },
    "@/lib/keyword-summary-stage.mjs": {
      enqueueKeywordSummaryStages: async (tx, args) => {
        enqueueKeywordCalls.push(args);
        return (options.enqueueKeywordSummaryStages ?? (async () => []))(tx, args);
      },
      processNextKeywordSummaryStage:
        options.processNextKeywordSummaryStage ??
        (async () => ({ status: "success" })),
    },
    "@/lib/sales-downstream-stage.mjs": {
      enqueueSalesDownstreamStages:
        options.enqueueSalesDownstreamStages ??
        (async (_tx, args) => {
          enqueueSalesCalls.push(args);
          return (args.productIds ?? []).flatMap((productId) => [
            { id: `stage-d-${productId}`, stageType: "FORECAST", frequency: "D", subjectProductId: productId, status: "PENDING" },
            { id: `stage-w-${productId}`, stageType: "FORECAST", frequency: "W", subjectProductId: productId, status: "PENDING" },
            { id: `stage-i-${productId}`, stageType: "INSIGHT", frequency: "D", subjectProductId: productId, status: "PENDING" },
          ]);
        }),
    },
    "@/lib/upload-ai-pipeline.mjs": { ...uploadAiPipeline },
    "@/lib/review-upload-persistence.mjs": { ...reviewPersistence },
    "@/lib/sales-upload-validation.mjs": { ...salesValidation },
    "@/lib/dataset-upload-lifecycle.mjs": { ...datasetLifecycle },
    "@/lib/upload-batch-ledger.mjs": { ...uploadBatchLedger },
    "@/lib/upload-batch-persistence.mjs": { ...uploadBatchPersistence },
    "@/lib/upload-test-hook.mjs": { ...uploadTestHook },
    "@/lib/upload-file-validation.mjs": { ...uploadFileValidation },
  };

  const exports = {};
  const sandbox = {
    exports,
    module: { exports },
    require(specifier) {
      if (specifier in modules) return modules[specifier];
      return require(specifier);
    },
    process: { env: routeEnv },
    console: options.console ?? { log() {}, warn() {}, error() {} },
    Buffer,
    Response,
    Headers,
    AbortSignal,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(compiledRoute, sandbox, { filename: routePath });
  return {
    post: exports.POST,
    state,
    prisma,
    sentimentCalls,
    fetchCalls,
    internalServiceRequests,
    enqueueSalesCalls,
    enqueueKeywordCalls,
  };
}

test("actual upload route persists valid REVIEW rows, pre-rejects invalid input, and never calls sentiment for invalid rows", async () => {
  const longReview = "x".repeat(internalSentiment.MAX_SENTIMENT_TEXT_LENGTH + 1);
  const csv = reviewCsv([
    { product: "Kopi Arabika", productId: "SKU-1", date: "2026-12-15", reviewText: "Ulasan valid pertama", rating: 5 },
    { product: "Kopi Arabika", productId: "SKU-1", date: "2026-12-15", reviewText: "", rating: 4 },
    { product: "Kopi Arabika", productId: "SKU-1", date: "2026-12-15", reviewText: longReview, rating: 4 },
    { product: "Kopi Arabika", productId: "SKU-1", date: "2026-12-15", reviewText: "\ud800", rating: 4 },
    { product: "Kopi Arabika", productId: "SKU-1", date: "2026-12-15", reviewText: "Ulasan valid kedua", rating: 5 },
  ]);
  const { post, state, sentimentCalls, fetchCalls } = loadUploadRoute();

  const response = await post(makeUploadRequest({ csv }));
  const body = JSON.parse(JSON.stringify(response.body));

  assert.equal(response.status, 200);
  assert.equal(body.dataset.status, "PARTIAL");
  assert.equal(body.success, 2);
  assert.equal(body.skipped, 3);
  assert.deepEqual(body.sentimentAnalysis, {
    analyzedByAi: 2,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(body.sentimentAnalysisAttempts, {
    total: 2,
    analyzedByAi: 2,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(sentimentCalls, ["Ulasan valid pertama", "Ulasan valid kedua"]);
  assert.deepEqual(fetchCalls, ["Ulasan valid pertama", "Ulasan valid kedua"]);

  const run = [...state.uploadRuns.values()][0];
  assert.equal(run.preRejectedCount, 3);
  const batch = [...state.batches.values()][0];
  assert.equal(batch.recordCount, 2);
  assert.equal(batch.acceptedCount + batch.rejectedCount, batch.recordCount);
  assert.equal(batch.rejectedCount, 0);
  assert.equal(batch.status, "COMPLETED");
  assert.deepEqual(batch.sentimentSummary, {
    attempted: 2,
    analyzedByAi: 2,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  const dataset = state.dataset.get(UPLOAD_ID);
  assert.equal(dataset.status, "PARTIAL");
  assert.equal(dataset.rowsAccepted, 2);
  assert.equal(dataset.rowsRejected, 3);
  assert.equal(state.reviews.length, 2);
  assert.deepEqual(
    state.reviews.map((review) => [review.reviewText, review.sentiment]),
    [
      ["Ulasan valid pertama", "positive"],
      ["Ulasan valid kedua", "positive"],
    ],
  );
  assert.equal([...state.products.values()][0].name, "Kopi Arabika");
  assert.equal([...state.products.values()][0].externalProductKey, "SKU-1");
});

test("actual upload route keeps ordinary sentiment service failure as fallback instead of rejected input", async () => {
  const csv = reviewCsv([
    { product: "Teh Herbal", productId: "SKU-2", date: "2026-12-15", reviewText: "Ulasan layanan gagal", rating: 4 },
  ]);
  const { post, state, fetchCalls } = loadUploadRoute({
    fetchImpl: async () => new Response(JSON.stringify({ detail: "unavailable" }), { status: 503 }),
  });

  const response = await post(makeUploadRequest({ csv }));
  const body = JSON.parse(JSON.stringify(response.body));

  assert.equal(response.status, 200);
  assert.equal(body.dataset.status, "PROCESSED");
  assert.equal(body.success, 1);
  assert.equal(body.skipped, 0);
  assert.deepEqual(body.sentimentAnalysis, {
    analyzedByAi: 0,
    fallbackNeutral: 1,
    fallbackByReason: { service_rejected: 1 },
  });
  assert.deepEqual(fetchCalls, ["Ulasan layanan gagal"]);
  const batch = [...state.batches.values()][0];
  assert.equal(batch.acceptedCount, 1);
  assert.equal(batch.rejectedCount, 0);
  assert.equal(batch.status, "COMPLETED");
  assert.deepEqual(batch.sentimentSummary, {
    attempted: 1,
    analyzedByAi: 0,
    fallbackNeutral: 1,
    fallbackByReason: { service_rejected: 1 },
  });
  assert.equal(state.reviews.length, 1);
  assert.equal(state.reviews[0].sentiment, null);
});

test("actual upload route does not swallow generic sentiment errors as SentimentInputError", async () => {
  const csv = reviewCsv([
    { product: "Madu Hutan", productId: "SKU-3", date: "2026-12-15", reviewText: "Ulasan error umum", rating: 4 },
  ]);
  const { post, state, fetchCalls } = loadUploadRoute({
    onAnalyze: async () => {
      throw new Error("service boom");
    },
  });

  const response = await post(makeUploadRequest({ csv }));
  const body = JSON.parse(JSON.stringify(response.body));

  assert.equal(response.status, 202);
  assert.equal(body.failedBatch.category, "unexpected");
  assert.equal(fetchCalls.length, 0);
  assert.equal(state.reviews.length, 0);
  const batch = [...state.batches.values()][0];
  assert.equal(batch.status, "FAILED");
  assert.equal(batch.acceptedCount, 0);
  assert.equal(batch.rejectedCount, 0);
});

test("actual upload route handles defensive SentimentInputError per record while persisting sibling row in the same chunk", async () => {
  const csv = reviewCsv([
    { product: "Sepatu", productId: "SKU-4", date: "2026-12-15", reviewText: "DEFENSIVE_TRIGGER", rating: 5 },
    { product: "Sepatu", productId: "SKU-4", date: "2026-12-15", reviewText: "Ulasan normal", rating: 5 },
  ]);
  const { post, state, fetchCalls } = loadUploadRoute({
    onAnalyze: async ({ text }) => {
      if (text === "DEFENSIVE_TRIGGER") {
        throw new internalSentiment.SentimentInputError(
          "SENTIMENT_INPUT_TEXT_EMPTY",
          "Simulated defensive input error",
          400,
        );
      }
      return undefined;
    },
  });

  const response = await post(makeUploadRequest({ csv }));
  const body = JSON.parse(JSON.stringify(response.body));

  assert.equal(response.status, 200);
  assert.equal(body.dataset.status, "PARTIAL");
  assert.equal(body.success, 1);
  assert.equal(body.skipped, 1);
  assert.deepEqual(body.sentimentAnalysis, {
    analyzedByAi: 1,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(body.sentimentAnalysisAttempts, {
    total: 1,
    analyzedByAi: 1,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(fetchCalls, ["Ulasan normal"]);
  const batch = [...state.batches.values()][0];
  assert.equal(batch.recordCount, 2);
  assert.equal(batch.acceptedCount, 1);
  assert.equal(batch.rejectedCount, 1);
  assert.equal(batch.acceptedCount + batch.rejectedCount, batch.recordCount);
  assert.equal(batch.status, "COMPLETED");
  assert.deepEqual(batch.sentimentSummary, {
    attempted: 1,
    analyzedByAi: 1,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  const dataset = state.dataset.get(UPLOAD_ID);
  assert.equal(dataset.rowsAccepted, 1);
  assert.equal(dataset.rowsRejected, 1);
  assert.deepEqual(
    state.reviews.map((review) => [review.reviewText, review.sentiment]),
    [["Ulasan normal", "positive"]],
  );
});

test("actual upload route reconstructs durable sentiment stats across resume without double counting", async () => {
  const rows = Array.from({ length: 51 }, (_, index) => ({
    product: "Produk Batch",
    productId: "SKU-BATCH",
    date: "2026-12-15",
    reviewText: index === 50 ? "BATCH_TWO_ROW" : `Ulasan batch ${index}`,
    rating: 5,
  }));
  const csv = reviewCsv(rows);
  const control = { failBatchTwo: true };
  const { post, state, fetchCalls } = loadUploadRoute({
    onAnalyze: async ({ text }) => {
      if (control.failBatchTwo && text === "BATCH_TWO_ROW") {
        throw new Error("batch two unavailable");
      }
    },
  });

  const first = await post(makeUploadRequest({ csv }));
  const firstBody = JSON.parse(JSON.stringify(first.body));
  assert.equal(first.status, 202);
  assert.equal(firstBody.failedBatch.batchNumber, 1);
  const batchesAfterFirst = [...state.batches.values()].sort((a, b) => a.batchNumber - b.batchNumber);
  assert.equal(batchesAfterFirst[0].status, "COMPLETED");
  assert.equal(batchesAfterFirst[1].status, "FAILED");
  assert.deepEqual(batchesAfterFirst[0].sentimentSummary, {
    attempted: 50,
    analyzedByAi: 50,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.equal(batchesAfterFirst[1].sentimentSummary, null);
  assert.equal(state.reviews.length, 50);
  const firstBatchAttempts = batchesAfterFirst[0].attemptCount;

  control.failBatchTwo = false;
  const second = await post(makeUploadRequest({ csv }));
  const secondBody = JSON.parse(JSON.stringify(second.body));
  assert.equal(second.status, 200);
  assert.equal(secondBody.dataset.status, "PROCESSED");
  assert.equal(secondBody.success, 51);
  assert.equal(secondBody.skipped, 0);
  assert.deepEqual(secondBody.sentimentAnalysis, {
    analyzedByAi: 51,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(secondBody.sentimentAnalysisAttempts, {
    total: 51,
    analyzedByAi: 51,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.equal(secondBody.reviewPersistence.created, 51);
  assert.equal(state.reviews.length, 51);
  const batchesAfterSecond = [...state.batches.values()].sort((a, b) => a.batchNumber - b.batchNumber);
  assert.equal(batchesAfterSecond[0].attemptCount, firstBatchAttempts);
  assert.equal(batchesAfterSecond[0].status, "COMPLETED");
  assert.equal(batchesAfterSecond[1].status, "COMPLETED");
  assert.deepEqual(batchesAfterSecond[1].sentimentSummary, {
    attempted: 1,
    analyzedByAi: 1,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.equal(fetchCalls.length, 51);
});

test("actual upload route returns durable sentiment stats on early COMPLETED retry", async () => {
  const csv = reviewCsv([
    { product: "Kopi", productId: "SKU-EARLY", date: "2026-12-15", reviewText: "Ulasan selesai", rating: 5 },
  ]);
  const { post, state } = loadUploadRoute();

  const first = await post(makeUploadRequest({ csv }));
  assert.equal(first.status, 200);
  const firstBody = JSON.parse(JSON.stringify(first.body));
  assert.equal(state.reviews.length, 1);

  const replay = await post(makeUploadRequest({ csv }));
  const replayBody = JSON.parse(JSON.stringify(replay.body));
  assert.equal(replay.status, 200);
  assert.equal(replayBody.existing, true);
  assert.deepEqual(replayBody.sentimentAnalysis, firstBody.sentimentAnalysis);
  assert.deepEqual(replayBody.sentimentAnalysisAttempts, firstBody.sentimentAnalysisAttempts);
  assert.deepEqual(replayBody.sentimentAnalysisPersistence, firstBody.sentimentAnalysisPersistence);
  assert.equal(state.reviews.length, 1);
});

test("actual upload route treats legacy COMPLETED batch with null sentimentSummary as zero", async () => {
  const csv = reviewCsv([
    { product: "Teh", productId: "SKU-LEGACY", date: "2026-12-15", reviewText: "Ulasan legacy", rating: 4 },
  ]);
  const { post, state } = loadUploadRoute();
  const first = await post(makeUploadRequest({ csv }));
  assert.equal(first.status, 200);
  for (const batch of state.batches.values()) batch.sentimentSummary = null;

  const replay = await post(makeUploadRequest({ csv }));
  const replayBody = JSON.parse(JSON.stringify(replay.body));
  assert.equal(replay.status, 200);
  assert.equal(replayBody.existing, true);
  assert.deepEqual(replayBody.sentimentAnalysis, {
    analyzedByAi: 0,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(replayBody.sentimentAnalysisAttempts, {
    total: 0,
    analyzedByAi: 0,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(replayBody.sentimentAnalysisPersistence, {
    attempted: 0,
    created: 1,
    matched: 0,
    persistedOrMatched: 1,
    failed: 0,
    duplicateSkipped: 0,
  });
});

test("actual upload route keeps SALES-only behavior and durable sentiment stats at zero", async () => {
  const csv = [
    "product,productId,date,quantity",
    "\"Produk Sales\",SKU-SALES,2026-12-15,12",
  ].join("\n");
  const { post, state, sentimentCalls } = loadUploadRoute();

  const response = await post(makeUploadRequest({ csv, datasetType: "SALES" }));
  const body = JSON.parse(JSON.stringify(response.body));

  assert.equal(response.status, 200);
  assert.equal(body.dataset.status, "PROCESSED");
  assert.equal(body.success, 1);
  assert.equal(body.skipped, 0);
  assert.equal(sentimentCalls.length, 0);
  assert.equal(state.reviews.length, 0);
  assert.equal(state.sales.size, 1);
  assert.equal([...state.products.values()][0].name, "Produk Sales");
  assert.deepEqual(body.sentimentAnalysis, {
    analyzedByAi: 0,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(body.sentimentAnalysisAttempts, {
    total: 0,
    analyzedByAi: 0,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
  assert.deepEqual(body.sentimentAnalysisPersistence, {
    attempted: 0,
    created: 0,
    matched: 0,
    persistedOrMatched: 0,
    failed: 0,
    duplicateSkipped: 0,
  });
  const batch = [...state.batches.values()][0];
  assert.equal(batch.status, "COMPLETED");
  assert.equal(batch.sentimentSummary, null);
});

test("actual upload route enqueues durable SALES stages without synchronous forecast/insight calls", async () => {
  const csv = [
    "product,productId,date,quantity",
    "\"Produk Forecast\",SKU-FORECAST,2026-12-15,12",
  ].join("\n");
  const { post, state, internalServiceRequests, enqueueSalesCalls } = loadUploadRoute();
  const response = await post(makeUploadRequest({ csv, datasetType: "SALES" }));
  const body = JSON.parse(JSON.stringify(response.body));
  assert.equal(response.status, 200);
  assert.equal(internalServiceRequests.length, 0, "upload must not wait for Forecast/Insight HTTP");
  assert.equal(enqueueSalesCalls.length, 1);
  assert.equal(enqueueSalesCalls[0].uploadRunId, [...state.uploadRuns.keys()][0]);
  assert.equal(enqueueSalesCalls[0].ownerUserId, "user-1");
  assert.equal(enqueueSalesCalls[0].productIds.length, 1);
  assert.equal(enqueueSalesCalls[0].productIds[0], body.downstreamStages[0].productId);
  assert.deepEqual(
    body.downstreamStages.map((stage) => [stage.stageType, stage.frequency, stage.status]),
    [
      ["FORECAST", "D", "PENDING"],
      ["FORECAST", "W", "PENDING"],
      ["INSIGHT", "D", "PENDING"],
    ],
  );
  assert.equal(body.dataset.status, "PROCESSED");
  assert.equal(body.aiPipeline.status, "queued");
  assert.equal(body.aiPipeline.total, 1);
  assert.deepEqual(
    [body.aiPipeline.results[0].daily, body.aiPipeline.results[0].weekly, body.aiPipeline.results[0].insight],
    ["queued", "queued", "queued"],
  );
  assert.equal(body.aiPipeline.forecastDailySuccess, 0);
  assert.equal(body.aiPipeline.insightSuccess, 0);
});

test("resume finalization with all batches COMPLETED still enqueues SALES durable stages", async () => {
  const { createHash } = await import("node:crypto");
  const csv = [
    "product,productId,date,quantity",
    "\"Produk Resume\",SKU-RESUME,2026-12-15,7",
  ].join("\n");
  const checksum = createHash("sha256").update(Buffer.from(csv, "utf8")).digest("hex");
  const now = new Date();
  const seed = {
    dataset: [{
      id: UPLOAD_ID, ownerUserId: "user-1", type: "SALES", source: "sales.csv",
      sourceSystem: "CSV_UPLOAD", displayName: "sales.csv", checksum,
      status: "PROCESSING", schemaVersion: "mf02-v1", rowsAccepted: 0, rowsRejected: 0,
      createdAt: now, updatedAt: now,
    }],
    uploadRuns: [{
      id: "run-1", uploadAttemptId: UPLOAD_ID, datasetId: UPLOAD_ID, ownerUserId: "user-1",
      checksum, datasetType: "SALES", expectedBatchCount: 1, expectedRecordCount: 1,
      preRejectedCount: 0, status: "PROCESSING", createdAt: now, updatedAt: now, completedAt: null,
    }],
    batches: [{
      id: "batch-1", uploadRunId: "run-1", ownerUserId: "user-1", batchNumber: 0,
      sourceRecordStart: 2, sourceRecordEndExclusive: 3, recordCount: 1, status: "COMPLETED",
      attemptCount: 1, acceptedCount: 1, rejectedCount: 0, reviewCreatedCount: 0,
      reviewMatchedCount: 0, sentimentSummary: null, workerToken: null, leaseExpiresAt: null,
      heartbeatAt: null, startedAt: now, completedAt: now, errorCategory: null,
      createdAt: now, updatedAt: now,
    }],
    products: [{
      id: "product-1", userId: "user-1", datasetId: UPLOAD_ID,
      externalProductKey: "SKU-RESUME", name: "Produk Resume", category: null,
    }],
  };
  const { post, internalServiceRequests, enqueueSalesCalls } = loadUploadRoute({ seed });
  const response = await post(makeUploadRequest({ csv, datasetType: "SALES" }));
  const body = JSON.parse(JSON.stringify(response.body));
  assert.equal(response.status, 200);
  assert.equal(body.dataset.status, "PROCESSED");
  assert.equal(internalServiceRequests.length, 0);
  assert.equal(enqueueSalesCalls.length, 1);
  assert.equal(enqueueSalesCalls[0].uploadRunId, "run-1");
  assert.deepEqual(enqueueSalesCalls[0].productIds, ["product-1"]);
  assert.equal(body.aiPipeline.status, "queued");
  assert.equal(body.downstreamStages.length, 3);
});

test("REVIEW finalization still enqueues Keyword Summary stages without SALES stages", async () => {
  const csv = reviewCsv([
    { product: "Produk Keyword", productId: "SKU-KW", date: "2026-12-15", reviewText: "Ulasan keyword", rating: 5 },
  ]);
  const { post, enqueueKeywordCalls, enqueueSalesCalls, internalServiceRequests } = loadUploadRoute({
    enqueueKeywordSummaryStages: async (_tx, args) =>
      (args.productIds ?? []).map((productId) => ({
        id: `keyword-${productId}`,
        subjectProductId: productId,
      })),
    processNextKeywordSummaryStage: async () => ({ status: "success" }),
  });
  const response = await post(makeUploadRequest({ csv }));
  const body = JSON.parse(JSON.stringify(response.body));
  assert.equal(response.status, 200);
  assert.equal(enqueueKeywordCalls.length, 1);
  assert.equal(enqueueKeywordCalls[0].ownerUserId, "user-1");
  assert.equal(enqueueKeywordCalls[0].productIds.length, 1);
  assert.equal(enqueueSalesCalls.length, 0);
  assert.equal(internalServiceRequests.length, 0);
  assert.equal(body.keywordPipeline.status, "success");
  assert.equal(body.downstreamStages.length, 0);
});

test("SALES upload stores optional dataThroughDate and rejects invalid or pre-transaction values", async () => {
  const latest = dateOnlyOffset(-2);
  const coverage = dateOnlyOffset(-1);
  const csv = [
    "product,productId,date,quantity",
    `"Produk Coverage",SKU-COVERAGE,${latest},12`,
  ].join("\n");

  const valid = loadUploadRoute();
  const validResponse = await valid.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: "00000000-0000-4000-8000-000000000011",
    dataThroughDate: coverage,
  }));
  assert.equal(validResponse.status, 200);
  const stored = [...valid.state.dataset.values()][0];
  assert.equal(new Date(stored.dataThroughDate).toISOString().slice(0, 10), coverage);
  assert.equal(stored.sourceMetadata.dataThroughDateProvenance, "operational_upload");
  assert.equal(validResponse.body.dataset.dataThroughDate, coverage);

  for (const [label, dataThroughDate, expectedCode] of [
    ["invalid-format", "2026/12/19", "DATA_THROUGH_DATE_INVALID"],
    ["before-latest", dateOnlyOffset(-3), "DATA_THROUGH_DATE_BEFORE_LATEST_TRANSACTION"],
  ]) {
    const invalid = loadUploadRoute();
    const response = await invalid.post(makeUploadRequest({
      csv,
      datasetType: "SALES",
      uploadId: "00000000-0000-4000-8000-000000000012",
      dataThroughDate,
    }));
    assert.equal(response.status, 400, label);
    assert.equal(response.body.code, expectedCode, label);
    assert.equal(invalid.state.dataset.size, 0, label);
  }
});

test("future dataThroughDate requires explicit internal authorization and records historical provenance", async () => {
  const latest = dateOnlyOffset(-2);
  const future = dateOnlyOffset(2);
  const csv = [
    "product,productId,date,quantity",
    `"Produk Historis",SKU-HISTORIS,${latest},8`,
  ].join("\n");

  const unauthorized = loadUploadRoute();
  const rejected = await unauthorized.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: "00000000-0000-4000-8000-000000000013",
    dataThroughDate: future,
  }));
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.code, "HISTORICAL_IMPORT_UNAUTHORIZED");
  assert.equal(unauthorized.state.dataset.size, 0);

  const wrongSecret = loadUploadRoute();
  const rejectedWrongSecret = await wrongSecret.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: "00000000-0000-4000-8000-000000000020",
    dataThroughDate: future,
    headers: { "x-internal-api-secret": "wrong-secret" },
  }));
  assert.equal(rejectedWrongSecret.status, 403);
  assert.equal(rejectedWrongSecret.body.code, "HISTORICAL_IMPORT_UNAUTHORIZED");
  assert.equal(wrongSecret.state.dataset.size, 0);

  const authorized = loadUploadRoute();
  const accepted = await authorized.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: "00000000-0000-4000-8000-000000000014",
    dataThroughDate: future,
    headers: { "x-internal-api-secret": "test-only-secret" },
  }));
  assert.equal(accepted.status, 200);
  const stored = [...authorized.state.dataset.values()][0];
  assert.equal(new Date(stored.dataThroughDate).toISOString().slice(0, 10), future);
  assert.equal(stored.sourceMetadata.dataThroughDateProvenance, "historical_import");
});

test("retry uploadId rejects mismatched dataThroughDate including NULL vs non-NULL", async () => {
  const latest = dateOnlyOffset(-2);
  const coverage = dateOnlyOffset(-1);
  const csv = [
    "product,productId,date,quantity",
    `"Produk Retry",SKU-RETRY,${latest},5`,
  ].join("\n");

  const withWatermark = loadUploadRoute();
  const uploadId = "00000000-0000-4000-8000-000000000015";
  const first = await withWatermark.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId,
    dataThroughDate: coverage,
  }));
  assert.equal(first.status, 200);
  const same = await withWatermark.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId,
    dataThroughDate: coverage,
  }));
  assert.equal(same.status, 200);
  assert.equal(same.body.existing, true);
  const different = await withWatermark.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId,
    dataThroughDate: dateOnlyOffset(0),
  }));
  assert.equal(different.status, 409);
  assert.equal(different.body.code, "UPLOAD_PLAN_WATERMARK_MISMATCH");
  const omitted = await withWatermark.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId,
  }));
  assert.equal(omitted.status, 409);
  assert.equal(omitted.body.code, "UPLOAD_PLAN_WATERMARK_MISMATCH");

  const withoutWatermark = loadUploadRoute();
  const nullUploadId = "00000000-0000-4000-8000-000000000016";
  const firstNull = await withoutWatermark.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: nullUploadId,
  }));
  assert.equal(firstNull.status, 200);
  const addedLater = await withoutWatermark.post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: nullUploadId,
    dataThroughDate: coverage,
  }));
  assert.equal(addedLater.status, 409);
  assert.equal(addedLater.body.code, "UPLOAD_PLAN_WATERMARK_MISMATCH");
});

test("new uploadId creates a new Dataset watermark and REVIEW upload is unaffected", async () => {
  const latest = dateOnlyOffset(-2);
  const coverage = dateOnlyOffset(-1);
  const csv = [
    "product,productId,date,quantity",
    `"Produk Baru",SKU-NEW,${latest},5`,
  ].join("\n");
  const { post, state } = loadUploadRoute();
  const first = await post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: "00000000-0000-4000-8000-000000000017",
    dataThroughDate: coverage,
  }));
  const second = await post(makeUploadRequest({
    csv,
    datasetType: "SALES",
    uploadId: "00000000-0000-4000-8000-000000000018",
    dataThroughDate: null,
  }));
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(state.dataset.size, 2);
  assert.equal(first.body.dataset.dataThroughDate, coverage);
  assert.equal(second.body.dataset.dataThroughDate, null);

  const review = loadUploadRoute();
  const reviewResponse = await review.post(makeUploadRequest({
    csv: reviewCsv([
      { product: "Produk Review", productId: "SKU-REV", date: latest, reviewText: "Bagus sekali", rating: 5 },
    ]),
    datasetType: "REVIEW",
    uploadId: "00000000-0000-4000-8000-000000000019",
    dataThroughDate: dateOnlyOffset(1),
  }));
  assert.equal(reviewResponse.status, 200);
  const reviewDataset = [...review.state.dataset.values()][0];
  assert.equal(reviewDataset.dataThroughDate ?? null, null);
});

test("actual upload route keyword request uses the shared URL resolver and keeps the internal secret", async () => {
  const cases = [
    [{ AI_SERVICE_URL: "https://ai.example.test" }, "https://ai.example.test"],
    [{ AI_SERVICE_URL: "", NEXT_PUBLIC_API_BASE_URL: "http://localhost:9000" }, "http://localhost:9000"],
    [{}, "http://127.0.0.1:8000"],
  ];
  for (const [env, expectedUrl] of cases) {
    const csv = reviewCsv([
      { product: "Produk Keyword", productId: "SKU-KW", date: "2026-12-15", reviewText: "Ulasan keyword", rating: 5 },
    ]);
    const { post, internalServiceRequests } = loadUploadRoute({
      env,
      enqueueKeywordSummaryStages: async () => [
        { id: "stage-1", subjectProductId: "product-1" },
      ],
      processNextKeywordSummaryStage: async ({ requestKeywordSummary }) => {
        await requestKeywordSummary({
          stageId: "stage-1",
          retryCycle: 1,
          attemptNumber: 1,
          workerToken: "worker-1",
          inputFingerprint: "fp-1",
          productId: "product-1",
          signal: new AbortController().signal,
        });
        return { status: "success", productId: "product-1" };
      },
    });
    const response = await post(makeUploadRequest({ csv }));
    const body = JSON.parse(JSON.stringify(response.body));
    assert.equal(response.status, 200);
    assert.equal(internalServiceRequests.length, 1);
    const request = internalServiceRequests[0];
    assert.equal(request.serviceUrl, expectedUrl);
    assert.equal(request.secret, "test-only-secret");
    assert.equal(request.path, "/update-keyword-summary/product-1");
    assert.equal(request.method, "POST");
    assert.equal(request.timeoutMs, 120000);
    assert.deepEqual(JSON.parse(request.body), {
      input_fingerprint: "fp-1",
      stage_id: "stage-1",
      retry_cycle: 1,
      attempt_number: 1,
      worker_token: "worker-1",
    });
    assert.equal(body.keywordPipeline.status, "success");
  }
});
