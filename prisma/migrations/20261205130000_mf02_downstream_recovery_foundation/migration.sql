-- MF-02 durable downstream processing and notification delivery foundation.
-- Retry delays (1, 5, and 15 minutes) are scheduled by the future worker using
-- nextAttemptAt; attempt rows preserve every automatic/manual execution.
BEGIN;

LOCK TABLE "Insight", "Product" IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE "Insight" ADD COLUMN "ownerUserId" TEXT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Insight" i
    LEFT JOIN "Product" p ON p.id=i."productId"
    WHERE p.id IS NULL
  ) THEN
    RAISE EXCEPTION 'MF02 owner backfill failed: Insight has no matching Product';
  END IF;
END;
$$;

UPDATE "Insight" i
SET "ownerUserId"=p."userId"
FROM "Product" p
WHERE p.id=i."productId";

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Insight" i
    JOIN "Product" p ON p.id=i."productId"
    WHERE i."ownerUserId" IS DISTINCT FROM p."userId"
  ) OR EXISTS (
    SELECT 1 FROM "Insight" WHERE "ownerUserId" IS NULL
  ) THEN
    RAISE EXCEPTION 'MF02 owner backfill failed: owner snapshot mismatch';
  END IF;
END;
$$;

ALTER TABLE "Insight" ALTER COLUMN "ownerUserId" SET NOT NULL;
CREATE UNIQUE INDEX "Insight_id_ownerUserId_key" ON "Insight" ("id", "ownerUserId");
ALTER TABLE "Insight" DROP CONSTRAINT "Insight_productId_fkey";
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_product_owner_fkey"
  FOREIGN KEY ("productId", "ownerUserId") REFERENCES "Product"("id", "userId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "mf02_insight_owner_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE actual_owner TEXT;
BEGIN
  SELECT p."userId" INTO actual_owner
  FROM "Product" p
  WHERE p.id=NEW."productId"
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MF02 Insight owner check failed: Product is missing';
  END IF;
  IF NEW."ownerUserId" IS NOT NULL AND NEW."ownerUserId" IS DISTINCT FROM actual_owner THEN
    RAISE EXCEPTION 'MF02 Insight owner check failed: owner does not match Product';
  END IF;
  NEW."ownerUserId" := actual_owner;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Insight_owner_consistency"
BEFORE INSERT OR UPDATE OF "productId", "ownerUserId" ON "Insight"
FOR EACH ROW EXECUTE FUNCTION "mf02_insight_owner_guard"();

CREATE TYPE "DatasetProcessingStageType" AS ENUM ('SENTIMENT', 'KEYWORD_SUMMARY', 'FORECAST', 'INSIGHT');
CREATE TYPE "DatasetProcessingStageStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');
CREATE TYPE "DownstreamAttemptKind" AS ENUM ('INITIAL', 'AUTOMATIC_RETRY', 'MANUAL_RETRY');
CREATE TYPE "DownstreamAttemptStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'TRANSIENT_FAILED', 'PERMANENT_FAILED');
CREATE TYPE "NotificationOutboxEventType" AS ENUM ('INSIGHT_COMPLETED', 'INSIGHT_HIGH_RISK');
CREATE TYPE "NotificationOutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'DELIVERED', 'FAILED');

-- Candidate keys required by tenant- and subject-consistent Stage foreign keys.
CREATE UNIQUE INDEX "Review_id_productId_key" ON "Review" ("id", "productId");
CREATE UNIQUE INDEX "ProductMapping_stage_sales_context_key"
  ON "ProductMapping" ("id", "salesProductId", "salesDatasetId", "ownerUserId");
ALTER TABLE "DatasetUploadRun"
  ADD CONSTRAINT "DatasetUploadRun_id_dataset_owner_key"
  UNIQUE ("id", "datasetId", "ownerUserId");

CREATE TABLE "DatasetProcessingStage" (
  "id" TEXT NOT NULL,
  "taskKey" TEXT NOT NULL,
  "stageType" "DatasetProcessingStageType" NOT NULL,
  "status" "DatasetProcessingStageStatus" NOT NULL DEFAULT 'PENDING',
  "ownerUserId" TEXT NOT NULL,
  "triggerDatasetId" TEXT NOT NULL,
  "uploadRunId" TEXT NOT NULL,
  "subjectDatasetId" TEXT NOT NULL,
  "subjectProductId" TEXT NOT NULL,
  "subjectReviewId" TEXT,
  "productMappingId" TEXT,
  "frequency" "ForecastFrequency",
  "scope" "InsightScope",
  "mappingVersion" INTEGER,
  "inputFingerprint" TEXT NOT NULL,
  "processorVersion" TEXT NOT NULL,
  "retryCycle" INTEGER NOT NULL DEFAULT 1,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 4,
  "workerToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "heartbeatAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "errorCategory" VARCHAR(100),
  "nextAttemptAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
  "outputRef" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DatasetProcessingStage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DatasetProcessingStage_taskKey_key" UNIQUE ("taskKey"),
  CONSTRAINT "DatasetProcessingStage_attempts_ck"
    CHECK ("retryCycle" >= 1 AND "attemptCount" >= 0
      AND "maxAttempts" = 4 AND "attemptCount" <= "maxAttempts"),
  CONSTRAINT "DatasetProcessingStage_context_ck" CHECK (
    ("stageType" = 'FORECAST' AND "frequency" IS NOT NULL AND "scope" IS NULL
      AND "productMappingId" IS NULL AND "mappingVersion" IS NULL)
    OR ("stageType" = 'INSIGHT' AND "frequency" IS NOT NULL AND "scope" IS NOT NULL
      AND (("scope" = 'MAPPED_COMBINED' AND "productMappingId" IS NOT NULL AND "mappingVersion" IS NOT NULL AND "mappingVersion" > 0)
        OR ("scope" <> 'MAPPED_COMBINED' AND "productMappingId" IS NULL AND "mappingVersion" IS NULL)))
    OR ("stageType" IN ('SENTIMENT', 'KEYWORD_SUMMARY') AND "frequency" IS NULL
      AND "scope" IS NULL AND "productMappingId" IS NULL AND "mappingVersion" IS NULL)
  ),
  CONSTRAINT "DatasetProcessingStage_lifecycle_ck" CHECK (
    ("status" = 'PENDING' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "nextAttemptAt" IS NOT NULL AND "completedAt" IS NULL AND "attemptCount" < "maxAttempts")
    OR ("status" = 'PROCESSING' AND "workerToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL
      AND "nextAttemptAt" IS NULL AND "completedAt" IS NULL AND "attemptCount" BETWEEN 1 AND "maxAttempts")
    OR ("status" = 'COMPLETED' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "nextAttemptAt" IS NULL AND "completedAt" IS NOT NULL AND "errorCategory" IS NULL
      AND "attemptCount" BETWEEN 1 AND "maxAttempts")
    OR ("status" = 'FAILED' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "nextAttemptAt" IS NULL AND "completedAt" IS NULL AND "attemptCount" BETWEEN 1 AND "maxAttempts"
      AND "errorCategory" IS NOT NULL)
  ),
  CONSTRAINT "Stage_owner_fkey"
    FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Stage_upload_run_context_fkey"
    FOREIGN KEY ("uploadRunId", "triggerDatasetId", "ownerUserId")
    REFERENCES "DatasetUploadRun"("id", "datasetId", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Stage_subject_product_owner_fkey"
    FOREIGN KEY ("subjectProductId", "subjectDatasetId", "ownerUserId")
    REFERENCES "Product"("id", "datasetId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Stage_subject_review_product_fkey"
    FOREIGN KEY ("subjectReviewId", "subjectProductId")
    REFERENCES "Review"("id", "productId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Stage_product_mapping_sales_context_fkey"
    FOREIGN KEY ("productMappingId", "subjectProductId", "subjectDatasetId", "ownerUserId")
    REFERENCES "ProductMapping"("id", "salesProductId", "salesDatasetId", "ownerUserId")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "DatasetProcessingStageAttempt" (
  "id" TEXT NOT NULL,
  "stageId" TEXT NOT NULL,
  "retryCycle" INTEGER NOT NULL,
  "attemptNumber" INTEGER NOT NULL,
  "attemptKind" "DownstreamAttemptKind" NOT NULL,
  "status" "DownstreamAttemptStatus" NOT NULL DEFAULT 'RUNNING',
  "workerToken" TEXT NOT NULL,
  "terminal" BOOLEAN NOT NULL DEFAULT FALSE,
  "requestedByUserId" TEXT,
  "requestedByUserRef" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  "errorCategory" VARCHAR(100),
  CONSTRAINT "DatasetProcessingStageAttempt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DatasetProcessingStageAttempt_cycle_number_key" UNIQUE ("stageId", "retryCycle", "attemptNumber"),
  CONSTRAINT "DatasetProcessingStageAttempt_attempt_ck" CHECK (
    "retryCycle" >= 1 AND "attemptNumber" BETWEEN 1 AND 4
    AND (("attemptKind" = 'INITIAL' AND "retryCycle" = 1 AND "attemptNumber" = 1
          AND "requestedByUserId" IS NULL AND "requestedByUserRef" IS NULL)
      OR ("attemptKind" = 'AUTOMATIC_RETRY' AND "attemptNumber" > 1
          AND "requestedByUserId" IS NULL AND "requestedByUserRef" IS NULL)
      OR ("attemptKind" = 'MANUAL_RETRY' AND "retryCycle" > 1 AND "attemptNumber" = 1
          AND "requestedByUserId" IS NOT NULL
          AND ("requestedByUserRef" IS NULL OR "requestedByUserRef" = "requestedByUserId")))
  ),
  CONSTRAINT "DatasetProcessingStageAttempt_result_ck" CHECK (
    ("status" = 'RUNNING' AND "finishedAt" IS NULL AND "errorCategory" IS NULL AND NOT "terminal")
    OR ("status" = 'SUCCEEDED' AND "finishedAt" IS NOT NULL AND "errorCategory" IS NULL AND "terminal")
    OR ("status" = 'TRANSIENT_FAILED' AND "finishedAt" IS NOT NULL AND "errorCategory" IS NOT NULL
        AND (("attemptNumber" < 4 AND NOT "terminal") OR ("attemptNumber" = 4 AND "terminal")))
    OR ("status" = 'PERMANENT_FAILED' AND "finishedAt" IS NOT NULL AND "errorCategory" IS NOT NULL AND "terminal")
  ),
  CONSTRAINT "StageAttempt_stage_fkey"
    FOREIGN KEY ("stageId") REFERENCES "DatasetProcessingStage"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StageAttempt_requester_fkey"
    FOREIGN KEY ("requestedByUserRef") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "NotificationOutbox" (
  "id" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL,
  "insightId" TEXT NOT NULL,
  "eventType" "NotificationOutboxEventType" NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" "NotificationOutboxStatus" NOT NULL DEFAULT 'PENDING',
  "retryCycle" INTEGER NOT NULL DEFAULT 1,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 4,
  "nextAttemptAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
  "workerToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "heartbeatAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "errorCategory" VARCHAR(100),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "NotificationOutbox_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "NotificationOutbox_eventKey_key" UNIQUE ("eventKey"),
  CONSTRAINT "NotificationOutbox_insight_event_key" UNIQUE ("insightId", "eventType"),
  CONSTRAINT "NotificationOutbox_attempts_ck"
    CHECK ("insightId" <> '' AND "attemptCount" >= 0
      AND "retryCycle" >= 1 AND "maxAttempts" = 4 AND "attemptCount" <= "maxAttempts"),
  CONSTRAINT "NotificationOutbox_event_key_format_ck" CHECK (
    "eventKey" = 'mf02:insight:' || "insightId" || CASE "eventType"
      WHEN 'INSIGHT_COMPLETED' THEN ':completion:v1'
      WHEN 'INSIGHT_HIGH_RISK' THEN ':high-risk:v1'
    END
  ),
  CONSTRAINT "NotificationOutbox_lifecycle_ck" CHECK (
    ("status" = 'PENDING' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "nextAttemptAt" IS NOT NULL AND "deliveredAt" IS NULL AND "attemptCount" < "maxAttempts")
    OR ("status" = 'PROCESSING' AND "workerToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL
      AND "nextAttemptAt" IS NULL AND "deliveredAt" IS NULL AND "attemptCount" BETWEEN 1 AND "maxAttempts")
    OR ("status" = 'DELIVERED' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "nextAttemptAt" IS NULL AND "deliveredAt" IS NOT NULL AND "errorCategory" IS NULL
      AND "attemptCount" BETWEEN 1 AND "maxAttempts")
    OR ("status" = 'FAILED' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "nextAttemptAt" IS NULL AND "deliveredAt" IS NULL AND "attemptCount" BETWEEN 1 AND "maxAttempts"
      AND "errorCategory" IS NOT NULL)
  ),
  CONSTRAINT "NotificationOutbox_insight_owner_fkey"
    FOREIGN KEY ("insightId", "ownerUserId") REFERENCES "Insight"("id", "ownerUserId")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "NotificationOutbox_owner_fkey"
    FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "NotificationOutboxAttempt" (
  "id" TEXT NOT NULL,
  "outboxId" TEXT NOT NULL,
  "retryCycle" INTEGER NOT NULL,
  "attemptNumber" INTEGER NOT NULL,
  "attemptKind" "DownstreamAttemptKind" NOT NULL,
  "status" "DownstreamAttemptStatus" NOT NULL DEFAULT 'RUNNING',
  "workerToken" TEXT NOT NULL,
  "terminal" BOOLEAN NOT NULL DEFAULT FALSE,
  "requestedByUserId" TEXT,
  "requestedByUserRef" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  "errorCategory" VARCHAR(100),
  CONSTRAINT "NotificationOutboxAttempt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "NotificationOutboxAttempt_cycle_number_key" UNIQUE ("outboxId", "retryCycle", "attemptNumber"),
  CONSTRAINT "NotificationOutboxAttempt_attempt_ck" CHECK (
    "retryCycle" >= 1 AND "attemptNumber" BETWEEN 1 AND 4
    AND (("attemptKind" = 'INITIAL' AND "retryCycle" = 1 AND "attemptNumber" = 1
          AND "requestedByUserId" IS NULL AND "requestedByUserRef" IS NULL)
      OR ("attemptKind" = 'AUTOMATIC_RETRY' AND "attemptNumber" > 1
          AND "requestedByUserId" IS NULL AND "requestedByUserRef" IS NULL)
      OR ("attemptKind" = 'MANUAL_RETRY' AND "retryCycle" > 1 AND "attemptNumber" = 1
          AND "requestedByUserId" IS NOT NULL
          AND ("requestedByUserRef" IS NULL OR "requestedByUserRef" = "requestedByUserId")))
  ),
  CONSTRAINT "NotificationOutboxAttempt_result_ck" CHECK (
    ("status" = 'RUNNING' AND "finishedAt" IS NULL AND "errorCategory" IS NULL AND NOT "terminal")
    OR ("status" = 'SUCCEEDED' AND "finishedAt" IS NOT NULL AND "errorCategory" IS NULL AND "terminal")
    OR ("status" = 'TRANSIENT_FAILED' AND "finishedAt" IS NOT NULL AND "errorCategory" IS NOT NULL
        AND (("attemptNumber" < 4 AND NOT "terminal") OR ("attemptNumber" = 4 AND "terminal")))
    OR ("status" = 'PERMANENT_FAILED' AND "finishedAt" IS NOT NULL AND "errorCategory" IS NOT NULL AND "terminal")
  ),
  CONSTRAINT "NotificationOutboxAttempt_outbox_fkey"
    FOREIGN KEY ("outboxId") REFERENCES "NotificationOutbox"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "OutboxAttempt_requester_fkey"
    FOREIGN KEY ("requestedByUserRef") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);


CREATE FUNCTION "mf02_retry_actor_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."attemptKind" = 'MANUAL_RETRY' THEN
      IF NEW."requestedByUserId" IS NULL
         OR NEW."requestedByUserRef" IS NULL
         OR NEW."requestedByUserRef" IS DISTINCT FROM NEW."requestedByUserId" THEN
        RAISE EXCEPTION 'MF02 manual retry requires a verified requesting User';
      END IF;
    ELSIF NEW."requestedByUserId" IS NOT NULL OR NEW."requestedByUserRef" IS NOT NULL THEN
      RAISE EXCEPTION 'MF02 non-manual attempt cannot carry a manual requester';
    END IF;
  ELSE
    IF NEW."requestedByUserId" IS DISTINCT FROM OLD."requestedByUserId"
       OR NEW."attemptKind" IS DISTINCT FROM OLD."attemptKind" THEN
      RAISE EXCEPTION 'MF02 attempt requester attribution is immutable';
    END IF;
    IF NEW."requestedByUserRef" IS DISTINCT FROM OLD."requestedByUserRef"
       AND NOT (OLD."requestedByUserRef" IS NOT NULL AND NEW."requestedByUserRef" IS NULL) THEN
      RAISE EXCEPTION 'MF02 requester reference may only be cleared by account deletion';
    END IF;
    IF NEW."requestedByUserRef" IS NOT NULL
       AND NEW."requestedByUserRef" IS DISTINCT FROM NEW."requestedByUserId" THEN
      RAISE EXCEPTION 'MF02 requester reference does not match its audit snapshot';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "DatasetProcessingStageAttempt_requester_guard"
BEFORE INSERT OR UPDATE OF "attemptKind", "requestedByUserId", "requestedByUserRef"
ON "DatasetProcessingStageAttempt"
FOR EACH ROW EXECUTE FUNCTION "mf02_retry_actor_guard"();

CREATE TRIGGER "NotificationOutboxAttempt_requester_guard"
BEFORE INSERT OR UPDATE OF "attemptKind", "requestedByUserId", "requestedByUserRef"
ON "NotificationOutboxAttempt"
FOR EACH ROW EXECUTE FUNCTION "mf02_retry_actor_guard"();

CREATE INDEX "DatasetProcessingStage_owner_status_created_idx"
  ON "DatasetProcessingStage" ("ownerUserId", "status", "createdAt");
CREATE INDEX "DatasetProcessingStage_status_lease_idx"
  ON "DatasetProcessingStage" ("status", "leaseExpiresAt");
CREATE INDEX "DatasetProcessingStage_status_next_attempt_created_idx"
  ON "DatasetProcessingStage" ("status", "nextAttemptAt", "createdAt");
CREATE INDEX "DatasetProcessingStage_run_type_status_idx"
  ON "DatasetProcessingStage" ("uploadRunId", "stageType", "status");
CREATE INDEX "DatasetProcessingStage_owner_run_status_idx"
  ON "DatasetProcessingStage" ("ownerUserId", "uploadRunId", "status");
CREATE INDEX "DatasetProcessingStage_product_type_frequency_idx"
  ON "DatasetProcessingStage" ("subjectProductId", "stageType", "frequency");
CREATE INDEX "DatasetProcessingStage_mapping_type_frequency_idx"
  ON "DatasetProcessingStage" ("productMappingId", "stageType", "frequency");

CREATE INDEX "DatasetProcessingStageAttempt_cycle_started_idx"
  ON "DatasetProcessingStageAttempt" ("stageId", "retryCycle", "startedAt");
CREATE INDEX "NotificationOutbox_status_next_attempt_created_idx"
  ON "NotificationOutbox" ("status", "nextAttemptAt", "createdAt");
CREATE INDEX "NotificationOutbox_status_lease_idx"
  ON "NotificationOutbox" ("status", "leaseExpiresAt");
CREATE INDEX "NotificationOutbox_owner_status_created_idx"
  ON "NotificationOutbox" ("ownerUserId", "status", "createdAt");
CREATE INDEX "NotificationOutboxAttempt_cycle_started_idx"
  ON "NotificationOutboxAttempt" ("outboxId", "retryCycle", "startedAt");

COMMIT;
