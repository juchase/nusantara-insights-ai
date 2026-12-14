import { createHash } from "node:crypto";
import { lockKeywordSummaryProducts } from "./keyword-summary-lock.mjs";
import {
  claimDatasetProcessingStage,
  completeDatasetProcessingStage,
  failDatasetProcessingStage,
  heartbeatDatasetProcessingStage,
  KEYWORD_SUMMARY_MAX_ATTEMPTS,
} from "./dataset-processing-stage-worker.mjs";

/** @typedef {"stale_claim" | "stale_input" | "invalid_input" | "dependency_unavailable" | "processing_error"} KeywordSummaryErrorCategory */
/** @typedef {{ stageId: string, retryCycle: number, attemptNumber: number, workerToken: string, ownerUserId: string, uploadRunId: string, datasetId: string, productId: string, productName: string, inputFingerprint: string, signal: AbortSignal }} KeywordSummaryRequestPayload */
/** @typedef {{ ok: true, response: Response } | { ok: false, category: "missing_secret" | "unsafe_service_url" | "redirect_rejected" | "timeout" | "service_unavailable", upstreamStatus?: number }} KeywordSummaryRequestResult */
/** @typedef {{ status: "idle" | "interrupted" | "stale", productId?: string, errorCategory?: KeywordSummaryErrorCategory, errorCode?: string, error?: string, permanent?: boolean } | { status: "failed", permanent: boolean, errorCategory: KeywordSummaryErrorCategory, productId?: string, errorCode?: string, error?: string } | { status: "success", productId: string }} KeywordSummaryStageResult */

export const KEYWORD_SUMMARY_PROCESSOR_VERSION = "keyword-summary-v1";

function assertKeywordSummaryMaxAttempts(maxAttempts) {
  if (
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > KEYWORD_SUMMARY_MAX_ATTEMPTS
  ) {
    throw new Error("KEYWORD_STAGE_RETRY_CONFIG_INVALID");
  }
}

async function cancelResponseBody(response) {
  if (!response?.body || response.body.locked) return;
  try {
    await response.body.cancel();
  } catch {
    // The body may already have been consumed or canceled by the transport.
  }
}

export function keywordSummaryTaskKey(
  uploadRunId,
  productId,
  inputFingerprint,
) {
  return `mf02:keyword_summary:${uploadRunId}:${productId}:${inputFingerprint}`;
}

export function keywordSummaryInputFingerprint({ productName, reviews }) {
  const canonical = {
    productName: productName ?? "",
    reviews: [...reviews]
      .map(({ id, reviewText, sentiment }) => ({ id, reviewText, sentiment }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * @param {import("@prisma/client").Prisma.TransactionClient} tx
 * @param {{ uploadRunId: string, ownerUserId: string, productIds?: string[] | null, productLocksHeld: boolean }} options
 */
async function enqueueKeywordSummaryStagesInternal(
  tx,
  { uploadRunId, ownerUserId, productIds = null, productLocksHeld },
) {
  const run = await tx.datasetUploadRun.findFirst({
    where: { id: uploadRunId, ownerUserId },
    include: {
      dataset: { select: { id: true, ownerUserId: true, type: true } },
    },
  });
  if (
    !run ||
    run.status !== "COMPLETED" ||
    run.datasetType !== "REVIEW" ||
    run.dataset?.id !== run.datasetId ||
    run.dataset.ownerUserId !== ownerUserId ||
    run.dataset.type !== "REVIEW"
  )
    return [];

  const requestedProductIds =
    productIds === null ? null : [...new Set(productIds)].sort();
  if (requestedProductIds?.length === 0) return [];
  const productScope = {
    datasetId: run.datasetId,
    userId: ownerUserId,
    dataset: { is: { type: "REVIEW", ownerUserId } },
    ...(requestedProductIds ? { id: { in: requestedProductIds } } : {}),
  };
  const productRefs = await tx.product.findMany({
    where: productScope,
    orderBy: { id: "asc" },
    select: { id: true },
  });
  if (
    requestedProductIds &&
    productRefs.length !== requestedProductIds.length
  ) {
    throw new Error("KEYWORD_STAGE_PRODUCT_SCOPE_INVALID");
  }
  if (!productLocksHeld)
    await lockKeywordSummaryProducts(
      tx,
      productRefs.map(({ id }) => id),
    );

  const products = await tx.product.findMany({
    where: productScope,
    orderBy: { id: "asc" },
    include: {
      reviews: {
        where: { sentiment: { in: ["negative", "neutral"] } },
        orderBy: { id: "asc" },
        select: { id: true, reviewText: true, sentiment: true },
      },
    },
  });

  const stages = [];
  for (const product of products) {
    const inputFingerprint = keywordSummaryInputFingerprint({
      productName: product.name,
      reviews: product.reviews,
    });
    const taskKey = keywordSummaryTaskKey(run.id, product.id, inputFingerprint);
    const existing = await tx.datasetProcessingStage.findUnique({
      where: { taskKey },
    });
    if (existing) {
      assertKeywordSummaryMaxAttempts(existing.maxAttempts);
      if (
        existing.inputFingerprint !== inputFingerprint ||
        existing.subjectProductId !== product.id ||
        existing.uploadRunId !== run.id
      ) {
        throw new Error("KEYWORD_STAGE_FINGERPRINT_CONFLICT");
      }
      stages.push(existing);
      continue;
    }
    assertKeywordSummaryMaxAttempts(KEYWORD_SUMMARY_MAX_ATTEMPTS);
    stages.push(
      await tx.datasetProcessingStage.create({
        data: {
          taskKey,
          stageType: "KEYWORD_SUMMARY",
          status: "PENDING",
          ownerUserId,
          triggerDatasetId: run.datasetId,
          uploadRunId: run.id,
          subjectDatasetId: run.datasetId,
          subjectProductId: product.id,
          inputFingerprint,
          processorVersion: KEYWORD_SUMMARY_PROCESSOR_VERSION,
          retryCycle: 1,
          attemptCount: 0,
          maxAttempts: KEYWORD_SUMMARY_MAX_ATTEMPTS,
        },
      }),
    );
  }
  return stages;
}

/**
 * Must be called inside the upload run finalization transaction.
 * @param {import("@prisma/client").Prisma.TransactionClient} tx
 * @param {{ uploadRunId: string, ownerUserId: string, productIds?: string[] | null }} options
 */
export async function enqueueKeywordSummaryStages(
  tx,
  { uploadRunId, ownerUserId, productIds = null },
) {
  return enqueueKeywordSummaryStagesInternal(tx, {
    uploadRunId,
    ownerUserId,
    productIds,
    productLocksHeld: false,
  });
}

/** Creates a Review and its durable stage atomically when the Dataset has an upload run. */
export async function createReviewAndEnqueueKeywordSummaryStage(
  prisma,
  { ownerUserId, productId, reviewData },
) {
  return prisma.$transaction(async (tx) => {
    await lockKeywordSummaryProducts(tx, [productId]);
    const product = await tx.product.findFirst({
      where: {
        id: productId,
        userId: ownerUserId,
        dataset: { is: { type: "REVIEW", ownerUserId } },
      },
      select: { id: true, datasetId: true },
    });
    if (!product) throw new Error("KEYWORD_STAGE_PRODUCT_SCOPE_INVALID");

    const review = await tx.review.create({
      data: { ...reviewData, productId },
    });
    const run = await tx.datasetUploadRun.findFirst({
      where: {
        datasetId: product.datasetId,
        ownerUserId,
        datasetType: "REVIEW",
        status: "COMPLETED",
      },
      orderBy: { completedAt: "desc" },
      select: { id: true },
    });
    if (!run)
      return { review, stage: null, enqueueStatus: "no_completed_upload_run" };

    const [stage] = await enqueueKeywordSummaryStagesInternal(tx, {
      uploadRunId: run.id,
      ownerUserId,
      productIds: [productId],
      productLocksHeld: true,
    });
    return {
      review,
      stage: stage ?? null,
      enqueueStatus: stage ? "queued" : "not_enqueued",
    };
  });
}

export async function getKeywordSummaryStagePayload(
  prisma,
  { stageId, retryCycle, attemptNumber, workerToken },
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
      stageType: "KEYWORD_SUMMARY",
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
    dataset.type !== "REVIEW" ||
    run?.id !== stage.uploadRunId ||
    run.datasetId !== stage.triggerDatasetId ||
    run.ownerUserId !== stage.ownerUserId ||
    run.datasetType !== "REVIEW" ||
    run.status !== "COMPLETED" ||
    run.dataset?.type !== "REVIEW" ||
    run.dataset?.ownerUserId !== stage.ownerUserId
  )
    return null;
  return {
    stageId: stage.id,
    retryCycle: stage.retryCycle,
    attemptNumber,
    workerToken,
    ownerUserId: stage.ownerUserId,
    uploadRunId: run.id,
    datasetId: stage.subjectDatasetId,
    productId: stage.subjectProductId,
    productName: stage.subjectProduct.name,
    inputFingerprint: stage.inputFingerprint,
  };
}

export function classifyKeywordSummaryFailure({
  request,
  httpStatus,
  body,
} = {}) {
  const serviceCode = body?.detail?.code;
  if (serviceCode === "stale_claim") {
    return { permanent: true, errorCategory: "stale_claim", staleClaim: true };
  }
  const safeServiceCodes = new Set([
    "input_fingerprint_mismatch",
    "invalid_input_fingerprint",
    "product_not_found",
    "review_product_required",
    "database_unavailable",
    "keyword_dependency_unavailable",
    "keyword_processing_failed",
  ]);
  const stableServiceCode = safeServiceCodes.has(serviceCode)
    ? serviceCode
    : null;
  if (serviceCode === "input_fingerprint_mismatch") {
    return {
      permanent: true,
      errorCategory: "stale_input",
      errorCode: serviceCode,
    };
  }
  if (
    [
      "invalid_input_fingerprint",
      "product_not_found",
      "review_product_required",
    ].includes(serviceCode)
  ) {
    return {
      permanent: true,
      errorCategory: "invalid_input",
      errorCode: serviceCode,
    };
  }
  if (
    [
      "database_unavailable",
      "keyword_dependency_unavailable",
      "keyword_processing_failed",
    ].includes(serviceCode)
  ) {
    return {
      permanent: false,
      errorCategory: "dependency_unavailable",
      errorCode: serviceCode,
    };
  }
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
      errorCode: stableServiceCode ?? `http_${httpStatus}`,
    };
  }
  return {
    permanent: false,
    errorCategory: "processing_error",
    errorCode: "keyword_processing_error",
  };
}

async function requestWithLeaseHeartbeat({
  prisma,
  claim,
  payload,
  requestKeywordSummary,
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
    requestKeywordSummary({ ...payload, signal: controller.signal }),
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
  if (outcome.kind === "interrupted" || signal?.aborted) return { interrupted: true };
  if (outcome.kind === "stale" || claimIsLost) return { stale: true };
  if (outcome.kind === "error") return { requestError: outcome.error ?? new Error("keyword_request_failed") };
  return { request: outcome.request };
}

/**
 * Claims and processes one due KEYWORD_SUMMARY stage.
 * @param {{ prisma: import("@prisma/client").PrismaClient, stageId?: string | null, requestKeywordSummary: (payload: KeywordSummaryRequestPayload) => Promise<KeywordSummaryRequestResult>, heartbeatIntervalMs?: number, onClaim?: (claim: { stageId: string, retryCycle: number, attemptNumber: number }) => void, signal?: AbortSignal }} options
 * @returns {Promise<KeywordSummaryStageResult>}
 */
export async function processNextKeywordSummaryStage({
  prisma,
  stageId = null,
  requestKeywordSummary,
  heartbeatIntervalMs = 30_000,
  onClaim,
  signal,
}) {
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1) {
    throw new TypeError("heartbeatIntervalMs must be a positive integer");
  }
  if (onClaim !== undefined && typeof onClaim !== "function") {
    throw new TypeError("onClaim must be a function when provided");
  }
  if (signal?.aborted) return { status: "interrupted" };
  const claim = await claimDatasetProcessingStage(prisma, {
    stageType: "KEYWORD_SUMMARY",
    stageId,
  });
  if (!claim) return { status: "idle" };
  onClaim?.({
    stageId: claim.stageId,
    retryCycle: claim.retryCycle,
    attemptNumber: claim.attemptNumber,
  });
  if (signal?.aborted) return { status: "interrupted" };
  if (!(await heartbeatDatasetProcessingStage(prisma, claim)))
    return { status: "stale" };
  if (signal?.aborted) return { status: "interrupted" };

  let payload;
  try {
    payload = await getKeywordSummaryStagePayload(prisma, claim);
  } catch {
    if (signal?.aborted) return { status: "interrupted" };
    const failure = {
      permanent: false,
      errorCategory: "dependency_unavailable",
    };
    await failDatasetProcessingStage(prisma, { ...claim, ...failure });
    return {
      status: "failed",
      ...failure,
      error: "payload_unavailable",
    };
  }

  if (!payload) {
    const failure = { permanent: true, errorCategory: "invalid_input" };
    await failDatasetProcessingStage(prisma, { ...claim, ...failure });
    return { status: "failed", ...failure };
  }
  if (signal?.aborted) return { status: "interrupted" };

  let failure = null;
  let requestError = null;
  if (!(await heartbeatDatasetProcessingStage(prisma, claim)))
    return { status: "stale" };
  if (signal?.aborted) return { status: "interrupted" };

  try {
    const leaseRequest = await requestWithLeaseHeartbeat({
      prisma,
      claim,
      payload,
      requestKeywordSummary,
      heartbeatIntervalMs,
      signal,
    });
    if (leaseRequest.interrupted) return { status: "interrupted" };
    if (leaseRequest.stale) return { status: "stale" };
    if (leaseRequest.requestError) {
      requestError = leaseRequest.requestError;
      failure = classifyKeywordSummaryFailure();
    }
    const request = leaseRequest.request;
    if (failure) {
      // The request failed; preserve the normal retry/finalization path below.
    } else if (!request?.ok) {
      failure = classifyKeywordSummaryFailure({ request });
    } else if (!request.response?.ok) {
      let body = null;
      try {
        body = await request.response.json();
      } catch {
        // Non-JSON upstream error response.
      }
      await cancelResponseBody(request.response);
      failure = classifyKeywordSummaryFailure({
        httpStatus: request.response?.status,
        body,
      });
    } else {
      await cancelResponseBody(request.response);
    }
  } catch (error) {
    if (signal?.aborted) return { status: "interrupted" };
    requestError = error;
    failure = classifyKeywordSummaryFailure();
  }

  if (failure) {
    if (signal?.aborted) return { status: "interrupted" };
    if (failure.staleClaim) {
      return {
        status: "stale",
        productId: payload.productId,
        errorCode: "stale_claim",
      };
    }
    await failDatasetProcessingStage(prisma, { ...claim, ...failure });
    return {
      status: "failed",
      productId: payload.productId,
      ...failure,
      ...(requestError ? { error: "keyword_request_failed" } : {}),
    };
  }

  // Finalization is deliberately outside the request catch.
  // Ownership/fencing errors must propagate, not trigger another finalization.
  if (signal?.aborted) return { status: "interrupted" };
  await completeDatasetProcessingStage(prisma, claim);
  return { status: "success", productId: payload.productId };
}
