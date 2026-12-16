import { runUploadTestHook } from "./upload-test-hook.mjs";
import { validateBatchSentimentSummary } from "./upload-batch-ledger.mjs";

export const UPLOAD_BATCH_LEASE_SQL_MS = 5 * 60 * 1000;

export async function claimUploadBatch(
  prisma,
  {
    batchId,
    uploadRunId,
    ownerUserId,
    workerToken,
    leaseMs = UPLOAD_BATCH_LEASE_SQL_MS,
  },
) {
  const claimed = await prisma.$executeRaw`
    UPDATE "DatasetUploadBatch"
    SET "status" = 'PROCESSING'::"DatasetUploadBatchStatus",
        "attemptCount" = "attemptCount" + 1,
        "workerToken" = ${workerToken},
        "leaseExpiresAt" = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
        "heartbeatAt" = clock_timestamp(),
        "startedAt" = COALESCE("startedAt", clock_timestamp()),
        "completedAt" = NULL,
        "errorCategory" = NULL,
        "updatedAt" = clock_timestamp()
    WHERE "id" = ${batchId} AND "uploadRunId" = ${uploadRunId} AND "ownerUserId" = ${ownerUserId}
      AND ("status" IN ('PENDING'::"DatasetUploadBatchStatus", 'FAILED'::"DatasetUploadBatchStatus")
        OR ("status" = 'PROCESSING'::"DatasetUploadBatchStatus" AND "leaseExpiresAt" <= clock_timestamp()))
  `;
  return claimed === 1;
}

export async function renewUploadBatchLease(
  prisma,
  { batchId, ownerUserId, workerToken, leaseMs = UPLOAD_BATCH_LEASE_SQL_MS },
) {
  const renewed = await prisma.$executeRaw`
    UPDATE "DatasetUploadBatch"
    SET "heartbeatAt" = clock_timestamp(),
        "leaseExpiresAt" = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
        "updatedAt" = clock_timestamp()
    WHERE "id" = ${batchId} AND "ownerUserId" = ${ownerUserId}
      AND "workerToken" = ${workerToken}
      AND "status" = 'PROCESSING'::"DatasetUploadBatchStatus"
      AND "leaseExpiresAt" > clock_timestamp()
  `;
  return renewed === 1;
}

/**
 * Persistence callback and COMPLETED checkpoint share the same Prisma transaction.
 * A failed write or lost claim throws before commit, so a real PostgreSQL adapter
 * rolls back both. Unit mocks verify ordering only; they do not prove rollback.
 */
export async function commitClaimedUploadBatch(prisma, claim, persist) {
  return prisma.$transaction(async (tx) => {
    const owned = await tx.$queryRaw`
      SELECT "id" FROM "DatasetUploadBatch"
      WHERE "id" = ${claim.batchId} AND "uploadRunId" = ${claim.uploadRunId}
        AND "ownerUserId" = ${claim.ownerUserId} AND "workerToken" = ${claim.workerToken}
        AND "status" = 'PROCESSING'::"DatasetUploadBatchStatus"
        AND "leaseExpiresAt" > clock_timestamp()
      FOR UPDATE
    `;
    if (!Array.isArray(owned) || owned.length !== 1)
      throw new Error("UPLOAD_BATCH_CLAIM_LOST");

    const persisted = (await persist(tx)) ?? {};
    const checkpointData = {
      status: "COMPLETED",
      acceptedCount: persisted.acceptedCount ?? claim.acceptedCount,
      rejectedCount: persisted.rejectedCount ?? claim.rejectedCount,
      reviewCreatedCount:
        persisted.reviewCreatedCount ?? claim.reviewCreatedCount,
      reviewMatchedCount:
        persisted.reviewMatchedCount ?? claim.reviewMatchedCount,
      completedAt: new Date(claim.completedAt ?? Date.now()),
      heartbeatAt: new Date(claim.completedAt ?? Date.now()),
      leaseExpiresAt: null,
      workerToken: null,
      errorCategory: null,
    };
    if (persisted.sentimentSummary !== undefined && persisted.sentimentSummary !== null) {
      checkpointData.sentimentSummary = validateBatchSentimentSummary(
        persisted.sentimentSummary,
      );
    }
    const updated = await tx.datasetUploadBatch.updateMany({
      where: {
        id: claim.batchId,
        uploadRunId: claim.uploadRunId,
        ownerUserId: claim.ownerUserId,
        workerToken: claim.workerToken,
        status: "PROCESSING",
      },
      data: checkpointData,
    });
    if (updated.count !== 1) throw new Error("UPLOAD_BATCH_CLAIM_LOST");
    await runUploadTestHook(
      "before-batch-commit",
      claim.uploadId,
      claim.batchNumber,
    );
    return { committedCheckpoint: true };
  });
}

export async function markUploadBatchFailed(
  prisma,
  { batchId, uploadRunId, ownerUserId, workerToken, errorCategory },
) {
  const safeCategory = /^[a-z0-9_]{1,100}$/i.test(errorCategory ?? "")
    ? errorCategory
    : "unexpected";
  return prisma.datasetUploadBatch.updateMany({
    where: {
      id: batchId,
      uploadRunId,
      ownerUserId,
      workerToken,
      status: "PROCESSING",
    },
    data: {
      status: "FAILED",
      workerToken: null,
      leaseExpiresAt: null,
      completedAt: null,
      errorCategory: safeCategory,
    },
  });
}
