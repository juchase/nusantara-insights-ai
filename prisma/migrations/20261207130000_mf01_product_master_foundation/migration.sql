BEGIN;

CREATE TYPE "ProductMasterStatus" AS ENUM ('ACTIVE', 'ARCHIVED');
CREATE TYPE "ProductMasterMappingStatus" AS ENUM ('PENDING', 'CONFIRMED', 'REJECTED', 'REVOKED');
CREATE TYPE "ProductMasterMappingMethod" AS ENUM ('MANUAL', 'VERIFIED_KEY', 'SUGGESTED', 'BACKFILL_SINGLETON');
CREATE TYPE "ProductMasterMappingEventType" AS ENUM ('CREATED', 'CONFIRMED', 'REJECTED', 'REVOKED', 'BACKFILL_SINGLETON');

CREATE TABLE "ProductMaster" (
  "id" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "canonicalName" TEXT NOT NULL,
  "description" TEXT,
  "status" "ProductMasterStatus" NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProductMaster_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductMaster_id_owner_key" UNIQUE ("id", "ownerUserId"),
  CONSTRAINT "ProductMaster_owner_fkey" FOREIGN KEY ("ownerUserId")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "ProductMaster_owner_status_created_idx"
  ON "ProductMaster" ("ownerUserId", "status", "createdAt");

CREATE TABLE "ProductMasterMapping" (
  "id" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "localProductId" TEXT NOT NULL,
  "productMasterId" TEXT NOT NULL,
  "status" "ProductMasterMappingStatus" NOT NULL DEFAULT 'PENDING',
  "mappingMethod" "ProductMasterMappingMethod" NOT NULL,
  "evidenceType" TEXT,
  "evidenceNamespace" TEXT,
  "normalizedKey" TEXT,
  "confirmedByUserId" TEXT,
  "confirmedAt" TIMESTAMP(3),
  "revokedByUserId" TEXT,
  "revokedAt" TIMESTAMP(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProductMasterMapping_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductMasterMapping_id_owner_key" UNIQUE ("id", "ownerUserId"),
  CONSTRAINT "ProductMasterMapping_version_ck" CHECK ("version" > 0),
  CONSTRAINT "ProductMasterMapping_confirmed_metadata_ck" CHECK (
    "status" NOT IN ('CONFIRMED', 'REVOKED') OR "confirmedAt" IS NOT NULL
  ),
  CONSTRAINT "ProductMasterMapping_revoked_metadata_ck" CHECK (
    "status" <> 'REVOKED' OR "revokedAt" IS NOT NULL
  ),
  CONSTRAINT "ProductMasterMapping_backfill_method_ck" CHECK (
    "mappingMethod" <> 'BACKFILL_SINGLETON' OR
    ("status" IN ('CONFIRMED', 'REVOKED') AND "confirmedAt" IS NOT NULL
      AND "evidenceType" IS NULL AND "evidenceNamespace" IS NULL AND "normalizedKey" IS NULL)
  ),
  CONSTRAINT "ProductMasterMapping_owner_fkey" FOREIGN KEY ("ownerUserId")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMasterMapping_local_product_owner_fkey"
    FOREIGN KEY ("localProductId", "ownerUserId")
    REFERENCES "Product"("id", "userId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMasterMapping_master_owner_fkey"
    FOREIGN KEY ("productMasterId", "ownerUserId")
    REFERENCES "ProductMaster"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMasterMapping_confirmer_fkey" FOREIGN KEY ("confirmedByUserId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ProductMasterMapping_revoker_fkey" FOREIGN KEY ("revokedByUserId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ProductMasterMapping_confirmed_local_product_uq"
  ON "ProductMasterMapping" ("localProductId") WHERE "status" = 'CONFIRMED';
CREATE INDEX "ProductMasterMapping_owner_master_status_idx"
  ON "ProductMasterMapping" ("ownerUserId", "productMasterId", "status", "createdAt");
CREATE INDEX "ProductMasterMapping_local_status_created_idx"
  ON "ProductMasterMapping" ("localProductId", "status", "createdAt");

CREATE TABLE "ProductMasterMappingEvent" (
  "id" TEXT NOT NULL,
  "mappingId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "actorUserId" TEXT,
  "fromStatus" "ProductMasterMappingStatus",
  "toStatus" "ProductMasterMappingStatus" NOT NULL,
  "eventType" "ProductMasterMappingEventType" NOT NULL,
  "reason" TEXT,
  "mappingMethodSnapshot" "ProductMasterMappingMethod" NOT NULL,
  "evidenceType" TEXT,
  "evidenceNamespace" TEXT,
  "normalizedKey" TEXT,
  "mappingVersion" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductMasterMappingEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductMasterMappingEvent_mapping_version_key" UNIQUE ("mappingId", "mappingVersion"),
  CONSTRAINT "ProductMasterMappingEvent_version_ck" CHECK ("mappingVersion" > 0),
  CONSTRAINT "ProductMasterMappingEvent_mapping_owner_fkey"
    FOREIGN KEY ("mappingId", "ownerUserId")
    REFERENCES "ProductMasterMapping"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMasterMappingEvent_actor_fkey" FOREIGN KEY ("actorUserId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "ProductMasterMappingEvent_owner_mapping_created_idx"
  ON "ProductMasterMappingEvent" ("ownerUserId", "mappingId", "createdAt");

-- Stable, namespace-separated IDs make interrupted/backfilled runs idempotent.
CREATE FUNCTION "mf01_product_master_backfill_uuid"(seed TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT AS $$
  SELECT substr(d, 1, 8) || '-' || substr(d, 9, 4) || '-5' || substr(d, 14, 3)
       || '-a' || substr(d, 18, 3) || '-' || substr(d, 21, 12)
  FROM (SELECT md5(seed) AS d) AS digest
$$;
REVOKE ALL ON FUNCTION "mf01_product_master_backfill_uuid"(TEXT) FROM PUBLIC;

-- May be called with a fixture-local ID array by an isolated integration test.
-- NULL means the one-time migration backfill of every legacy local Product.
-- Existing confirmed mappings and prior singleton rows are never rewritten.
CREATE FUNCTION "mf01_backfill_product_master_singletons"(product_ids TEXT[] DEFAULT NULL)
RETURNS BIGINT LANGUAGE plpgsql AS $$
DECLARE
  product_row RECORD;
  master_id TEXT;
  mapping_id TEXT;
  event_id TEXT;
  inserted_id TEXT;
  existing_mapping RECORD;
  existing_master RECORD;
  existing_event RECORD;
  created_count BIGINT := 0;
BEGIN
  IF product_ids IS NOT NULL AND EXISTS (
    SELECT 1 FROM unnest(product_ids) AS requested(id)
    LEFT JOIN "Product" p ON p.id = requested.id
    WHERE p.id IS NULL
  ) THEN
    RAISE EXCEPTION 'ProductMaster singleton backfill contains an unknown local Product ID';
  END IF;

  FOR product_row IN
    SELECT p.id, p."userId", p.name
    FROM "Product" p
    WHERE product_ids IS NULL OR p.id = ANY(product_ids)
    ORDER BY p.id
    FOR UPDATE OF p
  LOOP
    master_id := "mf01_product_master_backfill_uuid"('mf01:master:' || product_row.id);
    mapping_id := "mf01_product_master_backfill_uuid"('mf01:mapping:' || product_row.id);
    event_id := "mf01_product_master_backfill_uuid"('mf01:event:' || product_row.id);

    SELECT m.id, m."productMasterId", m."ownerUserId", m."localProductId", m."mappingMethod"
      INTO existing_mapping
    FROM "ProductMasterMapping" m
    WHERE m."localProductId" = product_row.id
      AND m."ownerUserId" = product_row."userId"
      AND m."mappingMethod" = 'BACKFILL_SINGLETON'
    ORDER BY m."createdAt", m.id
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
      IF existing_mapping.id <> mapping_id
        OR existing_mapping."productMasterId" <> master_id
        OR existing_mapping."localProductId" <> product_row.id
        OR existing_mapping."ownerUserId" <> product_row."userId" THEN
        RAISE EXCEPTION 'ProductMaster singleton backfill ledger conflicts for Product %', product_row.id;
      END IF;
      SELECT pm.id, pm."ownerUserId", pm."canonicalName"
        INTO existing_master
      FROM "ProductMaster" pm
      WHERE pm.id = master_id
      FOR UPDATE;
      IF NOT FOUND OR existing_master."ownerUserId" <> product_row."userId" THEN
        RAISE EXCEPTION 'ProductMaster singleton master conflicts for Product %', product_row.id;
      END IF;
      SELECT e.id, e."ownerUserId", e."fromStatus", e."toStatus", e."eventType",
             e."mappingMethodSnapshot", e."reason", e."evidenceType", e."evidenceNamespace", e."normalizedKey"
        INTO existing_event
      FROM "ProductMasterMappingEvent" e
      WHERE e."mappingId" = mapping_id AND e."mappingVersion" = 1;
      IF FOUND THEN
        IF existing_event.id <> event_id OR existing_event."ownerUserId" <> product_row."userId"
          OR existing_event."fromStatus" IS NOT NULL
          OR existing_event."eventType" <> 'BACKFILL_SINGLETON'::"ProductMasterMappingEventType"
          OR existing_event."toStatus" <> 'CONFIRMED'::"ProductMasterMappingStatus"
          OR existing_event."mappingMethodSnapshot" <> 'BACKFILL_SINGLETON'::"ProductMasterMappingMethod"
          OR existing_event.reason IS DISTINCT FROM 'Initial one-to-one ProductMaster backfill'
          OR existing_event."evidenceType" IS NOT NULL
          OR existing_event."evidenceNamespace" IS NOT NULL
          OR existing_event."normalizedKey" IS NOT NULL THEN
          RAISE EXCEPTION 'ProductMaster singleton event conflicts for Product %', product_row.id;
        END IF;
      ELSE
        INSERT INTO "ProductMasterMappingEvent" (
          "id", "mappingId", "ownerUserId", "fromStatus", "toStatus", "eventType",
          "reason", "mappingMethodSnapshot", "mappingVersion"
        ) VALUES (
          event_id, mapping_id, product_row."userId", NULL, 'CONFIRMED', 'BACKFILL_SINGLETON',
          'Initial one-to-one ProductMaster backfill', 'BACKFILL_SINGLETON', 1
        );
      END IF;
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1 FROM "ProductMasterMapping" m
      WHERE m."localProductId" = product_row.id
        AND m."ownerUserId" = product_row."userId"
        AND m.status = 'CONFIRMED'
    ) THEN
      RAISE EXCEPTION 'ProductMaster singleton backfill conflicts with an existing confirmed mapping for Product %', product_row.id;
    END IF;

    INSERT INTO "ProductMaster" ("id", "ownerUserId", "canonicalName", status, "updatedAt")
    VALUES (master_id, product_row."userId", product_row.name, 'ACTIVE', CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING;
    IF NOT EXISTS (
      SELECT 1 FROM "ProductMaster" pm
      WHERE pm.id = master_id AND pm."ownerUserId" = product_row."userId"
        AND pm."canonicalName" = product_row.name
    ) THEN
      RAISE EXCEPTION 'ProductMaster singleton ID conflicts for Product %', product_row.id;
    END IF;

    INSERT INTO "ProductMasterMapping" (
      "id", "ownerUserId", "localProductId", "productMasterId", status,
      "mappingMethod", "confirmedAt", version, "updatedAt"
    ) VALUES (
      mapping_id, product_row."userId", product_row.id, master_id, 'CONFIRMED',
      'BACKFILL_SINGLETON', CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP
    ) ON CONFLICT ("id") DO NOTHING
    RETURNING "id" INTO inserted_id;

    IF inserted_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM "ProductMasterMapping" m
      WHERE m.id = mapping_id AND m."ownerUserId" = product_row."userId"
        AND m."localProductId" = product_row.id AND m."productMasterId" = master_id
        AND m."mappingMethod" = 'BACKFILL_SINGLETON'
    ) THEN
      RAISE EXCEPTION 'ProductMaster singleton mapping conflicts for Product %', product_row.id;
    END IF;

    INSERT INTO "ProductMasterMappingEvent" (
      "id", "mappingId", "ownerUserId", "fromStatus", "toStatus", "eventType",
      reason, "mappingMethodSnapshot", "mappingVersion"
    ) VALUES (
      event_id, mapping_id, product_row."userId", NULL, 'CONFIRMED', 'BACKFILL_SINGLETON',
      'Initial one-to-one ProductMaster backfill', 'BACKFILL_SINGLETON', 1
    ) ON CONFLICT ("mappingId", "mappingVersion") DO NOTHING;

    SELECT e.id, e."ownerUserId", e."fromStatus", e."toStatus", e."eventType",
           e."mappingMethodSnapshot", e."reason"
      INTO existing_event
    FROM "ProductMasterMappingEvent" e
    WHERE e."mappingId" = mapping_id AND e."mappingVersion" = 1;
    IF NOT FOUND OR existing_event.id <> event_id
      OR existing_event."ownerUserId" <> product_row."userId"
      OR existing_event."fromStatus" IS NOT NULL
      OR existing_event."toStatus" <> 'CONFIRMED'::"ProductMasterMappingStatus"
      OR existing_event."eventType" <> 'BACKFILL_SINGLETON'::"ProductMasterMappingEventType"
      OR existing_event."mappingMethodSnapshot" <> 'BACKFILL_SINGLETON'::"ProductMasterMappingMethod"
      OR existing_event.reason IS DISTINCT FROM 'Initial one-to-one ProductMaster backfill' THEN
      RAISE EXCEPTION 'ProductMaster singleton event conflicts for Product %', product_row.id;
    END IF;

    IF inserted_id IS NOT NULL THEN created_count := created_count + 1; END IF;
  END LOOP;
  RETURN created_count;
END;
$$;
REVOKE ALL ON FUNCTION "mf01_backfill_product_master_singletons"(TEXT[]) FROM PUBLIC;

-- Each existing local Product becomes its own Master. No name, key, role, or
-- Dataset matching is performed. The function can safely resume/re-run.
SELECT "mf01_backfill_product_master_singletons"(NULL);

COMMIT;
