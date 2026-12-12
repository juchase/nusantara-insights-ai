-- MF-02: persist optional execution metadata on stage attempts.
-- Keep all fields nullable so existing and non-model attempts remain valid.
BEGIN;

ALTER TABLE "DatasetProcessingStageAttempt"
  ADD COLUMN "actualModelUsed" VARCHAR(100),
  ADD COLUMN "fallbackOccurred" BOOLEAN,
  ADD COLUMN "fallbackReasonCode" VARCHAR(100),
  ADD COLUMN "actualEffectiveParameters" JSONB;

COMMIT;

