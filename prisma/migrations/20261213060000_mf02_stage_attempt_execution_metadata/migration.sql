-- MF-02: persist optional execution metadata on stage attempts.
-- Keep all fields nullable so existing and non-model attempts remain valid.
BEGIN;

ALTER TABLE "DatasetProcessingStageAttempt"
  ADD COLUMN IF NOT EXISTS "actualModelUsed" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "fallbackOccurred" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "fallbackReasonCode" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "actualEffectiveParameters" JSONB;

COMMIT;

