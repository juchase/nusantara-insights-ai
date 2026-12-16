BEGIN;

CREATE TYPE "DatasetUploadRunStatus" AS ENUM ('PROCESSING', 'COMPLETED');
CREATE TYPE "DatasetUploadBatchStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

CREATE TABLE "DatasetUploadRun" (
  "id" TEXT NOT NULL,
  "uploadAttemptId" TEXT NOT NULL,
  "datasetId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "checksum" TEXT NOT NULL,
  "datasetType" "DatasetType" NOT NULL,
  "expectedBatchCount" INTEGER NOT NULL,
  "expectedRecordCount" INTEGER NOT NULL,
  "preRejectedCount" INTEGER NOT NULL,
  "status" "DatasetUploadRunStatus" NOT NULL DEFAULT 'PROCESSING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "DatasetUploadRun_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DatasetUploadRun_uploadAttemptId_key" UNIQUE ("uploadAttemptId"),
  CONSTRAINT "DatasetUploadRun_id_ownerUserId_key" UNIQUE ("id", "ownerUserId"),
  CONSTRAINT "DatasetUploadRun_datasetId_ownerUserId_key" UNIQUE ("datasetId", "ownerUserId"),
  CONSTRAINT "DatasetUploadRun_expected_batches_ck" CHECK ("expectedBatchCount" > 0),
  CONSTRAINT "DatasetUploadRun_expected_records_ck" CHECK ("expectedRecordCount" > 0),
  CONSTRAINT "DatasetUploadRun_pre_rejected_ck" CHECK ("preRejectedCount" >= 0),
  CONSTRAINT "DatasetUploadRun_user_dataset_type_ck" CHECK ("datasetType" IN ('REVIEW', 'SALES')),
  CONSTRAINT "DatasetUploadRun_completion_ck" CHECK (("status" = 'COMPLETED') = ("completedAt" IS NOT NULL)),
  CONSTRAINT "DatasetUploadRun_datasetId_ownerUserId_fkey" FOREIGN KEY ("datasetId", "ownerUserId")
    REFERENCES "Dataset"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "DatasetUploadBatch" (
  "id" TEXT NOT NULL,
  "uploadRunId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "batchNumber" INTEGER NOT NULL,
  "sourceRecordStart" INTEGER NOT NULL,
  "sourceRecordEndExclusive" INTEGER NOT NULL,
  "recordCount" INTEGER NOT NULL,
  "status" "DatasetUploadBatchStatus" NOT NULL DEFAULT 'PENDING',
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "workerToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "heartbeatAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "acceptedCount" INTEGER NOT NULL DEFAULT 0,
  "rejectedCount" INTEGER NOT NULL DEFAULT 0,
  "reviewCreatedCount" INTEGER NOT NULL DEFAULT 0,
  "reviewMatchedCount" INTEGER NOT NULL DEFAULT 0,
  "errorCategory" VARCHAR(100),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DatasetUploadBatch_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DatasetUploadBatch_uploadRunId_batchNumber_key" UNIQUE ("uploadRunId", "batchNumber"),
  CONSTRAINT "DatasetUploadBatch_nonnegative_ck" CHECK (
    "batchNumber" >= 0 AND "sourceRecordStart" >= 1
    AND "sourceRecordEndExclusive" > "sourceRecordStart" AND "recordCount" > 0
    AND "attemptCount" >= 0 AND "acceptedCount" >= 0 AND "rejectedCount" >= 0
    AND "reviewCreatedCount" >= 0 AND "reviewMatchedCount" >= 0
  ),
  CONSTRAINT "DatasetUploadBatch_lease_ck" CHECK (
    ("status" = 'PROCESSING' AND "workerToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
    OR ("status" <> 'PROCESSING' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL)
  ),
  CONSTRAINT "DatasetUploadBatch_completion_ck" CHECK (
    ("status" = 'COMPLETED' AND "completedAt" IS NOT NULL AND "acceptedCount" + "rejectedCount" = "recordCount")
    OR ("status" <> 'COMPLETED' AND "completedAt" IS NULL)
  ),
  CONSTRAINT "DatasetUploadBatch_review_counts_ck" CHECK (
    "reviewCreatedCount" + "reviewMatchedCount" <= "acceptedCount"
  ),
  CONSTRAINT "DatasetUploadBatch_uploadRunId_ownerUserId_fkey" FOREIGN KEY ("uploadRunId", "ownerUserId")
    REFERENCES "DatasetUploadRun"("id", "ownerUserId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "DatasetUploadRun_ownerUserId_status_idx" ON "DatasetUploadRun"("ownerUserId", "status");
CREATE INDEX "DatasetUploadBatch_status_leaseExpiresAt_idx" ON "DatasetUploadBatch"("status", "leaseExpiresAt");
CREATE INDEX "DatasetUploadBatch_ownerUserId_uploadRunId_status_idx" ON "DatasetUploadBatch"("ownerUserId", "uploadRunId", "status");

COMMIT;
