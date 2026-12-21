import { randomUUID } from "node:crypto";

export const STAGE_WORKER_LEASE_MS = 5 * 60 * 1000;
export const STAGE_RETRY_DELAYS_MS = [60_000, 300_000, 900_000];
export const KEYWORD_SUMMARY_MAX_ATTEMPTS = 4;

const safeCategories = new Set([
  "invalid_input",
  "stale_input",
  "dependency_unavailable",
  "processing_error",
  "unexpected",
  "lease_expired",
]);

function safeErrorCategory(value) {
  return safeCategories.has(value) ? value : "unexpected";
}

function assertKeywordSummaryRetryConfig(stage) {
  if (stage.stageType === "KEYWORD_SUMMARY"
    && (!Number.isInteger(stage.maxAttempts) || stage.maxAttempts < 1 || stage.maxAttempts > KEYWORD_SUMMARY_MAX_ATTEMPTS)) {
    throw new Error("KEYWORD_STAGE_RETRY_CONFIG_INVALID");
  }
}

function assertRetryCycle(retryCycle) {
  if (!Number.isInteger(retryCycle) || retryCycle < 1) {
    throw new TypeError("retryCycle must be a positive integer");
  }
}

function assertWorkerIdentity({ stageId, retryCycle, workerToken }) {
  if (typeof stageId !== "string" || !stageId) {
    throw new TypeError("stageId must be a non-empty string");
  }
  assertRetryCycle(retryCycle);
  if (typeof workerToken !== "string" || !workerToken) {
    throw new TypeError("workerToken must be a non-empty string");
  }
}

async function lockOwnedStage(tx, { stageId, retryCycle, workerToken }) {
  assertWorkerIdentity({ stageId, retryCycle, workerToken });
  const rows = await tx.$queryRaw`
    SELECT "id", "retryCycle", "attemptCount", "maxAttempts", "workerToken", "stageType",
           "ownerUserId", "uploadRunId", "subjectDatasetId", "subjectProductId", "frequency"
    FROM "DatasetProcessingStage"
    WHERE "id" = ${stageId}
      AND "status" = 'PROCESSING'::"DatasetProcessingStageStatus"
      AND "retryCycle" = ${retryCycle}
      AND "workerToken" = ${workerToken}
      AND "leaseExpiresAt" > clock_timestamp()
    FOR UPDATE
  `;
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("STAGE_CLAIM_LOST");
  return rows[0];
}

export async function claimDatasetProcessingStage(prisma, { leaseMs = STAGE_WORKER_LEASE_MS, stageType = null, stageId = null } = {}) {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) throw new TypeError("leaseMs must be a positive integer");
  if (stageType !== null && !["SENTIMENT", "KEYWORD_SUMMARY", "FORECAST", "INSIGHT"].includes(stageType))
    throw new TypeError("stageType is invalid");
  if (stageId !== null && (typeof stageId !== "string" || !stageId)) throw new TypeError("stageId is invalid");
  const workerToken = randomUUID();
  return prisma.$transaction(async (tx) => {
    if (stageType === "KEYWORD_SUMMARY") {
      const invalid = await tx.$queryRaw`
        SELECT "id"
        FROM "DatasetProcessingStage"
        WHERE "stageType" = 'KEYWORD_SUMMARY'::"DatasetProcessingStageType"
          AND "status" = 'PENDING'::"DatasetProcessingStageStatus"
          AND ("maxAttempts" < 1 OR "maxAttempts" > ${KEYWORD_SUMMARY_MAX_ATTEMPTS})
          AND (${stageId}::text IS NULL OR "id" = ${stageId})
        LIMIT 1
      `;
      if (invalid.length) throw new Error("KEYWORD_STAGE_RETRY_CONFIG_INVALID");
    }
    const rows = await tx.$queryRaw`
      SELECT "id", "retryCycle", "attemptCount", "maxAttempts", "stageType"
      FROM "DatasetProcessingStage"
      WHERE "status" = 'PENDING'::"DatasetProcessingStageStatus"
        AND (${stageType}::"DatasetProcessingStageType" IS NULL OR "stageType" = ${stageType}::"DatasetProcessingStageType")
        AND (${stageId}::text IS NULL OR "id" = ${stageId})
        AND "nextAttemptAt" <= clock_timestamp()
        AND "attemptCount" < "maxAttempts"
        AND (
          "stageType" <> 'INSIGHT'::"DatasetProcessingStageType"
          OR EXISTS (
            SELECT 1
            FROM "DatasetProcessingStage" f
            WHERE f."uploadRunId" = "DatasetProcessingStage"."uploadRunId"
              AND f."ownerUserId" = "DatasetProcessingStage"."ownerUserId"
              AND f."subjectDatasetId" = "DatasetProcessingStage"."subjectDatasetId"
              AND f."subjectProductId" = "DatasetProcessingStage"."subjectProductId"
              AND f."stageType" = 'FORECAST'::"DatasetProcessingStageType"
              AND f."frequency" = 'D'::"ForecastFrequency"
              AND f."status" = 'COMPLETED'::"DatasetProcessingStageStatus"
          )
        )
      ORDER BY "nextAttemptAt", "createdAt", "id"
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `;
    if (!Array.isArray(rows) || rows.length !== 1) return null;
    const stage = rows[0];
    assertKeywordSummaryRetryConfig(stage);
    const attemptNumber = stage.attemptCount + 1;
    assertRetryCycle(stage.retryCycle);
    let attemptKind = attemptNumber === 1 ? "INITIAL" : "AUTOMATIC_RETRY";
    let requester = null;
    if (stage.retryCycle > 1 && attemptNumber === 1) {
      const retryRequest = await tx.datasetProcessingStageRetryRequest.findUnique({
        where: { stageId_retryCycle: { stageId: stage.id, retryCycle: stage.retryCycle } },
        select: { retryCycle: true, requestedByUserId: true, requestedByUserRef: true },
      });
      if (!retryRequest || retryRequest.retryCycle !== stage.retryCycle
        || typeof retryRequest.requestedByUserId !== "string" || !retryRequest.requestedByUserId
        || (retryRequest.requestedByUserRef !== null
          && retryRequest.requestedByUserRef !== retryRequest.requestedByUserId)) {
        throw new Error("MANUAL_RETRY_REQUEST_MISSING");
      }
      attemptKind = "MANUAL_RETRY";
      requester = {
        requestedByUserId: retryRequest.requestedByUserId,
        requestedByUserRef: retryRequest.requestedByUserRef,
      };
    }
    await tx.datasetProcessingStageAttempt.create({ data: {
      stageId: stage.id, retryCycle: stage.retryCycle, attemptNumber, attemptKind,
      status: "RUNNING", workerToken, terminal: false,
      ...requester,
    } });
    const updated = await tx.$executeRaw`
      UPDATE "DatasetProcessingStage"
      SET "status" = 'PROCESSING'::"DatasetProcessingStageStatus",
          "attemptCount" = ${attemptNumber},
          "workerToken" = ${workerToken},
          "leaseExpiresAt" = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
          "heartbeatAt" = clock_timestamp(),
          "startedAt" = COALESCE("startedAt", clock_timestamp()),
          "completedAt" = NULL,
          "nextAttemptAt" = NULL,
          "errorCategory" = NULL,
          "updatedAt" = clock_timestamp()
      WHERE "id" = ${stage.id}
        AND "status" = 'PENDING'::"DatasetProcessingStageStatus"
        AND "retryCycle" = ${stage.retryCycle} AND "attemptCount" = ${stage.attemptCount}
        AND "nextAttemptAt" <= clock_timestamp()
    `;
    if (updated !== 1) throw new Error("STAGE_CLAIM_LOST");
    return { stageId: stage.id, retryCycle: stage.retryCycle, attemptNumber, workerToken, leaseMs };
  });
}

export async function heartbeatDatasetProcessingStage(prisma, { stageId, retryCycle, workerToken, leaseMs = STAGE_WORKER_LEASE_MS }) {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) throw new TypeError("leaseMs must be a positive integer");
  assertWorkerIdentity({ stageId, retryCycle, workerToken });
  return prisma.$transaction(async (tx) => {
    const stages = await tx.$queryRaw`
      SELECT "id", "retryCycle", "attemptCount", "workerToken"
      FROM "DatasetProcessingStage"
      WHERE "id" = ${stageId}
        AND "retryCycle" = ${retryCycle}
        AND "workerToken" = ${workerToken}
        AND "status" = 'PROCESSING'::"DatasetProcessingStageStatus"
        AND "leaseExpiresAt" > clock_timestamp()
      FOR UPDATE
    `;
    if (!Array.isArray(stages) || stages.length !== 1) return false;
    const stage = stages[0];

    const attempts = await tx.$queryRaw`
      SELECT "id"
      FROM "DatasetProcessingStageAttempt"
      WHERE "stageId" = ${stageId}
        AND "retryCycle" = ${retryCycle}
        AND "attemptNumber" = ${stage.attemptCount}
        AND "workerToken" = ${workerToken}
        AND "status" = 'RUNNING'::"DownstreamAttemptStatus"
      FOR UPDATE
    `;
    if (!Array.isArray(attempts) || attempts.length !== 1) return false;

    const updated = await tx.$executeRaw`
      UPDATE "DatasetProcessingStage"
      SET "heartbeatAt" = clock_timestamp(),
          "leaseExpiresAt" = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
          "updatedAt" = clock_timestamp()
      WHERE "id" = ${stageId}
        AND "retryCycle" = ${retryCycle}
        AND "attemptCount" = ${stage.attemptCount}
        AND "workerToken" = ${workerToken}
        AND "status" = 'PROCESSING'::"DatasetProcessingStageStatus"
        AND "leaseExpiresAt" > clock_timestamp()
    `;
    return updated === 1;
  });
}

export async function completeDatasetProcessingStage(prisma, { stageId, retryCycle, workerToken }) {
  assertWorkerIdentity({ stageId, retryCycle, workerToken });
  return prisma.$transaction(async (tx) => {
    const stage = await lockOwnedStage(tx, { stageId, retryCycle, workerToken });
    const [{ dbNow }] = await tx.$queryRaw`SELECT clock_timestamp() AS "dbNow"`;
    const attempt = await tx.datasetProcessingStageAttempt.updateMany({
      where: { stageId, retryCycle, attemptNumber: stage.attemptCount, workerToken, status: "RUNNING" },
      data: { status: "SUCCEEDED", terminal: true, finishedAt: dbNow, errorCategory: null },
    });
    if (attempt.count !== 1) throw new Error("STAGE_ATTEMPT_CLAIM_LOST");
    const updated = await tx.datasetProcessingStage.updateMany({
      where: { id: stageId, retryCycle, attemptCount: stage.attemptCount, workerToken, status: "PROCESSING" },
      data: { status: "COMPLETED", completedAt: dbNow, workerToken: null, leaseExpiresAt: null,
        heartbeatAt: null, nextAttemptAt: null, errorCategory: null },
    });
    if (updated.count !== 1) throw new Error("STAGE_CLAIM_LOST");
    return true;
  });
}

async function finalizeFailure(tx, stage, { stageId, workerToken, permanent, errorCategory }) {
  assertKeywordSummaryRetryConfig(stage);
  const retryCycle = stage.retryCycle;
  assertRetryCycle(retryCycle);
  const attemptNumber = stage.attemptCount;
  if (stage.stageType === "KEYWORD_SUMMARY" && (!Number.isInteger(attemptNumber)
    || attemptNumber < 1 || attemptNumber > stage.maxAttempts)) {
    throw new Error("KEYWORD_STAGE_ATTEMPT_STATE_INVALID");
  }
  const terminal = permanent || attemptNumber >= stage.maxAttempts;
  const category = safeErrorCategory(errorCategory);
  const delayMs = terminal ? null : STAGE_RETRY_DELAYS_MS[attemptNumber - 1];
  const [clock] = await tx.$queryRaw`
    SELECT clock_timestamp() AS "dbNow",
      CASE WHEN ${delayMs}::integer IS NULL THEN NULL
        ELSE clock_timestamp() + (${delayMs}::integer * interval '1 millisecond') END AS "nextAttemptAt"
  `;
  const attempt = await tx.datasetProcessingStageAttempt.updateMany({
    where: { stageId, retryCycle, attemptNumber, workerToken, status: "RUNNING" },
    data: { status: permanent ? "PERMANENT_FAILED" : "TRANSIENT_FAILED", terminal,
      finishedAt: clock.dbNow, errorCategory: category },
  });
  if (attempt.count !== 1) throw new Error("STAGE_ATTEMPT_CLAIM_LOST");
  const nextAttemptAt = clock.nextAttemptAt;
  const updated = await tx.datasetProcessingStage.updateMany({
    where: { id: stageId, retryCycle, attemptCount: attemptNumber, workerToken, status: "PROCESSING" },
    data: { status: terminal ? "FAILED" : "PENDING", workerToken: null, leaseExpiresAt: null,
      heartbeatAt: null, completedAt: null, nextAttemptAt, errorCategory: category },
  });
  if (updated.count !== 1) throw new Error("STAGE_CLAIM_LOST");
  return { terminal, nextAttemptAt };
}

export async function failDatasetProcessingStage(prisma, { stageId, retryCycle, workerToken, permanent = false, errorCategory }) {
  assertWorkerIdentity({ stageId, retryCycle, workerToken });
  return prisma.$transaction(async (tx) => {
    const stage = await lockOwnedStage(tx, { stageId, retryCycle, workerToken });
    return finalizeFailure(tx, stage, { stageId, workerToken, permanent, errorCategory });
  });
}

export async function recoverExpiredDatasetProcessingStages(prisma, { limit = 50, stageType = null, stageIds = null } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new TypeError("limit must be between 1 and 500");
  if (stageType !== null && !["SENTIMENT", "KEYWORD_SUMMARY", "FORECAST", "INSIGHT"].includes(stageType))
    throw new TypeError("stageType is invalid");
  if (stageIds !== null && (!Array.isArray(stageIds) || stageIds.some((id) => typeof id !== "string" || id.length === 0)))
    throw new TypeError("stageIds must be null or an array of non-empty strings");
  const scopedStageIds = stageIds === null ? null : [...new Set(stageIds)];
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT s."id", s."retryCycle", s."attemptCount", s."maxAttempts",
             s."workerToken", s."stageType", a."id" AS "attemptId"
      FROM "DatasetProcessingStage" s
      JOIN "DatasetProcessingStageAttempt" a
        ON a."stageId" = s."id"
        AND a."retryCycle" = s."retryCycle"
        AND a."attemptNumber" = s."attemptCount"
        AND a."workerToken" = s."workerToken"
        AND a."status" = 'RUNNING'::"DownstreamAttemptStatus"
      WHERE s."status" = 'PROCESSING'::"DatasetProcessingStageStatus"
        AND s."leaseExpiresAt" <= clock_timestamp()
        AND (${stageType}::"DatasetProcessingStageType" IS NULL OR s."stageType" = ${stageType}::"DatasetProcessingStageType")
        AND (${scopedStageIds === null}::boolean OR s."id" = ANY(${scopedStageIds ?? []}::text[]))
      ORDER BY s."leaseExpiresAt", s."id"
      FOR UPDATE OF s, a SKIP LOCKED
      LIMIT ${limit}
    `;
    const recovered = [];
    for (const row of rows) {
      if (!row.workerToken || row.attemptCount < 1) throw new Error("STAGE_EXPIRED_LEASE_STATE_INVALID");
      assertRetryCycle(row.retryCycle);

      // FastAPI commits ForecastGeneration + Prediction before the HTTP worker
      // can acknowledge completion. If the worker process dies in that window,
      // reconcile from the attempt FK instead of failing a committed forecast.
      if (row.stageType === "FORECAST" && row.attemptId
        && typeof tx.prediction?.count === "function") {
        const committed = await tx.prediction.count({
          where: { successfulAttemptId: row.attemptId },
        });
        if (committed > 0) {
          const [{ dbNow }] = await tx.$queryRaw`SELECT clock_timestamp() AS "dbNow"`;
          const attempt = await tx.datasetProcessingStageAttempt.updateMany({
            where: {
              id: row.attemptId, stageId: row.id, retryCycle: row.retryCycle,
              attemptNumber: row.attemptCount, workerToken: row.workerToken, status: "RUNNING",
            },
            data: { status: "SUCCEEDED", terminal: true, finishedAt: dbNow, errorCategory: null },
          });
          if (attempt.count !== 1) throw new Error("STAGE_ATTEMPT_CLAIM_LOST");
          const stage = await tx.datasetProcessingStage.updateMany({
            where: {
              id: row.id, retryCycle: row.retryCycle, attemptCount: row.attemptCount,
              workerToken: row.workerToken, status: "PROCESSING",
            },
            data: {
              status: "COMPLETED", completedAt: dbNow, workerToken: null,
              leaseExpiresAt: null, heartbeatAt: null, nextAttemptAt: null, errorCategory: null,
            },
          });
          if (stage.count !== 1) throw new Error("STAGE_CLAIM_LOST");
          recovered.push({ stageId: row.id, recoveredCommittedForecast: true });
          continue;
        }
      }

      recovered.push({ stageId: row.id, ...await finalizeFailure(tx, row, {
        stageId: row.id, workerToken: row.workerToken, permanent: false, errorCategory: "lease_expired",
      }) });
    }
    return { recovered, recoveredCount: recovered.length, skippedManualCycles: 0 };
  });
}
