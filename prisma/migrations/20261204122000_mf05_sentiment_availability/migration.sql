-- NULL preserves legacy rows whose generation-time sentiment availability is unknown.
ALTER TABLE "Insight"
ADD COLUMN "sentimentAvailable" BOOLEAN;
