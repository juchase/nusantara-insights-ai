CREATE TABLE "DatasetProcessingStageRetryRequest" (
  "id" TEXT NOT NULL,
  "stageId" TEXT NOT NULL,
  "retryCycle" INTEGER NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "requestedByUserId" TEXT NOT NULL,
  "requestedByUserRef" TEXT,
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DatasetProcessingStageRetryRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DatasetProcessingStageRetryRequest_cycle_ck" CHECK ("retryCycle" > 1),
  CONSTRAINT "DatasetProcessingStageRetryRequest_stage_cycle_key" UNIQUE ("stageId", "retryCycle"),
  CONSTRAINT "DatasetProcessingStageRetryRequest_stage_key_key" UNIQUE ("stageId", "idempotencyKey"),
  CONSTRAINT "StageRetryRequest_stage_fkey"
    FOREIGN KEY ("stageId") REFERENCES "DatasetProcessingStage"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StageRetryRequest_requester_fkey"
    FOREIGN KEY ("requestedByUserRef") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "DatasetProcessingStageRetryRequest_requester_time_idx"
  ON "DatasetProcessingStageRetryRequest" ("requestedByUserId", "requestedAt");

CREATE OR REPLACE FUNCTION "mf02_retry_actor_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."attemptKind" = 'MANUAL_RETRY' THEN
      IF NEW."requestedByUserId" IS NULL
         OR (TG_TABLE_NAME = 'NotificationOutboxAttempt'
             AND NEW."requestedByUserRef" IS NULL)
         OR (NEW."requestedByUserRef" IS NOT NULL
             AND NEW."requestedByUserRef" IS DISTINCT FROM NEW."requestedByUserId") THEN
        RAISE EXCEPTION 'MF02 manual retry requires a requester snapshot matching any live User reference';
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
