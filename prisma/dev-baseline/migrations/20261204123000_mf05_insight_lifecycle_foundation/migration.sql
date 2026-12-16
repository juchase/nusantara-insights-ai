-- Dev-baseline upgrade required by the canonical Insight persistence helpers.
-- Mirrors the official MF-02 schema objects needed by MF05 lifecycle tests:
-- Insight ownership/provenance and the NotificationOutbox table.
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

-- Match the production generation-key shape: uniqueness is enforced by the
-- canonical MF-02 lifecycle helper instead of the legacy unique index.
DROP INDEX "Insight_generationKey_key";
ALTER TABLE "Insight" ALTER COLUMN "generationKey" DROP NOT NULL;

CREATE TYPE "NotificationOutboxEventType" AS ENUM ('INSIGHT_COMPLETED', 'INSIGHT_HIGH_RISK');
CREATE TYPE "NotificationOutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'DELIVERED', 'FAILED');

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

CREATE INDEX "NotificationOutbox_status_next_attempt_created_idx"
  ON "NotificationOutbox" ("status", "nextAttemptAt", "createdAt");
CREATE INDEX "NotificationOutbox_status_lease_idx"
  ON "NotificationOutbox" ("status", "leaseExpiresAt");
CREATE INDEX "NotificationOutbox_owner_status_created_idx"
  ON "NotificationOutbox" ("ownerUserId", "status", "createdAt");

COMMIT;
