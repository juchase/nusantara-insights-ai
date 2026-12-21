import assert from "node:assert/strict";
import test from "node:test";

import {
  classifySalesStageFailure,
  enqueueSalesDownstreamStages,
  getForecastStagePayload,
  getInsightStagePayload,
  processNextForecastStage,
  processNextInsightStage,
  salesStageInputFingerprint,
  salesStageTaskKey,
} from "../../lib/sales-downstream-stage.mjs";
import {
  claimDatasetProcessingStage,
  completeDatasetProcessingStage,
  failDatasetProcessingStage,
  recoverExpiredDatasetProcessingStages,
} from "../../lib/dataset-processing-stage-worker.mjs";
import { runKeywordSummaryWorker } from "../../lib/keyword-summary-worker-runtime.mjs";

function validatedMapping(overrides = {}) {
  const mapping = {
    id: "mapping-1",
    ownerUserId: "owner-1",
    salesProductId: "product-1",
    salesDatasetId: "sales-ds",
    reviewProductId: "review-product-1",
    reviewDatasetId: "review-ds",
    status: "VALIDATED",
    version: 2,
    lastValidatedAt: new Date("2026-12-15T23:59:04.435Z"),
    lastValidatedByUserId: "owner-1",
    salesProduct: {
      id: "product-1",
      userId: "owner-1",
      datasetId: "sales-ds",
      dataset: {
        id: "sales-ds",
        ownerUserId: "owner-1",
        type: "SALES",
        status: "PROCESSED",
      },
    },
    reviewProduct: {
      id: "review-product-1",
      userId: "owner-1",
      datasetId: "review-ds",
      dataset: {
        id: "review-ds",
        ownerUserId: "owner-1",
        type: "REVIEW",
        status: "PROCESSED",
      },
    },
  };
  return {
    ...mapping,
    ...overrides,
    salesProduct: {
      ...mapping.salesProduct,
      ...(overrides.salesProduct ?? {}),
    },
    reviewProduct: {
      ...mapping.reviewProduct,
      ...(overrides.reviewProduct ?? {}),
    },
  };
}

function createSalesStagePrisma({
  now = new Date(Date.now() + 60_000),
  runStatus = "COMPLETED",
  mappings = [],
  raceWinnerOnCreateMany = false,
} = {}) {
  const state = {
    now: new Date(now),
    run: {
      id: "run-1",
      uploadAttemptId: "upload-1",
      datasetId: "sales-ds",
      ownerUserId: "owner-1",
      checksum: "checksum-1",
      datasetType: "SALES",
      status: runStatus,
      expectedBatchCount: 1,
      expectedRecordCount: 1,
      preRejectedCount: 0,
    },
    dataset: {
      id: "sales-ds",
      ownerUserId: "owner-1",
      type: "SALES",
      checksum: "checksum-1",
    },
    products: [
      {
        id: "product-1",
        userId: "owner-1",
        datasetId: "sales-ds",
        name: "Produk A",
      },
    ],
    mappings: structuredClone(mappings),
    stages: new Map(),
    attempts: [],
    retryRequests: [],
    committedForecastAttemptIds: new Set(),
  };

  const clone = (value) => structuredClone(value);
  const matchesWhere = (record, where = {}) =>
    Object.entries(where).every(([key, value]) => {
      if (key === "attempts") {
        return state.attempts.some(
          (attempt) =>
            Object.entries(value.some ?? {}).every(
              ([field, expected]) => attempt[field] === expected,
            ) && attempt.stageId === record.id,
        );
      }
      if (value === null) return record[key] === null;
      return record[key] === value;
    });

  const stageById = (id) => state.stages.get(id);
  const findStageByTaskKey = (taskKey) =>
    [...state.stages.values()].find((stage) => stage.taskKey === taskKey) ??
    null;

  const delegates = {
    datasetUploadRun: {
      async findFirst({ where }) {
        if (!state.run) return null;
        if (where.id !== undefined && where.id !== state.run.id) return null;
        if (
          where.ownerUserId !== undefined &&
          where.ownerUserId !== state.run.ownerUserId
        )
          return null;
        return { ...clone(state.run), dataset: clone(state.dataset) };
      },
    },
    product: {
      async findMany({ where }) {
        return state.products
          .filter(
            (product) =>
              (where.datasetId === undefined ||
                product.datasetId === where.datasetId) &&
              (where.userId === undefined || product.userId === where.userId) &&
              (!where.id?.in || where.id.in.includes(product.id)),
          )
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(clone);
      },
    },
    productMapping: {
      async findMany({ where }) {
        return state.mappings
          .filter(
            (mapping) =>
              (where.salesProductId === undefined ||
                mapping.salesProductId === where.salesProductId) &&
              (where.ownerUserId === undefined ||
                mapping.ownerUserId === where.ownerUserId) &&
              (where.status === undefined || mapping.status === where.status) &&
              (where.lastValidatedAt === undefined ||
                mapping.lastValidatedAt != null) &&
              (where.lastValidatedByUserId === undefined ||
                mapping.lastValidatedByUserId != null),
          )
          .slice(0, 3)
          .map(clone);
      },
    },
    datasetProcessingStage: {
      async findUnique({ where }) {
        const stage =
          where.taskKey !== undefined
            ? findStageByTaskKey(where.taskKey)
            : stageById(where.id);
        return stage ? clone(stage) : null;
      },
      async findFirst({ where }) {
        const stage = [...state.stages.values()].find((candidate) =>
          matchesWhere(candidate, where),
        );
        if (!stage) return null;
        const product = state.products.find(
          (item) => item.id === stage.subjectProductId,
        );
        return {
          ...clone(stage),
          uploadRun: { ...clone(state.run), dataset: clone(state.dataset) },
          subjectProduct: product
            ? { ...clone(product), dataset: clone(state.dataset) }
            : null,
          attempts: state.attempts
            .filter(
              (attempt) =>
                attempt.stageId === stage.id &&
                attempt.retryCycle === stage.retryCycle &&
                attempt.attemptNumber === stage.attemptCount &&
                attempt.workerToken === stage.workerToken &&
                attempt.status === "RUNNING",
            )
            .map((attempt) => ({ id: attempt.id })),
        };
      },
      async createMany({ data, skipDuplicates }) {
        let count = 0;
        if (raceWinnerOnCreateMany) {
          raceWinnerOnCreateMany = false;
          const winnerData = data[0];
          const id = "stage-concurrent-winner";
          state.stages.set(id, {
            id,
            ...clone(winnerData),
            errorCategory: null,
            createdAt: clone(state.now),
            updatedAt: clone(state.now),
          });
        }
        for (const item of data) {
          if (findStageByTaskKey(item.taskKey)) {
            if (skipDuplicates) continue;
            const error = new Error("duplicate task key");
            error.code = "P2002";
            throw error;
          }
          const id = `stage-${state.stages.size + 1}`;
          const stage = {
            id,
            ...clone(item),
            errorCategory: null,
            createdAt: clone(state.now),
            updatedAt: clone(state.now),
          };
          state.stages.set(id, stage);
          count += 1;
        }
        return { count };
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const stage of state.stages.values()) {
          if (!matchesWhere(stage, where)) continue;
          Object.assign(stage, clone(data));
          count += 1;
        }
        return { count };
      },
    },
    datasetProcessingStageAttempt: {
      async create({ data }) {
        const attempt = {
          id: `attempt-${state.attempts.length + 1}`,
          ...clone(data),
        };
        state.attempts.push(attempt);
        return clone(attempt);
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const attempt of state.attempts) {
          if (!matchesWhere(attempt, where)) continue;
          Object.assign(attempt, clone(data));
          count += 1;
        }
        return { count };
      },
    },
    prediction: {
      async count({ where }) {
        return state.committedForecastAttemptIds.has(where.successfulAttemptId)
          ? 1
          : 0;
      },
    },
    datasetProcessingStageRetryRequest: {
      async findUnique({ where }) {
        const key = where.stageId_retryCycle;
        return clone(
          state.retryRequests.find(
            (item) =>
              item.stageId === key.stageId &&
              item.retryCycle === key.retryCycle,
          ) ?? null,
        );
      },
    },
  };

  const tx = {
    ...delegates,
    async $queryRaw(strings, ...values) {
      const sql = strings.join("?");
      if (sql.includes('"maxAttempts" < 1')) return [];
      if (sql.includes('"skippedManualCycles"'))
        return [{ skippedManualCycles: 0 }];
      if (
        sql.includes('FROM "DatasetProcessingStageAttempt"') &&
        sql.includes("FOR UPDATE")
      ) {
        const [stageId, retryCycle, attemptNumber, workerToken] = values;
        return state.attempts
          .filter(
            (attempt) =>
              attempt.stageId === stageId &&
              attempt.retryCycle === retryCycle &&
              attempt.attemptNumber === attemptNumber &&
              attempt.workerToken === workerToken &&
              attempt.status === "RUNNING",
          )
          .map((attempt) => ({ id: attempt.id }));
      }
      if (
        sql.includes("FOR UPDATE SKIP LOCKED") &&
        sql.includes("'PENDING'::")
      ) {
        const stageTypeFilter = values[0] ?? null;
        const stageIdFilter = values[2] ?? null;
        const candidate = [...state.stages.values()]
          .filter(
            (stage) =>
              stage.status === "PENDING" &&
              stage.attemptCount < stage.maxAttempts &&
              stage.nextAttemptAt instanceof Date &&
              stage.nextAttemptAt <= state.now &&
              (!stageTypeFilter || stage.stageType === stageTypeFilter) &&
              (!stageIdFilter || stage.id === stageIdFilter) &&
              (stage.stageType !== "INSIGHT" ||
                [...state.stages.values()].some(
                  (forecast) =>
                    forecast.stageType === "FORECAST" &&
                    forecast.frequency === "D" &&
                    forecast.status === "COMPLETED" &&
                    forecast.uploadRunId === stage.uploadRunId &&
                    forecast.ownerUserId === stage.ownerUserId &&
                    forecast.subjectDatasetId === stage.subjectDatasetId &&
                    forecast.subjectProductId === stage.subjectProductId,
                )),
          )
          .sort(
            (a, b) =>
              a.nextAttemptAt - b.nextAttemptAt ||
              a.createdAt - b.createdAt ||
              a.id.localeCompare(b.id),
          )[0];
        return candidate ? [clone(candidate)] : [];
      }
      if (sql.includes("SKIP LOCKED") && sql.includes("'PROCESSING'::")) {
        const stageTypeFilter = values[0] ?? null;
        const scoped = values[2] === false ? values[3] : null;
        return [...state.stages.values()]
          .filter(
            (stage) =>
              stage.status === "PROCESSING" &&
              stage.leaseExpiresAt instanceof Date &&
              stage.leaseExpiresAt <= state.now &&
              (!stageTypeFilter || stage.stageType === stageTypeFilter) &&
              (!scoped || scoped.includes(stage.id)),
          )
          .map((stage) => ({
            ...clone(stage),
            attemptId:
              state.attempts.find(
                (attempt) =>
                  attempt.stageId === stage.id &&
                  attempt.retryCycle === stage.retryCycle &&
                  attempt.attemptNumber === stage.attemptCount &&
                  attempt.workerToken === stage.workerToken &&
                  attempt.status === "RUNNING",
              )?.id ?? null,
          }));
      }
      if (sql.includes('"dbNow"')) {
        const delay = values.find((value) => typeof value === "number") ?? null;
        return [
          {
            dbNow: clone(state.now),
            nextAttemptAt:
              delay === null ? null : new Date(state.now.getTime() + delay),
          },
        ];
      }
      if (
        sql.includes('FROM "DatasetProcessingStage"') &&
        sql.includes("FOR UPDATE")
      ) {
        const [stageId, retryCycle, workerToken] = values;
        const stage = stageById(stageId);
        return stage &&
          stage.status === "PROCESSING" &&
          stage.retryCycle === retryCycle &&
          stage.workerToken === workerToken &&
          stage.leaseExpiresAt instanceof Date &&
          stage.leaseExpiresAt > state.now
          ? [clone(stage)]
          : [];
      }
      return [];
    },
    async $executeRaw(strings, ...values) {
      const sql = strings.join("?");
      if (
        sql.includes('UPDATE "DatasetProcessingStage"') &&
        sql.includes('"attemptCount" = ?') &&
        sql.includes('SET "status"')
      ) {
        const [
          attemptCount,
          workerToken,
          leaseMs,
          id,
          retryCycle,
          previousAttemptCount,
        ] = values;
        const stage = stageById(id);
        if (
          !stage ||
          stage.status !== "PENDING" ||
          stage.retryCycle !== retryCycle ||
          stage.attemptCount !== previousAttemptCount ||
          !(stage.nextAttemptAt instanceof Date) ||
          stage.nextAttemptAt > state.now
        )
          return 0;
        Object.assign(stage, {
          status: "PROCESSING",
          attemptCount,
          workerToken,
          leaseExpiresAt: new Date(state.now.getTime() + leaseMs),
          heartbeatAt: clone(state.now),
          startedAt: stage.startedAt ?? clone(state.now),
          completedAt: null,
          nextAttemptAt: null,
          errorCategory: null,
          updatedAt: clone(state.now),
        });
        return 1;
      }
      if (
        sql.includes('UPDATE "DatasetProcessingStage"') &&
        sql.includes('SET "heartbeatAt"')
      ) {
        const [leaseMs, stageId, retryCycle, attemptCount, workerToken] =
          values;
        const stage = stageById(stageId);
        if (
          !stage ||
          stage.status !== "PROCESSING" ||
          stage.retryCycle !== retryCycle ||
          stage.attemptCount !== attemptCount ||
          stage.workerToken !== workerToken ||
          !(stage.leaseExpiresAt instanceof Date) ||
          stage.leaseExpiresAt <= state.now
        )
          return 0;
        Object.assign(stage, {
          heartbeatAt: clone(state.now),
          leaseExpiresAt: new Date(state.now.getTime() + leaseMs),
          updatedAt: clone(state.now),
        });
        return 1;
      }
      return 0;
    },
  };

  let transactionQueue = Promise.resolve();
  const prisma = {
    ...delegates,
    state,
    async $transaction(callback) {
      const run = transactionQueue.then(async () => {
        const snapshot = clone({
          stages: [...state.stages.entries()],
          attempts: state.attempts,
          retryRequests: state.retryRequests,
        });
        try {
          return await callback(tx);
        } catch (error) {
          state.stages = new Map(snapshot.stages);
          state.attempts = snapshot.attempts;
          state.retryRequests = snapshot.retryRequests;
          throw error;
        }
      });
      transactionQueue = run.catch(() => undefined);
      return run;
    },
    async $disconnect() {},
  };
  return { prisma, state };
}

test("SALES failure classifier distinguishes permanent input errors from transient dependency errors", () => {
  assert.deepEqual(
    classifySalesStageFailure({ request: { ok: false, category: "timeout" } }),
    {
      permanent: false,
      errorCategory: "dependency_unavailable",
      errorCode: "internal_timeout",
    },
  );
  assert.deepEqual(
    classifySalesStageFailure({
      request: { ok: false, category: "missing_secret" },
    }),
    {
      permanent: true,
      errorCategory: "invalid_input",
      errorCode: "internal_missing_secret",
    },
  );
  assert.deepEqual(classifySalesStageFailure({ httpStatus: 503 }), {
    permanent: false,
    errorCategory: "dependency_unavailable",
    errorCode: "http_503",
  });
  assert.deepEqual(classifySalesStageFailure({ httpStatus: 422 }), {
    permanent: true,
    errorCategory: "invalid_input",
    errorCode: "http_422",
  });
  assert.deepEqual(classifySalesStageFailure(), {
    permanent: false,
    errorCategory: "processing_error",
    errorCode: "sales_stage_processing_error",
  });
});

test("SALES stage enqueue creates deterministic FORECAST D/W and SALES_ONLY INSIGHT D stages", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
    productIds: ["product-1"],
  });
  assert.equal(stages.length, 3);
  assert.deepEqual(
    stages.map((stage) => [stage.stageType, stage.frequency, stage.status]),
    [
      ["FORECAST", "D", "PENDING"],
      ["FORECAST", "W", "PENDING"],
      ["INSIGHT", "D", "PENDING"],
    ],
  );
  const byType = Object.fromEntries(
    stages.map((stage) => [`${stage.stageType}:${stage.frequency}`, stage]),
  );
  assert.ok(byType["FORECAST:D"].nextAttemptAt instanceof Date);
  assert.ok(byType["FORECAST:W"].nextAttemptAt instanceof Date);
  assert.ok(
    byType["INSIGHT:D"].nextAttemptAt instanceof Date,
    "every PENDING stage needs nextAttemptAt",
  );
  assert.equal(byType["INSIGHT:D"].scope, "SALES_ONLY");
  assert.equal(byType["INSIGHT:D"].productMappingId, null);
  assert.equal(byType["INSIGHT:D"].mappingVersion, null);
  for (const stage of stages) {
    assert.equal(stage.uploadRunId, "run-1");
    assert.equal(stage.ownerUserId, "owner-1");
    assert.equal(stage.subjectDatasetId, "sales-ds");
    assert.equal(stage.subjectProductId, "product-1");
    assert.equal(stage.maxAttempts, 4);
    assert.equal(stage.processorVersion, "sales-downstream-v1");
    assert.equal(
      stage.inputFingerprint,
      salesStageInputFingerprint({
        uploadRunId: "run-1",
        productId: "product-1",
        stageType: stage.stageType,
        frequency: stage.frequency,
        checksum: "checksum-1",
        ...(stage.stageType === "INSIGHT"
          ? {
              scope: stage.scope,
              productMappingId: stage.productMappingId,
              mappingVersion: stage.mappingVersion,
            }
          : {}),
      }),
    );
    assert.equal(
      stage.taskKey,
      salesStageTaskKey({
        uploadRunId: "run-1",
        productId: "product-1",
        stageType: stage.stageType,
        frequency: stage.frequency,
        inputFingerprint: stage.inputFingerprint,
      }),
    );
  }
  assert.equal(state.stages.size, 3);
});

test("INSIGHT stage uses MAPPED_COMBINED with mapping id and version for one validated mapping", async () => {
  const mapping = validatedMapping({
    id: "57287b87-8cac-45bd-9372-9affe6aa23e3",
    version: 2,
  });
  const { prisma, state } = createSalesStagePrisma({ mappings: [mapping] });
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
    productIds: ["product-1"],
  });
  const insight = stages.find((stage) => stage.stageType === "INSIGHT");
  assert.equal(insight.scope, "MAPPED_COMBINED");
  assert.equal(insight.productMappingId, mapping.id);
  assert.equal(insight.mappingVersion, 2);
  assert.ok(insight.nextAttemptAt instanceof Date);
  assert.equal(
    stages.find((stage) => stage.stageType === "FORECAST").scope,
    null,
  );
  assert.equal(state.stages.get(insight.id).scope, "MAPPED_COMBINED");
});

test("mapping validated after SALES upload creates a distinct MAPPED_COMBINED Insight stage", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const initial = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
    productIds: ["product-1"],
  });
  const salesOnly = initial.find((stage) => stage.stageType === "INSIGHT");
  assert.equal(salesOnly.scope, "SALES_ONLY");

  state.mappings.push(
    validatedMapping({ id: "mapping-after-upload", version: 3 }),
  );
  const afterValidation = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
    productIds: ["product-1"],
  });
  const combined = afterValidation.find(
    (stage) => stage.stageType === "INSIGHT",
  );
  assert.equal(combined.scope, "MAPPED_COMBINED");
  assert.equal(combined.productMappingId, "mapping-after-upload");
  assert.equal(combined.mappingVersion, 3);
  assert.notEqual(combined.id, salesOnly.id);
  assert.equal(
    state.stages.size,
    4,
    "forecast stages reused and a mapping-specific Insight stage added",
  );
});

test("a queued SALES_ONLY stage is rejected after the product gains a validated mapping", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
    productIds: ["product-1"],
  });
  const dailyForecast = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  const salesOnlyInsight = stages.find(
    (stage) => stage.stageType === "INSIGHT",
  );
  state.stages.set(dailyForecast.id, {
    ...state.stages.get(dailyForecast.id),
    status: "COMPLETED",
  });
  state.mappings.push(
    validatedMapping({ id: "mapping-now-validated", version: 2 }),
  );

  let requestCalled = false;
  const result = await processNextInsightStage({
    prisma,
    stageId: salesOnlyInsight.id,
    requestInsight: async () => {
      requestCalled = true;
      return { ok: true, response: new Response("{}", { status: 200 }) };
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(requestCalled, false);
  assert.equal(state.stages.get(salesOnlyInsight.id).status, "FAILED");
});

test("ambiguous or inconsistent validated mapping fails closed before insert", async () => {
  const ambiguous = createSalesStagePrisma({
    mappings: [
      validatedMapping({ id: "mapping-1" }),
      validatedMapping({ id: "mapping-2" }),
    ],
  });
  await assert.rejects(
    enqueueSalesDownstreamStages(ambiguous.prisma, {
      uploadRunId: "run-1",
      ownerUserId: "owner-1",
      productIds: ["product-1"],
    }),
    /SALES_INSIGHT_MAPPING_AMBIGUOUS/,
  );
  assert.equal(ambiguous.state.stages.size, 0);

  const inconsistent = createSalesStagePrisma({
    mappings: [
      validatedMapping({
        salesProduct: { userId: "other-owner" },
      }),
    ],
  });
  await assert.rejects(
    enqueueSalesDownstreamStages(inconsistent.prisma, {
      uploadRunId: "run-1",
      ownerUserId: "owner-1",
      productIds: ["product-1"],
    }),
    /SALES_INSIGHT_MAPPING_INCONSISTENT/,
  );
  assert.equal(inconsistent.state.stages.size, 0);
});

test("claim query enforces Forecast Daily dependency for uploadRun, owner, dataset, product, frequency and status", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const source = readFileSync(
    fileURLToPath(
      new URL("../../lib/dataset-processing-stage-worker.mjs", import.meta.url),
    ),
    "utf8",
  );
  for (const pattern of [
    /f\."uploadRunId" = "DatasetProcessingStage"\."uploadRunId"/,
    /f\."ownerUserId" = "DatasetProcessingStage"\."ownerUserId"/,
    /f\."subjectDatasetId" = "DatasetProcessingStage"\."subjectDatasetId"/,
    /f\."subjectProductId" = "DatasetProcessingStage"\."subjectProductId"/,
    /f\."stageType" = 'FORECAST'::/,
  ]) {
    assert.match(source, pattern);
  }
  assert.match(source, /f\."frequency" = 'D'::"ForecastFrequency"/);
  assert.match(
    source,
    /f\."status" = 'COMPLETED'::"DatasetProcessingStageStatus"/,
  );
  const { readFileSync: readRoute } = await import("node:fs");
  const routeSource = readRoute(
    fileURLToPath(
      new URL("../../app/api/upload-dataset/route.ts", import.meta.url),
    ),
    "utf8",
  );
  assert.match(
    routeSource,
    /import \{ enqueueSalesDownstreamStages \} from "@\/lib\/sales-downstream-stage\.mjs"/,
  );
  assert.match(routeSource, /enqueueSalesDownstreamStages\(tx, \{/);
  assert.doesNotMatch(routeSource, /stageType:\s*"FORECAST"/);
  const mappingRouteSource = readRoute(
    fileURLToPath(
      new URL(
        "../../app/api/product-mappings/[mappingId]/route.ts",
        import.meta.url,
      ),
    ),
    "utf8",
  );
  assert.match(mappingRouteSource, /enqueueSalesDownstreamStages\(tx, \{/);
  assert.match(mappingRouteSource, /status === "VALIDATED"/);
  assert.match(mappingRouteSource, /datasetId_ownerUserId/);
});

test("concurrent taskKey winner is read safely without a transaction-aborting unique violation", async () => {
  const { prisma, state } = createSalesStagePrisma({
    raceWinnerOnCreateMany: true,
  });
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
    productIds: ["product-1"],
  });
  assert.equal(stages.length, 3);
  assert.equal(stages[0].id, "stage-concurrent-winner");
  assert.equal(state.stages.size, 3);
});

test("repeated SALES enqueue is idempotent and does not duplicate stages", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const first = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const second = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  assert.equal(state.stages.size, 3);
  assert.deepEqual(
    second.map((stage) => stage.id).sort(),
    first.map((stage) => stage.id).sort(),
  );
});

test("SALES enqueue rejects incomplete or non-SALES runs and out-of-scope products", async () => {
  const incomplete = createSalesStagePrisma({ runStatus: "PROCESSING" });
  assert.deepEqual(
    await enqueueSalesDownstreamStages(incomplete.prisma, {
      uploadRunId: "run-1",
      ownerUserId: "owner-1",
    }),
    [],
  );
  const { prisma } = createSalesStagePrisma();
  await assert.rejects(
    enqueueSalesDownstreamStages(prisma, {
      uploadRunId: "run-1",
      ownerUserId: "owner-1",
      productIds: ["missing-product"],
    }),
    /SALES_STAGE_PRODUCT_SCOPE_INVALID/,
  );
});

test("Daily Forecast success allows Insight claim; failed Daily blocks Insight claim", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const insight = stages.find((stage) => stage.stageType === "INSIGHT");
  assert.ok(insight.nextAttemptAt instanceof Date);
  assert.equal(
    await claimDatasetProcessingStage(prisma, { stageType: "INSIGHT" }),
    null,
    "Insight cannot be claimed before Daily Forecast completes",
  );

  const failure = await processNextForecastStage({
    prisma,
    stageId: stages.find(
      (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
    ).id,
    requestForecast: async () => ({ ok: false, category: "timeout" }),
  });
  assert.equal(failure.status, "failed");
  assert.equal(failure.errorCategory, "dependency_unavailable");
  assert.equal(failure.permanent, false);
  assert.equal(state.stages.get(insight.id).status, "PENDING");
  assert.ok(state.stages.get(insight.id).nextAttemptAt instanceof Date);
  assert.equal(
    await claimDatasetProcessingStage(prisma, { stageType: "INSIGHT" }),
    null,
  );

  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  state.stages.get(daily.id).nextAttemptAt = new Date(state.now.getTime() - 1);
  const dailySuccess = await processNextForecastStage({
    prisma,
    stageId: daily.id,
    requestForecast: async () => ({
      ok: true,
      response: new Response("{}", { status: 200 }),
    }),
  });
  assert.equal(dailySuccess.status, "success");
  const released = state.stages.get(insight.id);
  assert.equal(released.status, "PENDING");
  assert.ok(released.nextAttemptAt instanceof Date);

  const insightSuccess = await processNextInsightStage({
    prisma,
    stageId: insight.id,
    requestInsight: async (payload) => {
      assert.equal(payload.productId, "product-1");
      assert.equal(payload.frequency, "D");
      assert.equal(payload.scope, "SALES_ONLY");
      assert.equal(payload.productMappingId, null);
      return {
        ok: true,
        response: new Response(JSON.stringify({ summary: "ok" }), {
          status: 200,
        }),
      };
    },
  });
  assert.equal(insightSuccess.status, "success");
  assert.equal(state.stages.get(insight.id).status, "COMPLETED");
});

test("Weekly Forecast succeeds independently when Daily Forecast fails", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  const weekly = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "W",
  );
  const dailyResult = await processNextForecastStage({
    prisma,
    stageId: daily.id,
    requestForecast: async () => ({
      ok: true,
      response: new Response("{}", { status: 503 }),
    }),
  });
  assert.equal(dailyResult.status, "failed");
  assert.equal(dailyResult.errorCategory, "dependency_unavailable");
  const weeklyResult = await processNextForecastStage({
    prisma,
    stageId: weekly.id,
    requestForecast: async () => ({
      ok: true,
      response: new Response("{}", { status: 200 }),
    }),
  });
  assert.equal(weeklyResult.status, "success");
  assert.equal(state.stages.get(weekly.id).status, "COMPLETED");
  assert.equal(state.stages.get(daily.id).status, "PENDING");
});

test("Insight transient failure retries safely and stale workers cannot finalize a newer attempt", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  const insight = stages.find((stage) => stage.stageType === "INSIGHT");
  await processNextForecastStage({
    prisma,
    stageId: daily.id,
    requestForecast: async () => ({
      ok: true,
      response: new Response("{}", { status: 200 }),
    }),
  });

  const transient = await processNextInsightStage({
    prisma,
    stageId: insight.id,
    requestInsight: async () => ({ ok: false, category: "timeout" }),
  });
  assert.equal(transient.status, "failed");
  assert.equal(transient.permanent, false);
  assert.equal(state.stages.get(insight.id).status, "PENDING");
  assert.equal(state.stages.get(insight.id).attemptCount, 1);
  assert.equal(state.attempts.at(-1).status, "TRANSIENT_FAILED");
  assert.ok(state.stages.get(insight.id).nextAttemptAt > state.now);

  // Simulate another worker taking over after retry delay and the old claim
  // attempting to finalize again.
  state.stages.get(insight.id).nextAttemptAt = new Date(
    state.now.getTime() - 1,
  );
  const claim = await claimDatasetProcessingStage(prisma, {
    stageType: "INSIGHT",
    stageId: insight.id,
  });
  assert.equal(claim.attemptNumber, 2);
  await completeDatasetProcessingStage(prisma, claim);
  await assert.rejects(
    completeDatasetProcessingStage(prisma, {
      stageId: insight.id,
      retryCycle: 1,
      workerToken: "old-worker-token",
    }),
    /STAGE_CLAIM_LOST/,
  );
  await assert.rejects(
    failDatasetProcessingStage(prisma, {
      stageId: insight.id,
      retryCycle: 1,
      workerToken: "old-worker-token",
      errorCategory: "processing_error",
    }),
    /STAGE_CLAIM_LOST/,
  );
  assert.equal(state.stages.get(insight.id).status, "COMPLETED");
});

test("Forecast timeout after backend commit reconciles the committed attempt", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  const calls = [];
  const requestForecast = async (payload) => {
    calls.push({ productId: payload.productId, frequency: payload.frequency });
    // Simulate FastAPI committing Prediction + ForecastGeneration before the
    // HTTP response is lost. The worker can reconcile through the attempt FK.
    state.committedForecastAttemptIds.add(payload.attemptId);
    return { ok: false, category: "timeout" };
  };
  const result = await processNextForecastStage({
    prisma,
    stageId: daily.id,
    requestForecast,
  });
  assert.equal(result.status, "success");
  assert.equal(result.recoveredAfterBackendCommit, true);
  assert.equal(
    state.stages.size,
    3,
    "reconciliation must not enqueue another stage",
  );
  assert.equal(state.stages.get(daily.id).status, "COMPLETED");
  assert.equal(state.stages.get(daily.id).attemptCount, 1);
  assert.equal(state.attempts[0].status, "SUCCEEDED");
  assert.equal(calls.length, 1);
});

test("expired FORECAST lease reconciles a prediction committed before worker crash", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  const claim = await claimDatasetProcessingStage(prisma, {
    stageType: "FORECAST",
    stageId: daily.id,
  });
  const attempt = state.attempts.find((item) => item.stageId === daily.id);
  state.committedForecastAttemptIds.add(attempt.id);
  state.stages.get(daily.id).leaseExpiresAt = new Date(state.now.getTime() - 1);

  const result = await recoverExpiredDatasetProcessingStages(prisma, {
    stageType: "FORECAST",
    stageIds: [daily.id],
  });

  assert.equal(result.recoveredCount, 1);
  assert.equal(result.recovered[0].recoveredCommittedForecast, true);
  assert.equal(state.stages.get(daily.id).status, "COMPLETED");
  assert.equal(attempt.status, "SUCCEEDED");
  assert.equal(state.stages.get(daily.id).attemptCount, claim.attemptNumber);
});

test("expired FORECAST/INSIGHT leases are recovered after worker restart", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const forecast = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "W",
  );
  const claim = await claimDatasetProcessingStage(prisma, {
    stageType: "FORECAST",
    stageId: forecast.id,
  });
  state.stages.get(forecast.id).leaseExpiresAt = new Date(
    state.now.getTime() - 1,
  );
  const recovered = await recoverExpiredDatasetProcessingStages(prisma, {
    stageType: "FORECAST",
    stageIds: [forecast.id],
  });
  assert.equal(recovered.recoveredCount, 1);
  assert.equal(recovered.recovered[0].terminal, false);
  assert.equal(state.stages.get(forecast.id).status, "PENDING");
  assert.equal(state.stages.get(forecast.id).attemptCount, 1);
  assert.equal(
    state.attempts.find((item) => item.workerToken === claim.workerToken)
      .status,
    "TRANSIENT_FAILED",
  );
  assert.equal(
    state.attempts.find((item) => item.workerToken === claim.workerToken)
      .errorCategory,
    "lease_expired",
  );
});

test("concurrent workers cannot claim the same FORECAST stage", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const weekly = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "W",
  );
  const [first, second] = await Promise.all([
    claimDatasetProcessingStage(prisma, {
      stageType: "FORECAST",
      stageId: weekly.id,
    }),
    claimDatasetProcessingStage(prisma, {
      stageType: "FORECAST",
      stageId: weekly.id,
    }),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1);
  assert.equal(state.stages.get(weekly.id).attemptCount, 1);
});

test("stage payloads validate SALES ownership and completed upload scope", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const weekly = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "W",
  );
  const claim = await claimDatasetProcessingStage(prisma, {
    stageType: "FORECAST",
    stageId: weekly.id,
  });
  const payload = await getForecastStagePayload(prisma, claim);
  assert.equal(payload.productId, "product-1");
  assert.equal(payload.frequency, "W");
  assert.equal(payload.attemptId, state.attempts[0].id);
  const misplaced = { ...state.products[0], userId: "other-owner" };
  const original = state.products[0];
  state.products[0] = misplaced;
  assert.equal(await getForecastStagePayload(prisma, claim), null);
  const insightClaim = {
    stageId: stages.find((stage) => stage.stageType === "INSIGHT").id,
    retryCycle: 1,
    attemptNumber: 1,
    workerToken: "token",
  };
  state.products[0] = original;
  assert.equal(await getInsightStagePayload(prisma, insightClaim), null);
});

test("durable SALES stages survive upload process exit and are processed after worker restart", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  // At this point the upload/Next process may exit. The durable rows remain
  // PENDING in PostgreSQL; a fresh worker can process them with no HTTP upload.
  assert.equal(state.stages.size, 3);
  assert.deepEqual(
    stages.map((stage) => stage.status),
    ["PENDING", "PENDING", "PENDING"],
  );
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  const weekly = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "W",
  );
  const insight = stages.find((stage) => stage.stageType === "INSIGHT");
  assert.equal(
    (
      await processNextForecastStage({
        prisma,
        stageId: daily.id,
        requestForecast: async () => ({
          ok: true,
          response: new Response("{}", { status: 200 }),
        }),
      })
    ).status,
    "success",
  );
  assert.equal(
    (
      await processNextForecastStage({
        prisma,
        stageId: weekly.id,
        requestForecast: async () => ({
          ok: true,
          response: new Response("{}", { status: 200 }),
        }),
      })
    ).status,
    "success",
  );
  assert.equal(
    (
      await processNextInsightStage({
        prisma,
        stageId: insight.id,
        requestInsight: async () => ({
          ok: true,
          response: new Response("{}", { status: 200 }),
        }),
      })
    ).status,
    "success",
  );
  assert.ok(
    [...state.stages.values()].every((stage) => stage.status === "COMPLETED"),
  );
});

test("Insight replay after timeout reuses the same durable stage and request contract", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  const insight = stages.find((stage) => stage.stageType === "INSIGHT");
  await processNextForecastStage({
    prisma,
    stageId: daily.id,
    requestForecast: async () => ({
      ok: true,
      response: new Response("{}", { status: 200 }),
    }),
  });
  const calls = [];
  const requestInsight = async (payload) => {
    calls.push({ productId: payload.productId, frequency: payload.frequency });
    if (calls.length === 1) return { ok: false, category: "timeout" };
    return { ok: true, response: new Response("{}", { status: 200 }) };
  };
  const first = await processNextInsightStage({
    prisma,
    stageId: insight.id,
    requestInsight,
  });
  assert.equal(first.status, "failed");
  state.stages.get(insight.id).nextAttemptAt = new Date(
    state.now.getTime() - 1,
  );
  const second = await processNextInsightStage({
    prisma,
    stageId: insight.id,
    requestInsight,
  });
  assert.equal(second.status, "success");
  assert.equal(
    state.stages.size,
    3,
    "replay must not create another Insight stage",
  );
  assert.equal(state.stages.get(insight.id).attemptCount, 2);
  assert.deepEqual(calls, [
    { productId: "product-1", frequency: "D" },
    { productId: "product-1", frequency: "D" },
  ]);
  assert.match(
    (await import("node:fs")).readFileSync(
      new URL(
        "../../ai-service/app/services/canonical_insight_generator.py",
        import.meta.url,
      ),
      "utf8",
    ),
    /ON CONFLICT DO NOTHING/,
  );
});

test("worker runtime supports multiple stage types during recovery and polling", async () => {
  const { prisma } = createSalesStagePrisma();
  const recoveryTypes = [];
  let processed = 0;
  const controller = new AbortController();
  await runKeywordSummaryWorker({
    prisma,
    stageTypes: ["FORECAST", "INSIGHT"],
    pollIntervalMs: 100,
    signal: controller.signal,
    logger: { info() {}, warn() {}, error() {} },
    recoverExpired: async (_client, { stageType }) => {
      recoveryTypes.push(stageType);
      return { recoveredCount: 0 };
    },
    processNext: async () => {
      processed += 1;
      controller.abort();
      return { status: "idle" };
    },
  });
  assert.deepEqual(recoveryTypes, ["FORECAST", "INSIGHT"]);
  assert.equal(processed, 1);
  await assert.rejects(
    runKeywordSummaryWorker({
      prisma,
      stageTypes: ["INVALID"],
      recoverExpired: async () => ({ recoveredCount: 0 }),
      processNext: async () => ({ status: "idle" }),
    }),
    /KEYWORD_WORKER_STAGE_TYPES_INVALID/,
  );
});

test("worker runtime accepts reconciliation_pending and continues polling without finalizing", async () => {
  const { prisma } = createSalesStagePrisma();
  const controller = new AbortController();
  const recoveryTypes = [];
  let processed = 0;

  await runKeywordSummaryWorker({
    prisma,
    stageTypes: ["FORECAST"],
    pollIntervalMs: 100,
    signal: controller.signal,
    logger: { info() {}, warn() {}, error() {} },
    recoverExpired: async (_client, { stageType }) => {
      recoveryTypes.push(stageType);
      return { recoveredCount: 0 };
    },
    processNext: async () => {
      processed += 1;
      if (processed === 1) return { status: "reconciliation_pending" };
      controller.abort();
      return { status: "idle" };
    },
  });

  assert.equal(processed, 2);
  assert.deepEqual(recoveryTypes, ["FORECAST", "FORECAST"]);
});

test("worker entrypoint configures all durable stage types and preserves internal request contracts", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const source = readFileSync(
    fileURLToPath(
      new URL("../../script/keyword-summary-stage-worker.mjs", import.meta.url),
    ),
    "utf8",
  );
  assert.match(
    source,
    /stageTypes:\s*\["KEYWORD_SUMMARY", "FORECAST", "INSIGHT"\]/,
  );
  assert.match(
    source,
    /\/forecast\/v2\/\$\{encodeURIComponent\(productId\)\}\?frequency=\$\{frequency\}/,
  );
  assert.match(source, /stage_context:\s*\{/);
  assert.match(source, /stage_id:\s*stageId/);
  assert.match(source, /upload_run_id:\s*uploadRunId/);
  assert.match(source, /input_fingerprint:\s*inputFingerprint/);
  assert.match(source, /worker_token:\s*workerToken/);
  assert.match(
    source,
    /\/generate-insight\/\$\{encodeURIComponent\(productId\)\}/,
  );
  assert.match(source, /frequency:\s*"D"/);
  assert.match(source, /payload\.scope = "MAPPED_COMBINED"/);
  assert.match(source, /payload\.scope = "SALES_ONLY"/);
  assert.match(source, /x-internal-api-secret|secret:\s*internalApiSecret/);
});

test("Forecast reconciliation with zero committed predictions follows normal retry", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );

  prisma.prediction.count = async () => 0;

  const result = await processNextForecastStage({
    prisma,
    stageId: daily.id,
    requestForecast: async () => ({ ok: false, category: "timeout" }),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.errorCategory, "dependency_unavailable");
  assert.equal(state.stages.get(daily.id).status, "PENDING");
  assert.equal(state.attempts[0].status, "TRANSIENT_FAILED");
});

test("Forecast reconciliation query error stays pending without finalizing the stage", async () => {
  const { prisma, state } = createSalesStagePrisma();
  const stages = await enqueueSalesDownstreamStages(prisma, {
    uploadRunId: "run-1",
    ownerUserId: "owner-1",
  });
  const daily = stages.find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );

  prisma.prediction.count = async () => {
    throw new Error("database temporarily unavailable");
  };

  const result = await processNextForecastStage({
    prisma,
    stageId: daily.id,
    requestForecast: async () => ({ ok: false, category: "timeout" }),
  });

  assert.equal(result.status, "reconciliation_pending");
  assert.equal(state.stages.get(daily.id).status, "PROCESSING");
  assert.equal(state.attempts[0].status, "RUNNING");
  assert.ok(state.stages.get(daily.id).leaseExpiresAt > state.now);
});
