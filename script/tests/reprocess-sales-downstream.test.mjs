import assert from "node:assert/strict";
import test from "node:test";

import {
  EXPECTED_OWNER_EMAIL,
  ReprocessError,
  TARGET_PRODUCT_ID,
  TARGET_PRODUCT_NAME,
  describeReprocessError,
  parseCliArgs,
  runSalesReprocess,
} from "../reprocess-sales-downstream.mjs";

const OWNER_ID = "d76d43c3-747d-43ee-8dfb-a9ebb9a86246";
const DATASET_ID = "aafdce98-2a38-450a-9bb9-1a03177fda80";
const UPLOAD_RUN_ID = "7fe04d2c-f495-4c14-bebc-8f17c7b13c45";
const MAPPING_ID = "57287b87-8cac-45bd-9372-9affe6aa23e3";
const REVIEW_PRODUCT_ID = "16b348be-493b-42ae-a72c-0c4e3cdbf1d9";
const REVIEW_DATASET_ID = "review-dataset-target";
const CHECKSUM = "247ef748629a4ecb0b4ba271c9ef77d45c1b691cbef443c5411a21fe1a732b9e";

function validatedTargetMapping(overrides = {}) {
  return {
    id: MAPPING_ID,
    ownerUserId: OWNER_ID,
    salesProductId: TARGET_PRODUCT_ID,
    salesDatasetId: DATASET_ID,
    reviewProductId: REVIEW_PRODUCT_ID,
    reviewDatasetId: REVIEW_DATASET_ID,
    status: "VALIDATED",
    version: 2,
    lastValidatedAt: new Date("2026-12-15T23:59:04.435Z"),
    lastValidatedByUserId: OWNER_ID,
    salesProduct: {
      id: TARGET_PRODUCT_ID,
      userId: OWNER_ID,
      datasetId: DATASET_ID,
      dataset: { id: DATASET_ID, ownerUserId: OWNER_ID, type: "SALES", status: "PROCESSED" },
    },
    reviewProduct: {
      id: REVIEW_PRODUCT_ID,
      userId: OWNER_ID,
      datasetId: REVIEW_DATASET_ID,
      dataset: { id: REVIEW_DATASET_ID, ownerUserId: OWNER_ID, type: "REVIEW", status: "PROCESSED" },
    },
    ...overrides,
  };
}

function createFakePrisma({
  ownerEmail = EXPECTED_OWNER_EMAIL,
  ownerIsDemo = false,
  datasetStatus = "PROCESSED",
  runStatus = "COMPLETED",
  completedAt = new Date("2026-12-15T14:30:15.485Z"),
  salesCount = 95,
  productName = TARGET_PRODUCT_NAME,
  mappings,
} = {}) {
  const state = {
    now: new Date("2026-12-16T00:00:00.000Z"),
    stages: new Map(),
    stageCreates: 0,
    stageUpdates: 0,
    writes: [],
    transactionCalls: 0,
    product: {
      id: TARGET_PRODUCT_ID,
      name: productName,
      userId: OWNER_ID,
      datasetId: DATASET_ID,
    },
    owner: {
      id: OWNER_ID,
      name: "test2",
      email: ownerEmail,
      role: "USER",
      isDemo: ownerIsDemo,
    },
    dataset: {
      id: DATASET_ID,
      ownerUserId: OWNER_ID,
      type: "SALES",
      status: datasetStatus,
      sourceSystem: "CSV_UPLOAD",
      checksum: CHECKSUM,
    },
    run: {
      id: UPLOAD_RUN_ID,
      uploadAttemptId: DATASET_ID,
      datasetId: DATASET_ID,
      ownerUserId: OWNER_ID,
      datasetType: "SALES",
      status: runStatus,
      checksum: CHECKSUM,
      expectedRecordCount: 4394,
      completedAt,
    },
    salesCount,
    mappings: mappings === undefined ? [validatedTargetMapping()] : structuredClone(mappings),
  };
  const sourceSnapshot = structuredClone({
    product: state.product,
    owner: state.owner,
    dataset: state.dataset,
    run: state.run,
    salesCount: state.salesCount,
    mappings: state.mappings,
  });
  const clone = (value) => structuredClone(value);
  const recordSourceWrite = (model, method) => {
    state.writes.push({ model, method });
    throw new Error(`unexpected source write: ${model}.${method}`);
  };
  const matchesWhere = (row, where = {}) =>
    Object.entries(where).every(([key, value]) => {
      if (value === null) return row[key] === null;
      return row[key] === value;
    });

  const delegates = {
    product: {
      async findUnique() {
        return {
          ...clone(state.product),
          user: clone(state.owner),
          dataset: {
            ...clone(state.dataset),
            uploadRun: clone(state.run),
          },
          _count: { sales: state.salesCount },
        };
      },
      async findMany({ where }) {
        const product = state.product;
        if (!product) return [];
        if (where.datasetId !== undefined && where.datasetId !== product.datasetId) return [];
        if (where.userId !== undefined && where.userId !== product.userId) return [];
        if (where.id?.in && !where.id.in.includes(product.id)) return [];
        if (state.salesCount <= 0) return [];
        return [{ id: product.id }];
      },
      create: async () => recordSourceWrite("product", "create"),
      update: async () => recordSourceWrite("product", "update"),
      delete: async () => recordSourceWrite("product", "delete"),
    },
    datasetUploadRun: {
      async findFirst({ where }) {
        if (
          where.id !== undefined && where.id !== state.run.id
        ) return null;
        if (
          where.ownerUserId !== undefined
          && where.ownerUserId !== state.run.ownerUserId
        ) return null;
        return {
          ...clone(state.run),
          dataset: {
            id: state.dataset.id,
            ownerUserId: state.dataset.ownerUserId,
            type: state.dataset.type,
            checksum: state.dataset.checksum,
          },
        };
      },
      create: async () => recordSourceWrite("datasetUploadRun", "create"),
      update: async () => recordSourceWrite("datasetUploadRun", "update"),
      delete: async () => recordSourceWrite("datasetUploadRun", "delete"),
    },
    dataset: {
      create: async () => recordSourceWrite("dataset", "create"),
      update: async () => recordSourceWrite("dataset", "update"),
      delete: async () => recordSourceWrite("dataset", "delete"),
    },
    sales: {
      create: async () => recordSourceWrite("sales", "create"),
      update: async () => recordSourceWrite("sales", "update"),
      delete: async () => recordSourceWrite("sales", "delete"),
      upsert: async () => recordSourceWrite("sales", "upsert"),
    },
    review: {
      create: async () => recordSourceWrite("review", "create"),
      update: async () => recordSourceWrite("review", "update"),
      delete: async () => recordSourceWrite("review", "delete"),
      createMany: async () => recordSourceWrite("review", "createMany"),
    },
    productMapping: {
      async findMany({ where }) {
        return state.mappings
          .filter((mapping) =>
            (where.salesProductId === undefined || mapping.salesProductId === where.salesProductId)
            && (where.ownerUserId === undefined || mapping.ownerUserId === where.ownerUserId)
            && (where.status === undefined || mapping.status === where.status)
            && (where.lastValidatedAt === undefined || mapping.lastValidatedAt != null)
            && (where.lastValidatedByUserId === undefined || mapping.lastValidatedByUserId != null),
          )
          .slice(0, 3)
          .map(clone);
      },
      create: async () => recordSourceWrite("productMapping", "create"),
      update: async () => recordSourceWrite("productMapping", "update"),
      delete: async () => recordSourceWrite("productMapping", "delete"),
    },
    datasetProcessingStage: {
      async findUnique({ where }) {
        const stage = [...state.stages.values()].find(
          (candidate) => candidate.taskKey === where.taskKey,
        );
        return stage ? clone(stage) : null;
      },
      async findMany({ where }) {
        const keys = where?.taskKey?.in ?? [];
        return [...state.stages.values()]
          .filter((stage) => keys.includes(stage.taskKey))
          .map(clone);
      },
      async create({ data }) {
        if ([...state.stages.values()].some((stage) => stage.taskKey === data.taskKey)) {
          const error = new Error("duplicate task key");
          error.code = "P2002";
          throw error;
        }
        const stage = {
          id: `stage-${state.stages.size + 1}`,
          ...clone(data),
          errorCategory: null,
          createdAt: clone(state.now),
          updatedAt: clone(state.now),
        };
        state.stages.set(stage.id, stage);
        state.stageCreates += 1;
        return clone(stage);
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const stage of state.stages.values()) {
          if (!matchesWhere(stage, where)) continue;
          Object.assign(stage, clone(data));
          state.stageUpdates += 1;
          count += 1;
        }
        return { count };
      },
    },
  };

  const tx = { ...delegates };
  let queue = Promise.resolve();
  const prisma = {
    ...delegates,
    state,
    sourceSnapshot,
    async $transaction(callback) {
      state.transactionCalls += 1;
      const run = queue.then(async () => {
        const snapshot = clone([...state.stages.entries()]);
        try {
          return await callback(tx);
        } catch (error) {
          state.stages = new Map(snapshot);
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    async $disconnect() {},
  };
  return prisma;
}

test("CLI defaults to dry-run and accepts explicit execute/dry-run flags", () => {
  assert.deepEqual(parseCliArgs([]), { execute: false });
  assert.deepEqual(parseCliArgs(["--dry-run"]), { execute: false });
  assert.deepEqual(parseCliArgs(["--execute"]), { execute: true });
  assert.throws(
    () => parseCliArgs(["--execute", "--dry-run"]),
    (error) => error instanceof ReprocessError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => parseCliArgs(["--unknown"]),
    (error) => error instanceof ReprocessError && error.code === "INVALID_ARGUMENT",
  );
});

test("different owner is rejected without writes", async () => {
  const prisma = createFakePrisma({ ownerEmail: "someone-else@example.test" });
  await assert.rejects(
    runSalesReprocess({ prisma, execute: true }),
    (error) => error instanceof ReprocessError && error.code === "OWNER_NOT_ACCOUNT_B",
  );
  assert.equal(prisma.state.stageCreates, 0);
  assert.equal(prisma.state.writes.length, 0);
  assert.equal(prisma.state.stageUpdates, 0);
});

test("unfinished Dataset is rejected without writes", async () => {
  const prisma = createFakePrisma({ datasetStatus: "PROCESSING" });
  await assert.rejects(
    runSalesReprocess({ prisma, execute: true }),
    (error) => error instanceof ReprocessError && error.code === "DATASET_NOT_PROCESSED",
  );
  assert.equal(prisma.state.stageCreates, 0);
  assert.equal(prisma.state.writes.length, 0);
});

test("Product without Sales records is rejected without writes", async () => {
  const prisma = createFakePrisma({ salesCount: 0 });
  await assert.rejects(
    runSalesReprocess({ prisma, execute: true }),
    (error) => error instanceof ReprocessError && error.code === "NO_SALES_RECORDS",
  );
  assert.equal(prisma.state.stageCreates, 0);
  assert.equal(prisma.state.writes.length, 0);
});

test("dry-run validates and displays target plan without writing database", async () => {
  const prisma = createFakePrisma();
  const result = await runSalesReprocess({ prisma });
  assert.equal(result.mode, "dry-run");
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "DRY_RUN_READY");
  assert.equal(result.canExecute, true);
  assert.equal(result.wouldCreate, 3);
  assert.equal(result.target.product.id, TARGET_PRODUCT_ID);
  assert.equal(result.target.product.name, TARGET_PRODUCT_NAME);
  assert.equal(result.target.owner.email, EXPECTED_OWNER_EMAIL);
  assert.equal(result.target.dataset.id, DATASET_ID);
  assert.equal(result.target.dataset.status, "PROCESSED");
  assert.equal(result.target.uploadRun.id, UPLOAD_RUN_ID);
  assert.equal(result.target.uploadRun.status, "COMPLETED");
  assert.equal(result.target.salesCount, 95);
  assert.deepEqual(
    result.plan.map((stage) => [stage.stageType, stage.frequency, stage.exists]),
    [
      ["FORECAST", "D", false],
      ["FORECAST", "W", false],
      ["INSIGHT", "D", false],
    ],
  );
  const plannedInsight = result.plan.find((stage) => stage.stageType === "INSIGHT");
  assert.equal(plannedInsight.scope, "MAPPED_COMBINED");
  assert.equal(plannedInsight.productMappingId, MAPPING_ID);
  assert.equal(plannedInsight.mappingVersion, 2);
  assert.equal(prisma.state.transactionCalls, 0);
  assert.equal(prisma.state.stageCreates, 0);
  assert.equal(prisma.state.stageUpdates, 0);
  assert.equal(prisma.state.stages.size, 0);
  assert.equal(prisma.state.writes.length, 0);
});

test("execute creates three durable stages with Insight waiting on Daily Forecast", async () => {
  const prisma = createFakePrisma();
  const result = await runSalesReprocess({ prisma, execute: true });
  assert.equal(result.mode, "execute");
  assert.equal(result.code, undefined);
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "ENQUEUED");
  assert.equal(result.reprocessed, true);
  assert.equal(result.createdCount, 3);
  assert.equal(result.existingStageCount, 0);
  assert.equal(prisma.state.stageCreates, 3);
  assert.equal(prisma.state.stages.size, 3);
  assert.deepEqual(
    result.plan.map((stage) => [stage.stageType, stage.frequency, stage.status]),
    [
      ["FORECAST", "D", "PENDING"],
      ["FORECAST", "W", "PENDING"],
      ["INSIGHT", "D", "PENDING"],
    ],
  );
  const insight = result.plan.find((stage) => stage.stageType === "INSIGHT");
  const daily = result.plan.find((stage) => stage.stageType === "FORECAST" && stage.frequency === "D");
  const weekly = result.plan.find((stage) => stage.stageType === "FORECAST" && stage.frequency === "W");
  assert.ok(insight.nextAttemptAt instanceof Date, "every PENDING stage needs non-null nextAttemptAt");
  assert.ok(daily.nextAttemptAt instanceof Date);
  assert.ok(weekly.nextAttemptAt instanceof Date);
  assert.equal(insight.scope, "MAPPED_COMBINED");
  assert.equal(insight.productMappingId, MAPPING_ID);
  assert.equal(insight.mappingVersion, 2);
  const storedInsight = prisma.state.stages.get(insight.stageId);
  assert.ok(storedInsight.nextAttemptAt instanceof Date);
  assert.equal(storedInsight.scope, "MAPPED_COMBINED");
  assert.equal(storedInsight.productMappingId, MAPPING_ID);
  assert.equal(storedInsight.mappingVersion, 2);
  assert.equal(storedInsight.ownerUserId, OWNER_ID);
  assert.equal(storedInsight.uploadRunId, UPLOAD_RUN_ID);
  assert.equal(storedInsight.subjectDatasetId, DATASET_ID);
  assert.equal(storedInsight.subjectProductId, TARGET_PRODUCT_ID);
  const storedDaily = prisma.state.stages.get(daily.stageId);
  const storedWeekly = prisma.state.stages.get(weekly.stageId);
  assert.equal(storedDaily.scope, null);
  assert.equal(storedDaily.productMappingId, null);
  assert.equal(storedDaily.mappingVersion, null);
  assert.equal(storedWeekly.scope, null);
});

test("execute uses SALES_ONLY context when no validated ProductMapping exists", async () => {
  const prisma = createFakePrisma({ mappings: [] });
  const result = await runSalesReprocess({ prisma, execute: true });
  const insight = result.plan.find((stage) => stage.stageType === "INSIGHT");
  assert.equal(insight.scope, "SALES_ONLY");
  assert.equal(insight.productMappingId, null);
  assert.equal(insight.mappingVersion, null);
  assert.ok(insight.nextAttemptAt instanceof Date);
});

test("dry-run fails closed before execute when validated mappings are ambiguous", async () => {
  const prisma = createFakePrisma({
    mappings: [
      validatedTargetMapping({ id: "mapping-1" }),
      validatedTargetMapping({ id: "mapping-2" }),
    ],
  });
  await assert.rejects(
    runSalesReprocess({ prisma }),
    /SALES_INSIGHT_MAPPING_AMBIGUOUS/,
  );
  assert.equal(prisma.state.stageCreates, 0);
  assert.equal(prisma.state.writes.length, 0);
});

test("execute does not modify source Dataset, UploadRun, Sales, Review, or ProductMapping", async () => {
  const prisma = createFakePrisma();
  const before = structuredClone({
    product: prisma.state.product,
    owner: prisma.state.owner,
    dataset: prisma.state.dataset,
    run: prisma.state.run,
    salesCount: prisma.state.salesCount,
    mappings: prisma.state.mappings,
  });
  await runSalesReprocess({ prisma, execute: true });
  assert.equal(prisma.state.writes.length, 0);
  assert.deepEqual(
    structuredClone({
      product: prisma.state.product,
      owner: prisma.state.owner,
      dataset: prisma.state.dataset,
      run: prisma.state.run,
      salesCount: prisma.state.salesCount,
      mappings: prisma.state.mappings,
    }),
    before,
  );
  assert.deepEqual(prisma.sourceSnapshot, {
    product: prisma.state.product,
    owner: prisma.state.owner,
    dataset: prisma.state.dataset,
    run: prisma.state.run,
    salesCount: prisma.state.salesCount,
    mappings: prisma.state.mappings,
  });
});

test("repeated execute is idempotent and does not duplicate stages", async () => {
  const prisma = createFakePrisma();
  const first = await runSalesReprocess({ prisma, execute: true });
  const second = await runSalesReprocess({ prisma, execute: true });
  assert.equal(first.outcome, "ENQUEUED");
  assert.equal(second.outcome, "EXISTING_STAGES_PRESENT");
  assert.equal(second.reprocessed, false);
  assert.equal(second.createdCount, 0);
  assert.equal(prisma.state.stages.size, 3);
  assert.equal(prisma.state.stageCreates, 3);
  assert.deepEqual(
    second.plan.map((stage) => stage.stageId),
    first.plan.map((stage) => stage.stageId),
  );
  assert.equal(prisma.state.writes.length, 0);
});

test("existing COMPLETED stages are reported as already completed, not rerun", async () => {
  const prisma = createFakePrisma();
  await runSalesReprocess({ prisma, execute: true });
  for (const stage of prisma.state.stages.values()) {
    stage.status = "COMPLETED";
  }
  const result = await runSalesReprocess({ prisma, execute: true });
  assert.equal(result.outcome, "ALREADY_COMPLETED");
  assert.equal(result.reprocessed, false);
  assert.equal(result.createdCount, 0);
  assert.match(result.message, /no reprocessing was performed/i);
  assert.equal(prisma.state.stages.size, 3);
  assert.equal(prisma.state.stageCreates, 3);
  assert.ok([...prisma.state.stages.values()].every((stage) => stage.status === "COMPLETED"));
});

test("existing FAILED stage blocks execute and requires manual retry instead of duplicate", async () => {
  const prisma = createFakePrisma();
  await runSalesReprocess({ prisma, execute: true });
  const daily = [...prisma.state.stages.values()].find(
    (stage) => stage.stageType === "FORECAST" && stage.frequency === "D",
  );
  daily.status = "FAILED";
  await assert.rejects(
    runSalesReprocess({ prisma, execute: true }),
    (error) => error instanceof ReprocessError && error.code === "EXISTING_STAGE_FAILED",
  );
  assert.equal(prisma.state.stages.size, 3);
  assert.equal(prisma.state.stageCreates, 3);
  assert.equal(prisma.state.writes.length, 0);
});

test("safe Prisma diagnostics expose only safe fields and redact raw database details", () => {
  const error = Object.assign(new Error("raw database error with postgresql://user:secret@db/prod"), {
    name: "PrismaClientKnownRequestError",
    code: "P2004",
    meta: {
      modelName: "DatasetProcessingStage",
      database_error: 'new row violates check constraint "DatasetProcessingStage_context_ck" postgresql://user:secret@db/prod',
      target: ["scope", "productMappingId"],
    },
    diagnosticContext: {
      model: "DatasetProcessingStage",
      operation: "create",
      stageType: "INSIGHT",
      frequency: "D",
    },
  });
  const diagnostic = describeReprocessError(error);
  assert.deepEqual(diagnostic, {
    name: "PrismaClientKnownRequestError",
    code: "P2004",
    model: "DatasetProcessingStage",
    constraint: "DatasetProcessingStage_context_ck",
    target: ["scope", "productMappingId"],
    operation: "create",
    stageType: "INSIGHT",
    frequency: "D",
  });
  const rendered = JSON.stringify(diagnostic);
  assert.doesNotMatch(rendered, /postgresql:\/\/|secret|password|raw database error/i);
});
