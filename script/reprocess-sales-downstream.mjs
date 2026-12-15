import { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";
import {
  enqueueSalesDownstreamStages,
  resolveSalesInsightMappingContext,
  salesStageInputFingerprint,
  salesStageTaskKey,
} from "../lib/sales-downstream-stage.mjs";

export const TARGET_PRODUCT_ID = "7f1917d9-6c13-4f59-8e80-1ff1ed09a251";
export const TARGET_PRODUCT_NAME = "Bantal Tidur Ergonomis";
export const EXPECTED_OWNER_EMAIL = "test2@email.com";

const FINISHED_DATASET_STATUSES = new Set(["PROCESSED", "PARTIAL"]);

export class ReprocessError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ReprocessError";
    this.code = code;
  }
}

export function parseCliArgs(argv) {
  let execute = false;
  let dryRun = false;
  for (const arg of argv) {
    if (arg === "--execute") execute = true;
    else if (arg === "--dry-run") dryRun = true;
    else {
      throw new ReprocessError(
        "INVALID_ARGUMENT",
        `Unknown argument: ${arg}. Use --dry-run (default) or --execute.`,
      );
    }
  }
  if (execute && dryRun) {
    throw new ReprocessError(
      "INVALID_ARGUMENT",
      "Use either --dry-run or --execute, not both.",
    );
  }
  return { execute };
}

async function loadTarget(client, { productId, expectedOwnerEmail }) {
  const product = await client.product.findUnique({
    where: { id: productId },
    select: {
      id: true,
      name: true,
      userId: true,
      datasetId: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isDemo: true,
        },
      },
      dataset: {
        select: {
          id: true,
          ownerUserId: true,
          type: true,
          status: true,
          sourceSystem: true,
          checksum: true,
          uploadRun: {
            select: {
              id: true,
              uploadAttemptId: true,
              datasetId: true,
              ownerUserId: true,
              datasetType: true,
              status: true,
              checksum: true,
              expectedRecordCount: true,
              completedAt: true,
            },
          },
        },
      },
      _count: { select: { sales: true } },
    },
  });

  if (!product) {
    throw new ReprocessError(
      "PRODUCT_NOT_FOUND",
      "Target Product was not found.",
    );
  }
  if (product.name !== TARGET_PRODUCT_NAME) {
    throw new ReprocessError(
      "PRODUCT_NAME_MISMATCH",
      "Target Product name does not match the approved target.",
    );
  }

  const owner = product.user;
  if (!owner || owner.id !== product.userId) {
    throw new ReprocessError(
      "OWNER_MISMATCH",
      "Product owner identity is not consistent.",
    );
  }
  const expectedEmail = expectedOwnerEmail.trim().toLowerCase();
  if (
    !owner.email ||
    owner.email.trim().toLowerCase() !== expectedEmail ||
    owner.isDemo === true
  ) {
    throw new ReprocessError(
      "OWNER_NOT_ACCOUNT_B",
      "Product owner is not the approved Account B owner.",
    );
  }

  const dataset = product.dataset;
  if (
    !dataset ||
    dataset.id !== product.datasetId ||
    dataset.ownerUserId !== product.userId ||
    dataset.type !== "SALES"
  ) {
    throw new ReprocessError(
      "DATASET_INVALID",
      "Product is not attached to an owned SALES Dataset.",
    );
  }
  if (!FINISHED_DATASET_STATUSES.has(dataset.status)) {
    throw new ReprocessError(
      "DATASET_NOT_PROCESSED",
      "SALES Dataset is not in a finished processed state.",
    );
  }

  const uploadRun = dataset.uploadRun;
  if (
    !uploadRun ||
    uploadRun.status !== "COMPLETED" ||
    uploadRun.datasetType !== "SALES" ||
    uploadRun.datasetId !== dataset.id ||
    uploadRun.ownerUserId !== product.userId ||
    !uploadRun.completedAt
  ) {
    throw new ReprocessError(
      "UPLOAD_RUN_NOT_COMPLETED",
      "Original UploadRun for the SALES Dataset is not completed.",
    );
  }
  if (
    dataset.checksum &&
    uploadRun.checksum &&
    dataset.checksum !== uploadRun.checksum
  ) {
    throw new ReprocessError(
      "UPLOAD_RUN_CHECKSUM_MISMATCH",
      "Dataset and UploadRun checksums are inconsistent.",
    );
  }

  const salesCount = product._count?.sales ?? 0;
  if (salesCount <= 0) {
    throw new ReprocessError(
      "NO_SALES_RECORDS",
      "Target Product has no Sales records to reprocess.",
    );
  }

  return { product, owner, dataset, uploadRun, salesCount };
}

function buildExpectedStages({ product, dataset, uploadRun }) {
  const checksum = dataset.checksum ?? uploadRun.checksum ?? null;
  return [
    { stageType: "FORECAST", frequency: "D" },
    { stageType: "FORECAST", frequency: "W" },
    { stageType: "INSIGHT", frequency: "D" },
  ].map(({ stageType, frequency }) => {
    const inputFingerprint = salesStageInputFingerprint({
      uploadRunId: uploadRun.id,
      productId: product.id,
      stageType,
      frequency,
      checksum,
    });
    return {
      stageType,
      frequency,
      inputFingerprint,
      taskKey: salesStageTaskKey({
        uploadRunId: uploadRun.id,
        productId: product.id,
        stageType,
        frequency,
        inputFingerprint,
      }),
    };
  });
}

function targetSummary({ product, owner, dataset, uploadRun, salesCount }) {
  return {
    product: {
      id: product.id,
      name: product.name,
      ownerUserId: product.userId,
    },
    owner: {
      id: owner.id,
      name: owner.name,
      email: owner.email,
      role: owner.role,
      isDemo: owner.isDemo,
    },
    dataset: {
      id: dataset.id,
      type: dataset.type,
      status: dataset.status,
      ownerUserId: dataset.ownerUserId,
      sourceSystem: dataset.sourceSystem,
      checksum: dataset.checksum,
    },
    uploadRun: {
      id: uploadRun.id,
      uploadAttemptId: uploadRun.uploadAttemptId,
      datasetId: uploadRun.datasetId,
      datasetType: uploadRun.datasetType,
      status: uploadRun.status,
      checksum: uploadRun.checksum,
      expectedRecordCount: uploadRun.expectedRecordCount,
      completedAt: uploadRun.completedAt,
    },
    salesCount,
  };
}

async function loadExistingStages(client, expectedStages) {
  const rows = await client.datasetProcessingStage.findMany({
    where: { taskKey: { in: expectedStages.map((stage) => stage.taskKey) } },
    select: {
      id: true,
      taskKey: true,
      stageType: true,
      frequency: true,
      status: true,
      retryCycle: true,
      attemptCount: true,
      maxAttempts: true,
      nextAttemptAt: true,
      scope: true,
      productMappingId: true,
      mappingVersion: true,
      errorCategory: true,
    },
    orderBy: { createdAt: "asc" },
  });
  return rows;
}

function buildPlan(expectedStages, existingStages) {
  const byTaskKey = new Map(existingStages.map((stage) => [stage.taskKey, stage]));
  return expectedStages.map((expected) => {
    const existing = byTaskKey.get(expected.taskKey) ?? null;
    return {
      stageType: expected.stageType,
      frequency: expected.frequency,
      taskKey: expected.taskKey,
      inputFingerprint: expected.inputFingerprint,
      exists: Boolean(existing),
      stageId: existing?.id ?? null,
      status: existing?.status ?? null,
      nextAttemptAt: existing?.nextAttemptAt ?? null,
      scope: existing ? (existing.scope ?? null) : (expected.scope ?? null),
      productMappingId: existing
        ? (existing.productMappingId ?? null)
        : (expected.productMappingId ?? null),
      mappingVersion: existing
        ? (existing.mappingVersion ?? null)
        : (expected.mappingVersion ?? null),
      retryCycle: existing?.retryCycle ?? null,
      attemptCount: existing?.attemptCount ?? null,
      errorCategory: existing?.errorCategory ?? null,
    };
  });
}

function stageResult(stage, existingIds) {
  return {
    stageId: stage.id,
    stageType: stage.stageType,
    frequency: stage.frequency,
    status: stage.status,
    nextAttemptAt: stage.nextAttemptAt ?? null,
    scope: stage.scope ?? null,
    productMappingId: stage.productMappingId ?? null,
    mappingVersion: stage.mappingVersion ?? null,
    retryCycle: stage.retryCycle ?? null,
    attemptCount: stage.attemptCount ?? null,
    errorCategory: stage.errorCategory ?? null,
    created: !existingIds.has(stage.id),
  };
}

function extractSafeConstraint(meta) {
  if (!meta || typeof meta !== "object") return null;
  for (const key of ["constraint", "constraint_name"]) {
    if (typeof meta[key] === "string" && meta[key].trim()) {
      return meta[key].trim().slice(0, 120);
    }
  }
  const databaseError = typeof meta.database_error === "string" ? meta.database_error : "";
  const match =
    databaseError.match(/constraint\s+"([A-Za-z0-9_]+)"/i) ??
    databaseError.match(/constraint\s+([A-Za-z0-9_]+)/i);
  return match ? match[1].slice(0, 120) : null;
}

function sanitizeSafeTarget(value) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === "string")
      .map((item) => item.slice(0, 80));
  }
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
  return null;
}

export function describeReprocessError(error, fallbackOperation = "runSalesReprocess") {
  const isReprocessError = error instanceof ReprocessError;
  const context =
    error && typeof error === "object" && error.diagnosticContext && typeof error.diagnosticContext === "object"
      ? error.diagnosticContext
      : {};
  const meta =
    error && typeof error === "object" && error.meta && typeof error.meta === "object"
      ? error.meta
      : {};
  const diagnostic = {
    name: typeof error?.name === "string" ? error.name : "Error",
    code: typeof error?.code === "string"
      ? error.code
      : isReprocessError
        ? error.code
        : "REPROCESS_FAILED",
    model: typeof context.model === "string"
      ? context.model
      : (typeof meta.modelName === "string" ? meta.modelName : null),
    constraint: extractSafeConstraint(meta),
    target: sanitizeSafeTarget(meta.target ?? meta.column_name ?? meta.field_name),
    operation: typeof context.operation === "string" ? context.operation : fallbackOperation,
    stageType: typeof context.stageType === "string" ? context.stageType : null,
    frequency: typeof context.frequency === "string" ? context.frequency : null,
  };
  if (isReprocessError) diagnostic.message = error.message;
  return diagnostic;
}

/**
 * Validate the approved target and either preview (default) or enqueue the
 * three durable SALES downstream stages inside a transaction.
 */
export async function runSalesReprocess({
  prisma,
  execute = false,
  productId = TARGET_PRODUCT_ID,
  expectedOwnerEmail = EXPECTED_OWNER_EMAIL,
} = {}) {
  if (!prisma) throw new ReprocessError("PRISMA_REQUIRED", "Prisma client is required.");

  if (!execute) {
    const target = await loadTarget(prisma, { productId, expectedOwnerEmail });
    const insightContext = await resolveSalesInsightMappingContext(prisma, {
      salesProductId: target.product.id,
      ownerUserId: target.owner.id,
      salesDatasetId: target.dataset.id,
    });
    const expectedStages = buildExpectedStages(target).map((expected) =>
      expected.stageType === "INSIGHT"
        ? { ...expected, ...insightContext }
        : { ...expected, scope: null, productMappingId: null, mappingVersion: null },
    );
    const existingStages = await loadExistingStages(prisma, expectedStages);
    const plan = buildPlan(expectedStages, existingStages);
    const hasFailed = existingStages.some((stage) => stage.status === "FAILED");
    const allCompleted = expectedStages.every(
      (expected) => existingStages.find((stage) => stage.taskKey === expected.taskKey)?.status === "COMPLETED",
    );
    const outcome = hasFailed
      ? "DRY_RUN_BLOCKED_EXISTING_FAILED"
      : allCompleted
        ? "DRY_RUN_ALREADY_COMPLETED"
        : existingStages.length > 0
          ? "DRY_RUN_EXISTING_STAGES"
          : "DRY_RUN_READY";
    return {
      mode: "dry-run",
      ok: true,
      reprocessed: false,
      outcome,
      canExecute: !hasFailed && !allCompleted,
      message: hasFailed
        ? "Existing FAILED stage found; use manual retry endpoint instead of creating duplicate stages."
        : allCompleted
          ? "Existing stages are already COMPLETED; no reprocessing is planned."
          : existingStages.length > 0
            ? "Some stages already exist; execute will only create missing stages and will not reset existing stages."
            : "Target validated; execute would create FORECAST D, FORECAST W, and INSIGHT D stages.",
      target: targetSummary(target),
      plan,
      wouldCreate: plan.filter((item) => !item.exists).length,
      existingStageCount: existingStages.length,
    };
  }

  return prisma.$transaction(async (tx) => {
    const target = await loadTarget(tx, { productId, expectedOwnerEmail });
    const expectedStages = buildExpectedStages(target);
    const existingStages = await loadExistingStages(tx, expectedStages);
    if (existingStages.some((stage) => stage.status === "FAILED")) {
      throw new ReprocessError(
        "EXISTING_STAGE_FAILED",
        "Existing FAILED stage found; use the manual stage retry endpoint instead of creating duplicate stages.",
      );
    }

    const existingIds = new Set(existingStages.map((stage) => stage.id));
    const stages = await enqueueSalesDownstreamStages(tx, {
      uploadRunId: target.uploadRun.id,
      ownerUserId: target.owner.id,
      productIds: [productId],
    });
    if (stages.length !== 3) {
      throw new ReprocessError(
        "STAGE_ENQUEUE_INCOMPLETE",
        "Expected exactly three durable SALES downstream stages for the target Product.",
      );
    }

    const plan = stages.map((stage) => stageResult(stage, existingIds));
    const created = plan.filter((stage) => stage.created);
    const allCompleted = plan.every((stage) => stage.status === "COMPLETED");
    const outcome = created.length > 0
      ? (created.length === plan.length ? "ENQUEUED" : "ENQUEUED_REMAINING")
      : allCompleted
        ? "ALREADY_COMPLETED"
        : "EXISTING_STAGES_PRESENT";
    const message = outcome === "ENQUEUED"
      ? "Created FORECAST D, FORECAST W, and INSIGHT D durable stages."
      : outcome === "ENQUEUED_REMAINING"
        ? `Created ${created.length} missing stage(s); existing stages were left untouched.`
        : outcome === "ALREADY_COMPLETED"
          ? "Existing stages are already COMPLETED; no reprocessing was performed."
          : "All three stages already exist; no duplicate stage was created.";

    return {
      mode: "execute",
      ok: true,
      reprocessed: created.length > 0,
      outcome,
      message,
      target: targetSummary(target),
      plan,
      createdCount: created.length,
      existingStageCount: plan.length - created.length,
    };
  });
}

async function main() {
  let prisma;
  try {
    const { execute } = parseCliArgs(process.argv.slice(2));
    prisma = new PrismaClient();
    const result = await runSalesReprocess({
      prisma,
      execute,
      expectedOwnerEmail: process.env.REPROCESS_EXPECTED_OWNER_EMAIL || EXPECTED_OWNER_EMAIL,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.mode === "dry-run" && !result.canExecute) {
      process.exitCode = result.outcome === "DRY_RUN_BLOCKED_EXISTING_FAILED" ? 2 : 0;
    }
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      error: describeReprocessError(error),
    }, null, 2));
    process.exitCode = 1;
  } finally {
    if (prisma) await prisma.$disconnect();
  }
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  await main();
}
