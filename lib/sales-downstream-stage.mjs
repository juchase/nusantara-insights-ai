import { createHash } from "node:crypto";
import {
  claimDatasetProcessingStage,
  completeDatasetProcessingStage,
  failDatasetProcessingStage,
  heartbeatDatasetProcessingStage,
} from "./dataset-processing-stage-worker.mjs";

export const SALES_DOWNSTREAM_PROCESSOR_VERSION = "sales-downstream-v1";
export const SALES_DOWNSTREAM_MAX_ATTEMPTS = 4;

/**
 * @typedef {{ stageId: string, stageType: "FORECAST" | "INSIGHT", retryCycle: number, attemptNumber: number, workerToken: string, ownerUserId: string, uploadRunId: string, datasetId: string, productId: string, frequency: "D" | "W", inputFingerprint: string }} SalesStagePayload
 */

export function salesStageInputFingerprint({
  uploadRunId,
  productId,
  stageType,
  frequency,
  checksum = null,
  scope = null,
  productMappingId = null,
  mappingVersion = null,
}) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        uploadRunId,
        productId,
        stageType,
        frequency,
        checksum: checksum ?? null,
        ...(stageType === "INSIGHT"
          ? {
              scope: scope ?? "SALES_ONLY",
              productMappingId: productMappingId ?? null,
              mappingVersion: mappingVersion ?? null,
            }
          : {}),
        processorVersion: SALES_DOWNSTREAM_PROCESSOR_VERSION,
      }),
    )
    .digest("hex");
}

export function salesStageTaskKey({
  uploadRunId,
  productId,
  stageType,
  frequency,
  inputFingerprint,
}) {
  const kind = stageType === "FORECAST" ? "sales_forecast" : "sales_insight";
  return `mf02:${kind}:${uploadRunId}:${productId}:${frequency}:${inputFingerprint}`;
}

function assertSalesStageRetryConfig(stage) {
  if (
    !Number.isInteger(stage.maxAttempts) ||
    stage.maxAttempts < 1 ||
    stage.maxAttempts > SALES_DOWNSTREAM_MAX_ATTEMPTS
  ) {
    throw new Error("SALES_STAGE_RETRY_CONFIG_INVALID");
  }
}

function assertExistingStageMatches(existing, expected) {
  assertSalesStageRetryConfig(existing);
  if (
    existing.stageType !== expected.stageType ||
    existing.inputFingerprint !== expected.inputFingerprint ||
    existing.subjectProductId !== expected.subjectProductId ||
    existing.uploadRunId !== expected.uploadRunId ||
    existing.frequency !== expected.frequency ||
    existing.ownerUserId !== expected.ownerUserId ||
    existing.processorVersion !== expected.processorVersion ||
    existing.scope !== expected.scope ||
    existing.productMappingId !== expected.productMappingId ||
    existing.mappingVersion !== expected.mappingVersion
  ) {
    throw new Error("SALES_STAGE_FINGERPRINT_CONFLICT");
  }
}

function attachDiagnosticContext(error, expected) {
  if (!error || typeof error !== "object") return;
  try {
    error.diagnosticContext = {
      model: "DatasetProcessingStage",
      operation: "create",
      stageType: expected.stageType,
      frequency: expected.frequency,
    };
  } catch {
    // Preserve the original error if it cannot be annotated.
  }
}

async function ensureSalesStage(tx, expected) {
  const existing = await tx.datasetProcessingStage.findUnique({
    where: { taskKey: expected.taskKey },
  });
  if (existing) {
    assertExistingStageMatches(existing, expected);
    return existing;
  }

  // Use INSERT .. ON CONFLICT DO NOTHING (Prisma createMany/skipDuplicates)
  // instead of catching P2002. A PostgreSQL unique violation aborts the current
  // transaction, so querying for the concurrent winner after P2002 is unsafe.
  try {
    await tx.datasetProcessingStage.createMany({
      data: [expected],
      skipDuplicates: true,
    });
  } catch (error) {
    attachDiagnosticContext(error, expected);
    throw error;
  }

  const winner = await tx.datasetProcessingStage.findUnique({
    where: { taskKey: expected.taskKey },
  });
  if (!winner) throw new Error("SALES_STAGE_ENQUEUE_RESULT_MISSING");
  assertExistingStageMatches(winner, expected);
  return winner;
}

function isConsistentInsightMapping(
  mapping,
  { salesProductId, ownerUserId, salesDatasetId },
) {
  const salesProduct = mapping?.salesProduct;
  const reviewProduct = mapping?.reviewProduct;
  const salesDataset = salesProduct?.dataset;
  const reviewDataset = reviewProduct?.dataset;
  return Boolean(
    mapping &&
    typeof mapping.id === "string" &&
    mapping.id &&
    mapping.salesProductId === salesProductId &&
    mapping.ownerUserId === ownerUserId &&
    mapping.status === "VALIDATED" &&
    mapping.lastValidatedAt != null &&
    mapping.lastValidatedByUserId != null &&
    mapping.salesDatasetId === salesDatasetId &&
    typeof mapping.reviewProductId === "string" &&
    mapping.reviewProductId &&
    typeof mapping.reviewDatasetId === "string" &&
    mapping.reviewDatasetId &&
    Number.isInteger(mapping.version) &&
    mapping.version > 0 &&
    salesProduct?.id === salesProductId &&
    salesProduct.userId === ownerUserId &&
    salesProduct.datasetId === salesDatasetId &&
    salesDataset?.id === salesDatasetId &&
    salesDataset.ownerUserId === ownerUserId &&
    salesDataset.type === "SALES" &&
    ["PROCESSED", "PARTIAL"].includes(salesDataset.status) &&
    (salesDataset.status !== "PARTIAL" || salesDataset.rowsAccepted > 0) &&
    reviewProduct?.userId === ownerUserId &&
    reviewProduct.datasetId === mapping.reviewDatasetId &&
    reviewDataset?.id === mapping.reviewDatasetId &&
    reviewDataset.ownerUserId === ownerUserId &&
    reviewDataset.type === "REVIEW" &&
    ["PROCESSED", "PARTIAL"].includes(reviewDataset.status) &&
    (reviewDataset.status !== "PARTIAL" || reviewDataset.rowsAccepted > 0),
  );
}

/**
 * Resolve the canonical Insight scope for a SALES Product using the same
 * VALIDATED mapping rules as FastAPI resolve_validated_product_mapping.
 * Returns MAPPED_COMBINED only for exactly one consistent mapping, otherwise
 * SALES_ONLY. Ambiguous or inconsistent mappings fail closed before insert.
 * @param {import("@prisma/client").Prisma.TransactionClient} tx
 * @param {{ salesProductId: string, ownerUserId: string, salesDatasetId: string }} options
 */
export async function resolveSalesInsightMappingContext(
  tx,
  { salesProductId, ownerUserId, salesDatasetId },
) {
  let mappings;
  try {
    mappings = await tx.productMapping.findMany({
      where: {
        salesProductId,
        ownerUserId,
        status: "VALIDATED",
        lastValidatedAt: { not: null },
        lastValidatedByUserId: { not: null },
      },
      include: {
        salesProduct: {
          select: {
            id: true,
            userId: true,
            datasetId: true,
            dataset: {
              select: {
                id: true,
                ownerUserId: true,
                type: true,
                status: true,
                rowsAccepted: true,
              },
            },
          },
        },
        reviewProduct: {
          select: {
            id: true,
            userId: true,
            datasetId: true,
            dataset: {
              select: {
                id: true,
                ownerUserId: true,
                type: true,
                status: true,
                rowsAccepted: true,
              },
            },
          },
        },
      },
      orderBy: { id: "asc" },
      take: 3,
    });
  } catch (error) {
    if (error && typeof error === "object") {
      try {
        error.diagnosticContext = {
          model: "ProductMapping",
          operation: "findMany",
          stageType: "INSIGHT",
          frequency: "D",
        };
      } catch {
        // Preserve the original error if it cannot be annotated.
      }
    }
    throw error;
  }
  if (!Array.isArray(mappings)) {
    throw new Error("SALES_INSIGHT_MAPPING_RESOLUTION_FAILED");
  }
  if (mappings.length === 0) {
    return {
      scope: "SALES_ONLY",
      productMappingId: null,
      mappingVersion: null,
    };
  }
  if (mappings.length > 1) {
    throw new Error("SALES_INSIGHT_MAPPING_AMBIGUOUS");
  }
  const mapping = mappings[0];
  if (
    !isConsistentInsightMapping(mapping, {
      salesProductId,
      ownerUserId,
      salesDatasetId,
    })
  ) {
    throw new Error("SALES_INSIGHT_MAPPING_INCONSISTENT");
  }
  return {
    scope: "MAPPED_COMBINED",
    productMappingId: mapping.id,
    mappingVersion: mapping.version,
  };
}

/**
 * Enqueue durable FORECAST D/W and INSIGHT D stages for every SALES Product
 * in a completed upload run. Must be called inside the finalization transaction.
 * @param {import("@prisma/client").Prisma.TransactionClient} tx
 * @param {{ uploadRunId: string, ownerUserId: string, productIds?: string[] | null }} options
 */
export async function enqueueSalesDownstreamStages(
  tx,
  { uploadRunId, ownerUserId, productIds = null },
) {
  const run = await tx.datasetUploadRun.findFirst({
    where: { id: uploadRunId, ownerUserId },
    include: {
      dataset: {
        select: { id: true, ownerUserId: true, type: true, checksum: true },
      },
    },
  });
  if (
    !run ||
    run.status !== "COMPLETED" ||
    run.datasetType !== "SALES" ||
    run.dataset?.id !== run.datasetId ||
    run.dataset.ownerUserId !== ownerUserId ||
    run.dataset.type !== "SALES"
  ) {
    return [];
  }

  const requestedProductIds =
    productIds === null ? null : [...new Set(productIds)].sort();
  if (requestedProductIds?.length === 0) return [];

  const products = await tx.product.findMany({
    where: {
      datasetId: run.datasetId,
      userId: ownerUserId,
      dataset: { is: { type: "SALES", ownerUserId } },
      ...(requestedProductIds ? { id: { in: requestedProductIds } } : {}),
    },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  if (requestedProductIds && products.length !== requestedProductIds.length) {
    throw new Error("SALES_STAGE_PRODUCT_SCOPE_INVALID");
  }

  const now = new Date();
  const checksum = run.dataset.checksum ?? null;
  const stages = [];
  for (const product of products) {
    const insightContext = await resolveSalesInsightMappingContext(tx, {
      salesProductId: product.id,
      ownerUserId,
      salesDatasetId: run.datasetId,
    });
    const makeStageData = (stageType, frequency, context = {}) => {
      const inputFingerprint = salesStageInputFingerprint({
        uploadRunId: run.id,
        productId: product.id,
        stageType,
        frequency,
        checksum,
        ...(stageType === "INSIGHT" ? context : {}),
      });
      return {
        taskKey: salesStageTaskKey({
          uploadRunId: run.id,
          productId: product.id,
          stageType,
          frequency,
          inputFingerprint,
        }),
        stageType,
        status: "PENDING",
        ownerUserId,
        triggerDatasetId: run.datasetId,
        uploadRunId: run.id,
        subjectDatasetId: run.datasetId,
        subjectProductId: product.id,
        frequency,
        scope: context.scope ?? null,
        productMappingId: context.productMappingId ?? null,
        mappingVersion: context.mappingVersion ?? null,
        inputFingerprint,
        processorVersion: SALES_DOWNSTREAM_PROCESSOR_VERSION,
        retryCycle: 1,
        attemptCount: 0,
        maxAttempts: SALES_DOWNSTREAM_MAX_ATTEMPTS,
        // Every PENDING stage requires a non-null nextAttemptAt. Insight
        // dependency on Daily Forecast is enforced by the claim query EXISTS
        // guard, not by null scheduling.
        nextAttemptAt: now,
      };
    };

    const forecastDaily = await ensureSalesStage(
      tx,
      makeStageData("FORECAST", "D"),
    );
    const forecastWeekly = await ensureSalesStage(
      tx,
      makeStageData("FORECAST", "W"),
    );
    const insightDaily = await ensureSalesStage(
      tx,
      makeStageData("INSIGHT", "D", insightContext),
    );
    stages.push(forecastDaily, forecastWeekly, insightDaily);
  }
  return stages;
}

async function getSalesStagePayload(
  prisma,
  { stageId, retryCycle, attemptNumber, workerToken, stageType },
) {
  if (!Number.isInteger(retryCycle) || retryCycle < 1) {
    throw new TypeError("retryCycle must be a positive integer");
  }
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1) {
    throw new TypeError("attemptNumber must be a positive integer");
  }
  const stage = await prisma.datasetProcessingStage.findFirst({
    where: {
      id: stageId,
      stageType,
      status: "PROCESSING",
      retryCycle,
      attemptCount: attemptNumber,
      workerToken,
      attempts: {
        some: { retryCycle, attemptNumber, workerToken, status: "RUNNING" },
      },
    },
    include: {
      uploadRun: {
        include: {
          dataset: { select: { id: true, ownerUserId: true, type: true } },
        },
      },
      subjectProduct: {
        include: {
          dataset: { select: { id: true, ownerUserId: true, type: true } },
        },
      },
      attempts: {
        where: { retryCycle, attemptNumber, workerToken, status: "RUNNING" },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!stage) return null;

  const run = stage.uploadRun;
  const dataset = stage.subjectProduct?.dataset;
  if (
    stage.ownerUserId !== stage.subjectProduct?.userId ||
    stage.subjectDatasetId !== stage.subjectProduct?.datasetId ||
    stage.triggerDatasetId !== stage.subjectDatasetId ||
    dataset?.id !== stage.subjectDatasetId ||
    dataset.ownerUserId !== stage.ownerUserId ||
    dataset.type !== "SALES" ||
    run?.id !== stage.uploadRunId ||
    run.datasetId !== stage.triggerDatasetId ||
    run.ownerUserId !== stage.ownerUserId ||
    run.datasetType !== "SALES" ||
    run.status !== "COMPLETED" ||
    run.dataset?.type !== "SALES" ||
    run.dataset?.ownerUserId !== stage.ownerUserId
  ) {
    return null;
  }
  if (stageType === "FORECAST" && !["D", "W"].includes(stage.frequency)) {
    return null;
  }
  if (stageType === "INSIGHT") {
    if (stage.frequency !== "D") return null;
    if (!["SALES_ONLY", "MAPPED_COMBINED"].includes(stage.scope)) return null;
    if (stage.scope === "MAPPED_COMBINED") {
      if (
        typeof stage.productMappingId !== "string" ||
        !stage.productMappingId ||
        !Number.isInteger(stage.mappingVersion) ||
        stage.mappingVersion <= 0
      ) {
        return null;
      }
    } else if (stage.productMappingId != null || stage.mappingVersion != null) {
      return null;
    }

    // A stage created before a mapping transition must not generate stale
    // SALES_ONLY output after a mapping becomes VALIDATED (or vice versa).
    const currentMappingContext = await resolveSalesInsightMappingContext(
      prisma,
      {
        salesProductId: stage.subjectProductId,
        ownerUserId: stage.ownerUserId,
        salesDatasetId: stage.subjectDatasetId,
      },
    );
    if (
      currentMappingContext.scope !== stage.scope ||
      currentMappingContext.productMappingId !==
        (stage.productMappingId ?? null) ||
      currentMappingContext.mappingVersion !== (stage.mappingVersion ?? null)
    ) {
      return null;
    }
  }
  return {
    stageId: stage.id,
    attemptId: stage.attempts?.[0]?.id ?? null,
    stageType,
    retryCycle: stage.retryCycle,
    attemptNumber,
    workerToken,
    ownerUserId: stage.ownerUserId,
    uploadRunId: run.id,
    datasetId: stage.subjectDatasetId,
    productId: stage.subjectProductId,
    frequency: stage.frequency,
    scope: stage.scope ?? null,
    productMappingId: stage.productMappingId ?? null,
    mappingVersion: stage.mappingVersion ?? null,
    inputFingerprint: stage.inputFingerprint,
  };
}

export function getForecastStagePayload(prisma, claim) {
  return getSalesStagePayload(prisma, { ...claim, stageType: "FORECAST" });
}

export function getInsightStagePayload(prisma, claim) {
  return getSalesStagePayload(prisma, { ...claim, stageType: "INSIGHT" });
}

export function classifySalesStageFailure({ request, httpStatus } = {}) {
  if (request?.ok === false) {
    const category = request.category;
    if (
      ["missing_secret", "unsafe_service_url", "redirect_rejected"].includes(
        category,
      )
    ) {
      return {
        permanent: true,
        errorCategory: "invalid_input",
        errorCode: `internal_${category}`,
      };
    }
    if (["timeout", "service_unavailable"].includes(category)) {
      return {
        permanent: false,
        errorCategory: "dependency_unavailable",
        errorCode: `internal_${category}`,
      };
    }
    return {
      permanent: true,
      errorCategory: "invalid_input",
      errorCode: "internal_request_invalid",
    };
  }
  if (
    httpStatus === 408 ||
    httpStatus === 425 ||
    httpStatus === 429 ||
    (httpStatus !== undefined && httpStatus >= 500)
  ) {
    return {
      permanent: false,
      errorCategory: "dependency_unavailable",
      errorCode: `http_${httpStatus}`,
    };
  }
  if (httpStatus !== undefined && httpStatus >= 400) {
    return {
      permanent: true,
      errorCategory: "invalid_input",
      errorCode: `http_${httpStatus}`,
    };
  }
  return {
    permanent: false,
    errorCategory: "processing_error",
    errorCode: "sales_stage_processing_error",
  };
}

async function cancelResponseBody(response) {
  if (!response?.body || response.body.locked) return;
  try {
    await response.body.cancel();
  } catch {
    // The body may already have been consumed or canceled by the transport.
  }
}

async function requestWithLeaseHeartbeat({
  prisma,
  claim,
  payload,
  requestStage,
  heartbeatIntervalMs,
  signal,
}) {
  const controller = new AbortController();
  let finished = false;
  let claimIsLost = false;
  let timer = null;
  let heartbeatInFlight = null;
  let resolveClaimLost;
  const claimLost = new Promise((resolve) => {
    resolveClaimLost = resolve;
  });
  let resolveInterrupted;
  const interrupted = new Promise((resolve) => {
    resolveInterrupted = resolve;
  });
  const onAbort = () => {
    controller.abort();
    resolveInterrupted();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const stopTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const renewLease = async () => {
    if (finished || claimIsLost) return;
    let renewed = false;
    try {
      renewed = await heartbeatDatasetProcessingStage(prisma, claim);
    } catch {
      renewed = false;
    }
    if (!renewed) {
      claimIsLost = true;
      stopTimer();
      controller.abort();
      resolveClaimLost();
      return;
    }
    if (!finished && !claimIsLost) {
      timer = setTimeout(() => {
        heartbeatInFlight = renewLease();
      }, heartbeatIntervalMs);
    }
  };

  timer = setTimeout(() => {
    heartbeatInFlight = renewLease();
  }, heartbeatIntervalMs);

  const requestPromise = Promise.resolve().then(() =>
    requestStage({ ...payload, signal: controller.signal }),
  );
  const outcome = await Promise.race([
    requestPromise.then(
      (request) => ({ kind: "request", request }),
      (error) => ({ kind: "error", error }),
    ),
    claimLost.then(() => ({ kind: "stale" })),
    interrupted.then(() => ({ kind: "interrupted" })),
  ]);

  finished = true;
  stopTimer();
  if (heartbeatInFlight) await heartbeatInFlight;
  signal?.removeEventListener("abort", onAbort);
  if (outcome.kind === "interrupted" || signal?.aborted) {
    return { interrupted: true };
  }
  if (outcome.kind === "stale" || claimIsLost) return { stale: true };
  if (outcome.kind === "error") {
    return {
      requestError: outcome.error ?? new Error("sales_stage_request_failed"),
    };
  }
  return { request: outcome.request };
}

async function hasCommittedForecastAttempt(prisma, payload) {
  if (
    typeof payload?.attemptId !== "string" ||
    !payload.attemptId ||
    typeof prisma.prediction?.count !== "function"
  )
    return null;

  try {
    const count = await prisma.prediction.count({
      where: { successfulAttemptId: payload.attemptId },
    });
    return count > 0;
  } catch {
    return null;
  }
}

async function processNextSalesStage({
  prisma,
  stageType,
  stageId = null,
  requestStage,
  requestFailedError,
  getPayload,
  heartbeatIntervalMs = 30_000,
  onClaim,
  signal,
}) {
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1) {
    throw new TypeError("heartbeatIntervalMs must be a positive integer");
  }
  if (typeof requestStage !== "function") {
    throw new TypeError("requestStage must be a function");
  }
  if (onClaim !== undefined && typeof onClaim !== "function") {
    throw new TypeError("onClaim must be a function when provided");
  }
  if (signal?.aborted) return { status: "interrupted" };

  const claim = await claimDatasetProcessingStage(prisma, {
    stageType,
    stageId,
  });
  if (!claim) return { status: "idle" };
  onClaim?.({
    stageId: claim.stageId,
    retryCycle: claim.retryCycle,
    attemptNumber: claim.attemptNumber,
  });
  if (signal?.aborted) return { status: "interrupted" };
  if (!(await heartbeatDatasetProcessingStage(prisma, claim))) {
    return { status: "stale" };
  }
  if (signal?.aborted) return { status: "interrupted" };

  let payload;
  try {
    payload = await getPayload(prisma, claim);
  } catch {
    if (signal?.aborted) return { status: "interrupted" };
    const failure = {
      permanent: false,
      errorCategory: "dependency_unavailable",
    };
    await failDatasetProcessingStage(prisma, { ...claim, ...failure });
    return {
      status: "failed",
      stageType,
      ...failure,
      error: "payload_unavailable",
    };
  }
  if (!payload) {
    const failure = { permanent: true, errorCategory: "invalid_input" };
    await failDatasetProcessingStage(prisma, { ...claim, ...failure });
    return { status: "failed", stageType, ...failure };
  }
  if (signal?.aborted) return { status: "interrupted" };
  if (!(await heartbeatDatasetProcessingStage(prisma, claim))) {
    return { status: "stale" };
  }
  if (signal?.aborted) return { status: "interrupted" };

  let failure = null;
  let requestError = null;
  try {
    const leaseRequest = await requestWithLeaseHeartbeat({
      prisma,
      claim,
      payload,
      requestStage,
      heartbeatIntervalMs,
      signal,
    });
    if (leaseRequest.interrupted) return { status: "interrupted" };
    if (leaseRequest.stale) return { status: "stale" };
    if (leaseRequest.requestError) {
      requestError = leaseRequest.requestError;
      failure = classifySalesStageFailure();
    } else {
      const request = leaseRequest.request;
      if (!request?.ok) {
        failure = classifySalesStageFailure({ request });
      } else if (!request.response?.ok) {
        await cancelResponseBody(request.response);
        failure = classifySalesStageFailure({
          httpStatus: request.response?.status,
        });
      } else {
        await cancelResponseBody(request.response);
      }
    }
  } catch (error) {
    if (signal?.aborted) return { status: "interrupted" };
    requestError = error;
    failure = classifySalesStageFailure();
  }

  if (failure) {
    if (signal?.aborted) return { status: "interrupted" };

    if (stageType === "FORECAST") {
      const committed = await hasCommittedForecastAttempt(prisma, payload);

      if (committed === true) {
        await completeDatasetProcessingStage(prisma, claim);
        return {
          status: "success",
          stageType,
          productId: payload.productId,
          frequency: payload.frequency,
          recoveredAfterBackendCommit: true,
        };
      }

      if (committed === null) {
        return {
          status: "reconciliation_pending",
          stageType,
          productId: payload.productId,
          frequency: payload.frequency,
        };
      }
    }

    await failDatasetProcessingStage(prisma, { ...claim, ...failure });
    return {
      status: "failed",
      stageType,
      productId: payload.productId,
      frequency: payload.frequency,
      ...failure,
      ...(requestError ? { error: requestFailedError } : {}),
    };
  }

  // Finalization is deliberately outside the request catch.
  // Ownership/fencing errors must propagate, not trigger another finalization.
  if (signal?.aborted) return { status: "interrupted" };
  await completeDatasetProcessingStage(prisma, claim);
  return {
    status: "success",
    stageType,
    productId: payload.productId,
    frequency: payload.frequency,
  };
}

export async function processNextForecastStage({
  prisma,
  stageId = null,
  requestForecast,
  heartbeatIntervalMs = 30_000,
  onClaim,
  signal,
}) {
  return processNextSalesStage({
    prisma,
    stageType: "FORECAST",
    stageId,
    requestStage: requestForecast,
    requestFailedError: "forecast_request_failed",
    getPayload: getForecastStagePayload,
    heartbeatIntervalMs,
    onClaim,
    signal,
  });
}

export async function processNextInsightStage({
  prisma,
  stageId = null,
  requestInsight,
  heartbeatIntervalMs = 30_000,
  onClaim,
  signal,
}) {
  return processNextSalesStage({
    prisma,
    stageType: "INSIGHT",
    stageId,
    requestStage: requestInsight,
    requestFailedError: "insight_request_failed",
    getPayload: getInsightStagePayload,
    heartbeatIntervalMs,
    onClaim,
    signal,
  });
}
