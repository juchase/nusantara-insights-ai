-- Additive baseline upgrade; legacy rows retain NULL (unknown availability).
ALTER TABLE "Insight"
ADD COLUMN "sentimentAvailable" BOOLEAN;
