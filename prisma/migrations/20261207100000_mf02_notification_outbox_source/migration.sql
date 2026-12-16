-- MF02 Batch 2B: database-enforced idempotency for Outbox materialization.
-- Existing notifications remain legacy rows with sourceOutboxId = NULL.
BEGIN;

ALTER TABLE "Notification"
  ADD COLUMN "sourceOutboxId" TEXT;

CREATE UNIQUE INDEX "Notification_sourceOutboxId_key"
  ON "Notification" ("sourceOutboxId");

ALTER TABLE "Notification"
  ADD CONSTRAINT "Notification_sourceOutbox_fkey"
  FOREIGN KEY ("sourceOutboxId")
  REFERENCES "NotificationOutbox" ("id")
  ON DELETE RESTRICT
  ON UPDATE CASCADE;

COMMIT;
