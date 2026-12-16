-- MF04 Stage 2.1: durable Forecast generation identity and provenance contract.
-- This migration is a draft and must be applied only through the approved
-- migration workflow. No existing Prediction rows are backfilled.
BEGIN;

-- Outcomes are attempt-specific. Existing attempts remain valid with NULL
-- outcome fields; the existing status/errorCategory fields remain authoritative.
ALTER TABLE "DatasetProcessingStageAttempt"
  ADD COLUMN IF NOT EXISTS "actualModelUsed" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "fallbackOccurred" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "fallbackReasonCode" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "actualEffectiveParameters" JSONB,
  ADD CONSTRAINT "DatasetProcessingStageAttempt_outcome_ck" CHECK (
    (("actualModelUsed" IS NULL AND "fallbackOccurred" IS NULL AND "fallbackReasonCode" IS NULL)
      OR ("actualModelUsed" IS NOT NULL AND "fallbackOccurred" IS NOT NULL
        AND "actualModelUsed" <> ''
        AND (("fallbackOccurred" = TRUE AND "fallbackReasonCode" IS NOT NULL)
          OR ("fallbackOccurred" = FALSE AND "fallbackReasonCode" IS NULL))
        AND ("fallbackReasonCode" IS NULL OR "fallbackReasonCode" <> '')))
    AND ("actualEffectiveParameters" IS NULL
      OR ("actualModelUsed" IS NOT NULL AND jsonb_typeof("actualEffectiveParameters") = 'object'))
  );

ALTER TABLE "DatasetProcessingStageAttempt"
  ADD CONSTRAINT "DatasetProcessingStageAttempt_id_stage_key" UNIQUE ("id", "stageId");

ALTER TABLE "DatasetProcessingStage"
  ADD CONSTRAINT "DatasetProcessingStage_forecast_context_key"
  UNIQUE ("id", "uploadRunId", "subjectProductId", "frequency", "inputFingerprint", "processorVersion", "stageType");

CREATE TABLE "ForecastGenerationCounter" (
  "productId" TEXT NOT NULL,
  "frequency" "ForecastFrequency" NOT NULL,
  "lastGenerationNumber" INTEGER NOT NULL DEFAULT 0,
  "activeGenerationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ForecastGenerationCounter_pkey" PRIMARY KEY ("productId", "frequency"),
  CONSTRAINT "ForecastGenerationCounter_active_key" UNIQUE ("activeGenerationId"),
  CONSTRAINT "ForecastGenerationCounter_active_context_key"
    UNIQUE ("activeGenerationId", "productId", "frequency", "lastGenerationNumber"),
  CONSTRAINT "ForecastGenerationCounter_number_ck" CHECK (
    "lastGenerationNumber" >= 0
    AND (("lastGenerationNumber" = 0 AND "activeGenerationId" IS NULL)
      OR ("lastGenerationNumber" >= 1 AND "activeGenerationId" IS NOT NULL))
  ),
  CONSTRAINT "ForecastGenerationCounter_product_fkey"
    FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "ForecastGeneration" (
  "id" TEXT NOT NULL,
  "uploadRunId" TEXT NOT NULL,
  "datasetId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "frequency" "ForecastFrequency" NOT NULL,
  "generationNumber" INTEGER NOT NULL DEFAULT 0,
  "stageId" TEXT NOT NULL,
  "stageType" "DatasetProcessingStageType" NOT NULL DEFAULT 'FORECAST',
  "processorVersion" TEXT NOT NULL,
  "executionFormatVersion" TEXT NOT NULL DEFAULT 'forecast-execution-v1',
  "inputFingerprint" TEXT NOT NULL,
  "executionFingerprint" TEXT NOT NULL,
  "selectionSnapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ForecastGeneration_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ForecastGeneration_upload_product_frequency_key"
    UNIQUE ("uploadRunId", "productId", "frequency"),
  CONSTRAINT "ForecastGeneration_product_frequency_number_key"
    UNIQUE ("productId", "frequency", "generationNumber"),
  CONSTRAINT "ForecastGeneration_id_product_frequency_number_key"
    UNIQUE ("id", "productId", "frequency", "generationNumber"),
  CONSTRAINT "ForecastGeneration_prediction_provenance_key"
    UNIQUE ("id", "stageId", "productId", "frequency", "inputFingerprint"),
  CONSTRAINT "ForecastGeneration_stage_context_key"
    UNIQUE ("stageId", "uploadRunId", "productId", "frequency", "inputFingerprint", "processorVersion", "stageType"),
  CONSTRAINT "ForecastGeneration_stage_key" UNIQUE ("stageId"),
  CONSTRAINT "ForecastGeneration_number_ck" CHECK ("generationNumber" >= 1),
  CONSTRAINT "ForecastGeneration_context_ck" CHECK (
    "stageType" = 'FORECAST'
    AND "executionFormatVersion" <> ''
    AND "processorVersion" <> ''
    AND "inputFingerprint" ~ '^[0-9a-f]{64}$'
    AND "executionFingerprint" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "ForecastGeneration_selection_snapshot_ck" CHECK (
    jsonb_typeof("selectionSnapshot") = 'object'
    AND "selectionSnapshot" ?& ARRAY[
      'selectionContractVersion', 'source', 'selectedModel', 'strategy',
      'evaluationVersion', 'evaluationStatus', 'effectiveParameters', 'fallbackPolicy'
    ]
    AND (
  "selectionSnapshot" - ARRAY[
    'selectionContractVersion',
    'source',
    'selectedModel',
    'strategy',
    'evaluationVersion',
    'evaluationStatus',
    'effectiveParameters',
    'fallbackPolicy'
  ]::TEXT[]
) = '{}'::JSONB
    AND jsonb_typeof("selectionSnapshot" -> 'selectionContractVersion') = 'string'
    AND ("selectionSnapshot" ->> 'selectionContractVersion') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'source') = 'string'
    AND ("selectionSnapshot" ->> 'source') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'selectedModel') = 'string'
    AND ("selectionSnapshot" ->> 'selectedModel') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'strategy') = 'string'
    AND ("selectionSnapshot" ->> 'strategy') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'evaluationVersion') = 'string'
    AND ("selectionSnapshot" ->> 'evaluationVersion') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'evaluationStatus') = 'string'
    AND ("selectionSnapshot" ->> 'evaluationStatus') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'fallbackPolicy') = 'string'
    AND ("selectionSnapshot" ->> 'fallbackPolicy') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters') = 'object'
    AND ("selectionSnapshot" -> 'effectiveParameters') ?& ARRAY[
      'forecastHorizon', 'trainingWindow', 'modelRunner',
      'preprocessingVersion', 'registryConfigDigest'
    ]
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters' -> 'modelRunner') = 'object'
    AND ("selectionSnapshot" -> 'effectiveParameters' -> 'modelRunner') ?& ARRAY['name', 'version']
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters' -> 'modelRunner' -> 'name') = 'string'
    AND ("selectionSnapshot" -> 'effectiveParameters' -> 'modelRunner' ->> 'name') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters' -> 'modelRunner' -> 'version') = 'string'
    AND ("selectionSnapshot" -> 'effectiveParameters' -> 'modelRunner' ->> 'version') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters' -> 'forecastHorizon') = 'number'
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters' -> 'trainingWindow') <> 'null'
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters' -> 'preprocessingVersion') = 'string'
    AND ("selectionSnapshot" -> 'effectiveParameters' ->> 'preprocessingVersion') <> ''
    AND jsonb_typeof("selectionSnapshot" -> 'effectiveParameters' -> 'registryConfigDigest') = 'string'
    AND ("selectionSnapshot" -> 'effectiveParameters' ->> 'registryConfigDigest') <> ''
  ),
  CONSTRAINT "ForecastGeneration_upload_run_context_fkey"
    FOREIGN KEY ("uploadRunId", "datasetId", "ownerUserId")
    REFERENCES "DatasetUploadRun" ("id", "datasetId", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ForecastGeneration_product_owner_fkey"
    FOREIGN KEY ("productId", "datasetId", "ownerUserId")
    REFERENCES "Product" ("id", "datasetId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ForecastGeneration_stage_context_fkey"
    FOREIGN KEY ("stageId", "uploadRunId", "productId", "frequency", "inputFingerprint", "processorVersion", "stageType")
    REFERENCES "DatasetProcessingStage" ("id", "uploadRunId", "subjectProductId", "frequency", "inputFingerprint", "processorVersion", "stageType")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ForecastGeneration_counter_fkey"
    FOREIGN KEY ("productId", "frequency")
    REFERENCES "ForecastGenerationCounter" ("productId", "frequency") ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE "ForecastGenerationCounter"
  ADD CONSTRAINT "ForecastGenerationCounter_active_generation_fkey"
  FOREIGN KEY ("activeGenerationId", "productId", "frequency", "lastGenerationNumber")
  REFERENCES "ForecastGeneration" ("id", "productId", "frequency", "generationNumber")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "ForecastGenerationCounter_active_frequency_idx"
  ON "ForecastGenerationCounter" ("frequency", "activeGenerationId");
CREATE INDEX "ForecastGeneration_run_frequency_idx"
  ON "ForecastGeneration" ("uploadRunId", "frequency");

-- Producer contract for the later runtime stage: create/reuse the deterministic
-- Forecast Stage and insert the Generation in the same transaction. Use
-- INSERT ... ON CONFLICT ("uploadRunId", "productId", "frequency") DO NOTHING,
-- then SELECT and reuse the existing Generation (and its stageId) on conflict.
-- Do not use ON CONFLICT DO UPDATE: generation rows are immutable by contract.

-- The row lock serializes allocation per Product/frequency. The trigger assigns
-- the next number and updates the active pointer only after the generation row
-- has passed its unique/FK/check constraints, all within the caller transaction.
CREATE FUNCTION "mf04_allocate_forecast_generation"() RETURNS trigger AS $$
DECLARE
  current_generation INTEGER;
BEGIN
  INSERT INTO "ForecastGenerationCounter" ("productId", "frequency", "lastGenerationNumber", "activeGenerationId", "updatedAt")
  VALUES (NEW."productId", NEW."frequency", 0, NULL, CURRENT_TIMESTAMP)
  ON CONFLICT ("productId", "frequency") DO NOTHING;

  SELECT "lastGenerationNumber" INTO current_generation
  FROM "ForecastGenerationCounter"
  WHERE "productId" = NEW."productId" AND "frequency" = NEW."frequency"
  FOR UPDATE;

  NEW."generationNumber" := current_generation + 1;
  NEW."stageType" := 'FORECAST';
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ForecastGeneration_allocate_before_insert"
  BEFORE INSERT ON "ForecastGeneration"
  FOR EACH ROW EXECUTE FUNCTION "mf04_allocate_forecast_generation"();

CREATE FUNCTION "mf04_activate_forecast_generation"() RETURNS trigger AS $$
BEGIN
  UPDATE "ForecastGenerationCounter"
  SET "lastGenerationNumber" = NEW."generationNumber",
      "activeGenerationId" = NEW."id",
      "updatedAt" = CURRENT_TIMESTAMP
  WHERE "productId" = NEW."productId" AND "frequency" = NEW."frequency";
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ForecastGeneration_activate_after_insert"
  AFTER INSERT ON "ForecastGeneration"
  FOR EACH ROW EXECUTE FUNCTION "mf04_activate_forecast_generation"();

CREATE FUNCTION "mf04_forecast_generation_immutable"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ForecastGeneration rows are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ForecastGeneration_immutable"
  BEFORE UPDATE OR DELETE ON "ForecastGeneration"
  FOR EACH ROW EXECUTE FUNCTION "mf04_forecast_generation_immutable"();

CREATE FUNCTION "mf04_forecast_generation_counter_guard"() RETURNS trigger AS $$
BEGIN
  IF NEW."lastGenerationNumber" < OLD."lastGenerationNumber"
    OR NEW."lastGenerationNumber" > OLD."lastGenerationNumber" + 1 THEN
    RAISE EXCEPTION 'ForecastGeneration counter must advance one generation at a time';
  END IF;
  IF NEW."lastGenerationNumber" = OLD."lastGenerationNumber"
    AND NEW."activeGenerationId" IS DISTINCT FROM OLD."activeGenerationId" THEN
    RAISE EXCEPTION 'Active ForecastGeneration can change only when a generation is allocated';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ForecastGenerationCounter_guard"
  BEFORE UPDATE ON "ForecastGenerationCounter"
  FOR EACH ROW EXECUTE FUNCTION "mf04_forecast_generation_counter_guard"();

ALTER TABLE "Prediction"
  ADD COLUMN "forecastGenerationId" TEXT,
  ADD COLUMN "forecastStageId" TEXT,
  ADD COLUMN "forecastInputFingerprint" TEXT,
  ADD COLUMN "successfulAttemptId" TEXT,
  ADD CONSTRAINT "Prediction_forecast_provenance_ck" CHECK (
    ("forecastGenerationId" IS NULL AND "forecastStageId" IS NULL
      AND "forecastInputFingerprint" IS NULL AND "successfulAttemptId" IS NULL)
    OR ("forecastGenerationId" IS NOT NULL AND "forecastStageId" IS NOT NULL
      AND "forecastInputFingerprint" IS NOT NULL AND "successfulAttemptId" IS NOT NULL)
  ),
  ADD CONSTRAINT "Prediction_forecast_generation_fkey"
    FOREIGN KEY ("forecastGenerationId", "forecastStageId", "productId", "freq", "forecastInputFingerprint")
    REFERENCES "ForecastGeneration" ("id", "stageId", "productId", "frequency", "inputFingerprint")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "Prediction_forecast_attempt_fkey"
    FOREIGN KEY ("successfulAttemptId", "forecastStageId")
    REFERENCES "DatasetProcessingStageAttempt" ("id", "stageId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "Prediction_forecast_generation_idx" ON "Prediction" ("forecastGenerationId");
CREATE INDEX "Prediction_successful_attempt_idx" ON "Prediction" ("successfulAttemptId");

COMMIT;
