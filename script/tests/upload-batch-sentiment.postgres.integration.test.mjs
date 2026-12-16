import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import {
  claimUploadBatch,
  commitClaimedUploadBatch,
  markUploadBatchFailed,
} from "../../lib/upload-batch-persistence.mjs";
import {
  summarizeCompletedBatchSentiments,
  uploadBatchesNeedingClaim,
} from "../../lib/upload-batch-ledger.mjs";

const optedIn = process.env.MF02_UPLOAD_SENTIMENT_PG === "1";
const APPROVED_TEST_DATABASE = "nusantarainsight_ai_test";

function requireApprovedTestDatabaseUrl() {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    throw new Error("DATABASE_URL is required when MF02_UPLOAD_SENTIMENT_PG=1");
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL is invalid; no credentials were printed");
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (
    (url.protocol !== "postgresql:" && url.protocol !== "postgres:") ||
    database !== APPROVED_TEST_DATABASE
  ) {
    throw new Error(
      `DATABASE_URL must target database ${APPROVED_TEST_DATABASE}; no credentials were printed`,
    );
  }
  return raw;
}

test(
  "PostgreSQL upload batch sentimentSummary integration",
  { skip: !optedIn },
  async () => {
    const databaseUrl = requireApprovedTestDatabaseUrl();
    const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const reader = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

    const runId = randomUUID();
    const userId = randomUUID();
    const datasetId = randomUUID();
    const uploadRunId = randomUUID();
    const productId = randomUUID();
    const rollbackProductId = randomUUID();
    const suffix = runId.replace(/-/g, "_");
    const triggerFunction = `mf02_test_fail_completed_fn_${suffix}`;
    const triggerName = `mf02_test_fail_completed_trg_${suffix}`;

    try {
      await prisma.user.create({
        data: {
          id: userId,
          email: `mf02-upload-sentiment-${runId}@example.invalid`,
          name: "MF02 upload sentiment fixture",
        },
      });
      await prisma.dataset.create({
        data: {
          id: datasetId,
          ownerUserId: userId,
          type: "REVIEW",
          source: "mf02-upload-sentiment-integration",
          sourceSystem: "CSV_UPLOAD",
          checksum: "a".repeat(64),
          status: "PROCESSING",
        },
      });
      const uploadRun = await prisma.datasetUploadRun.create({
        data: {
          id: uploadRunId,
          uploadAttemptId: runId,
          datasetId,
          ownerUserId: userId,
          checksum: "a".repeat(64),
          datasetType: "REVIEW",
          expectedBatchCount: 2,
          expectedRecordCount: 4,
          preRejectedCount: 0,
          batches: {
            create: [
              {
                batchNumber: 0,
                sourceRecordStart: 2,
                sourceRecordEndExclusive: 4,
                recordCount: 2,
              },
              {
                batchNumber: 1,
                sourceRecordStart: 4,
                sourceRecordEndExclusive: 6,
                recordCount: 2,
              },
            ],
          },
        },
        include: { batches: { orderBy: { batchNumber: "asc" } } },
      });
      const [batch0, batch1] = uploadRun.batches;

      const worker0 = randomUUID();
      assert.equal(
        await claimUploadBatch(prisma, {
          batchId: batch0.id,
          uploadRunId,
          ownerUserId: userId,
          workerToken: worker0,
        }),
        true,
      );
      const summary0 = {
        attempted: 2,
        analyzedByAi: 1,
        fallbackNeutral: 1,
        fallbackByReason: { timeout: 1 },
      };
      await commitClaimedUploadBatch(
        prisma,
        {
          batchId: batch0.id,
          uploadRunId,
          uploadId: runId,
          batchNumber: 0,
          ownerUserId: userId,
          workerToken: worker0,
          acceptedCount: 2,
          rejectedCount: 0,
        },
        async (tx) => {
          await tx.product.create({
            data: {
              id: productId,
              userId,
              datasetId,
              name: "MF02 sentiment fixture product",
            },
          });
          await tx.review.create({
            data: {
              productId,
              reviewText: "batch zero review",
              rating: 5,
              sentiment: "positive",
              reviewDate: new Date("2026-12-15T00:00:00.000Z"),
            },
          });
          return {
            acceptedCount: 2,
            rejectedCount: 0,
            reviewCreatedCount: 1,
            reviewMatchedCount: 0,
            sentimentSummary: summary0,
          };
        },
      );

      const committedBatch0 = await reader.datasetUploadBatch.findUnique({
        where: { id: batch0.id },
      });
      assert.equal(committedBatch0.status, "COMPLETED");
      assert.notEqual(committedBatch0.completedAt, null);
      assert.equal(
        committedBatch0.acceptedCount + committedBatch0.rejectedCount,
        committedBatch0.recordCount,
      );
      assert.deepEqual(committedBatch0.sentimentSummary, summary0);
      assert.equal(await reader.review.count({ where: { productId } }), 1);

      const worker1 = randomUUID();
      assert.equal(
        await claimUploadBatch(prisma, {
          batchId: batch1.id,
          uploadRunId,
          ownerUserId: userId,
          workerToken: worker1,
        }),
        true,
      );

      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION "${triggerFunction}"() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'MF02_TEST_INJECTED_COMPLETED_FAILURE';
        END;
        $$
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER "${triggerName}"
        AFTER UPDATE OF "status" ON "DatasetUploadBatch"
        FOR EACH ROW
        WHEN (NEW."status" = 'COMPLETED'::"DatasetUploadBatchStatus")
        EXECUTE FUNCTION "${triggerFunction}"()
      `);

      const rollbackSummary = {
        attempted: 2,
        analyzedByAi: 2,
        fallbackNeutral: 0,
        fallbackByReason: {},
      };
      await assert.rejects(
        () =>
          commitClaimedUploadBatch(
            prisma,
            {
              batchId: batch1.id,
              uploadRunId,
              uploadId: runId,
              batchNumber: 1,
              ownerUserId: userId,
              workerToken: worker1,
              acceptedCount: 2,
              rejectedCount: 0,
            },
            async (tx) => {
              await tx.product.create({
                data: {
                  id: rollbackProductId,
                  userId,
                  datasetId,
                  name: "MF02 rollback product",
                },
              });
              await tx.review.create({
                data: {
                  productId: rollbackProductId,
                  reviewText: "must rollback",
                  rating: 4,
                  sentiment: "neutral",
                  reviewDate: new Date("2026-12-16T00:00:00.000Z"),
                },
              });
              return {
                acceptedCount: 2,
                rejectedCount: 0,
                reviewCreatedCount: 1,
                reviewMatchedCount: 0,
                sentimentSummary: rollbackSummary,
              };
            },
          ),
        /MF02_TEST_INJECTED_COMPLETED_FAILURE/,
      );

      const rolledBackBatch1 = await reader.datasetUploadBatch.findUnique({
        where: { id: batch1.id },
      });
      assert.equal(rolledBackBatch1.status, "PROCESSING");
      assert.equal(rolledBackBatch1.completedAt, null);
      assert.equal(rolledBackBatch1.sentimentSummary, null);
      assert.equal(
        await reader.product.findUnique({ where: { id: rollbackProductId } }),
        null,
      );
      assert.equal(
        await reader.review.count({ where: { productId: rollbackProductId } }),
        0,
      );
      assert.equal(
        await reader.review.count({ where: { productId } }),
        1,
      );

      await prisma.$executeRawUnsafe(`DROP TRIGGER "${triggerName}" ON "DatasetUploadBatch"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION "${triggerFunction}"()`);

      const failed = await markUploadBatchFailed(prisma, {
        batchId: batch1.id,
        uploadRunId,
        ownerUserId: userId,
        workerToken: worker1,
        errorCategory: "injected_test_failure",
      });
      assert.equal(failed.count, 1);

      const worker1Retry = randomUUID();
      assert.equal(
        await claimUploadBatch(prisma, {
          batchId: batch1.id,
          uploadRunId,
          ownerUserId: userId,
          workerToken: worker1Retry,
        }),
        true,
      );
      const summary1 = {
        attempted: 2,
        analyzedByAi: 2,
        fallbackNeutral: 0,
        fallbackByReason: {},
      };
      await commitClaimedUploadBatch(
        prisma,
        {
          batchId: batch1.id,
          uploadRunId,
          uploadId: runId,
          batchNumber: 1,
          ownerUserId: userId,
          workerToken: worker1Retry,
          acceptedCount: 2,
          rejectedCount: 0,
        },
        async (tx) => {
          await tx.review.create({
            data: {
              productId,
              reviewText: "batch one review",
              rating: 5,
              sentiment: "negative",
              reviewDate: new Date("2026-12-17T00:00:00.000Z"),
            },
          });
          return {
            acceptedCount: 2,
            rejectedCount: 0,
            reviewCreatedCount: 1,
            reviewMatchedCount: 0,
            sentimentSummary: summary1,
          };
        },
      );

      const completedBatches = await reader.datasetUploadBatch.findMany({
        where: { uploadRunId, ownerUserId: userId },
        orderBy: { batchNumber: "asc" },
      });
      assert.equal(uploadBatchesNeedingClaim(completedBatches).length, 0);
      assert.equal(await reader.review.count({ where: { productId } }), 2);
      const reconstructed = summarizeCompletedBatchSentiments(completedBatches);
      assert.deepEqual(reconstructed, {
        attempted: 4,
        analyzedByAi: 3,
        fallbackNeutral: 1,
        fallbackByReason: { timeout: 1 },
      });
      assert.deepEqual(
        summarizeCompletedBatchSentiments(completedBatches),
        reconstructed,
      );
      assert.equal(
        await claimUploadBatch(prisma, {
          batchId: batch0.id,
          uploadRunId,
          ownerUserId: userId,
          workerToken: randomUUID(),
        }),
        false,
      );
      assert.equal(
        await claimUploadBatch(prisma, {
          batchId: batch1.id,
          uploadRunId,
          ownerUserId: userId,
          workerToken: randomUUID(),
        }),
        false,
      );
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS "${triggerName}" ON "DatasetUploadBatch"`,
      ).catch(() => undefined);
      await prisma.$executeRawUnsafe(
        `DROP FUNCTION IF EXISTS "${triggerFunction}"()`,
      ).catch(() => undefined);
      if (datasetId) {
        await prisma.review
          .deleteMany({ where: { product: { datasetId } } })
          .catch(() => undefined);
        await prisma.product.deleteMany({ where: { datasetId } }).catch(() => undefined);
        await prisma.datasetUploadBatch
          .deleteMany({ where: { uploadRunId } })
          .catch(() => undefined);
        await prisma.datasetUploadRun
          .deleteMany({ where: { id: uploadRunId } })
          .catch(() => undefined);
        await prisma.dataset.deleteMany({ where: { id: datasetId } }).catch(() => undefined);
      }
      if (userId) {
        await prisma.user.deleteMany({ where: { id: userId } }).catch(() => undefined);
      }
      await prisma.$disconnect();
      await reader.$disconnect();
    }
  },
);
