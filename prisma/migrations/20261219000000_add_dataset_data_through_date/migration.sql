BEGIN;

ALTER TABLE "Dataset"
  ADD COLUMN "dataThroughDate" DATE;

COMMIT;
