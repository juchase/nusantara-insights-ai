BEGIN;

ALTER TABLE "DatasetUploadBatch"
  ADD COLUMN "sentimentSummary" JSONB;

COMMIT;
