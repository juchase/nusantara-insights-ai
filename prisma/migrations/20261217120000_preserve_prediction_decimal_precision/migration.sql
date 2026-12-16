-- Preserve fractional forecast values in Prediction numeric columns.
-- Existing integer values and nullable bounds remain unchanged by the lossless cast.
ALTER TABLE "Prediction"
  ALTER COLUMN "predictedSales" TYPE DOUBLE PRECISION USING "predictedSales"::DOUBLE PRECISION,
  ALTER COLUMN "upperBound" TYPE DOUBLE PRECISION USING "upperBound"::DOUBLE PRECISION,
  ALTER COLUMN "lowerBound" TYPE DOUBLE PRECISION USING "lowerBound"::DOUBLE PRECISION;
