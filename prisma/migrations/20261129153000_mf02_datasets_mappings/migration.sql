-- MF-02 portable Prisma migration: structural preflight, dynamic baseline,
-- schema changes, deterministic backfill, and reconciliation are atomic.
BEGIN;

DO $$
DECLARE req record;
BEGIN
  FOR req IN SELECT unnest(ARRAY['User','Product','Review','Sales','Prediction','ForecastModelSelection','KeywordSummary','Insight','AiLog']) AS table_name LOOP
    IF to_regclass(format('public.%I',req.table_name)) IS NULL THEN
      RAISE EXCEPTION 'MF-02 source table public.% is missing',req.table_name;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('User','id'),('Product','id'),('Product','userId'),('Product','name'),('Product','category'),('Product','createdAt'),
      ('Review','productId'),('Sales','productId'),('Prediction','productId'),
      ('ForecastModelSelection','productId'),('KeywordSummary','productId'),('Insight','productId'),('AiLog','productId')
    ) AS required(table_name,column_name)
    LEFT JOIN information_schema.columns c
      ON c.table_schema='public' AND c.table_name=required.table_name AND c.column_name=required.column_name
    WHERE c.column_name IS NULL
  ) THEN RAISE EXCEPTION 'MF-02 source schema is missing required columns'; END IF;

  IF to_regclass('public."Dataset"') IS NOT NULL
     OR to_regclass('public."ProductMapping"') IS NOT NULL
     OR to_regclass('public."ProductMappingStatusEvent"') IS NOT NULL
     OR to_regclass('public."LegacyProductMigration"') IS NOT NULL
     OR to_regtype('public."DatasetType"') IS NOT NULL
     OR to_regtype('public."DatasetStatus"') IS NOT NULL
     OR to_regtype('public."ProductMappingStatus"') IS NOT NULL
     OR to_regtype('public."InsightScope"') IS NOT NULL
     OR to_regtype('public."MappingActorType"') IS NOT NULL
     OR EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='Product' AND column_name IN ('datasetId','externalProductKey'))
     OR EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='Insight' AND column_name IN ('scope','productMappingId','mappingVersion','mappingValidatedAt','mappingReviewProductId','mappingSalesProductId','isActive','isStale','staleAt','staleReason')) THEN
    RAISE EXCEPTION 'MF-02 schema objects or columns already exist; inspect partial migration state';
  END IF;
END $$;

-- Prevent concurrent changes between invariant checks, the baseline snapshot,
-- and the transactional backfill. Readers remain possible during this lock.
LOCK TABLE "User","Product","Review","Sales","Prediction","ForecastModelSelection","KeywordSummary","Insight","AiLog"
  IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE idx_oid oid; actual_definition TEXT;
BEGIN

  IF EXISTS(SELECT 1 FROM "Product" p LEFT JOIN "User" u ON u.id=p."userId" WHERE u.id IS NULL)
     OR EXISTS(SELECT 1 FROM "Review" r LEFT JOIN "Product" p ON p.id=r."productId" WHERE p.id IS NULL)
     OR EXISTS(SELECT 1 FROM "Sales" s LEFT JOIN "Product" p ON p.id=s."productId" WHERE p.id IS NULL)
     OR EXISTS(SELECT 1 FROM "Prediction" x LEFT JOIN "Product" p ON p.id=x."productId" WHERE p.id IS NULL)
     OR EXISTS(SELECT 1 FROM "ForecastModelSelection" x LEFT JOIN "Product" p ON p.id=x."productId" WHERE p.id IS NULL)
     OR EXISTS(SELECT 1 FROM "KeywordSummary" k LEFT JOIN "Product" p ON p.id=k."productId" WHERE p.id IS NULL)
     OR EXISTS(SELECT 1 FROM "Insight" i LEFT JOIN "Product" p ON p.id=i."productId" WHERE p.id IS NULL)
     OR EXISTS(SELECT 1 FROM "AiLog" a LEFT JOIN "Product" p ON p.id=a."productId" WHERE p.id IS NULL) THEN
    RAISE EXCEPTION 'MF-02 source data contains orphan or invalid tenant-owned Product relations';
  END IF;

  IF EXISTS(
    SELECT 1 FROM "Product" src
    JOIN "Product" existing
      ON existing.id=substr(md5('mf02-review-product:'||src.id),1,8)||'-'||substr(md5('mf02-review-product:'||src.id),9,4)||'-'||substr(md5('mf02-review-product:'||src.id),13,4)||'-'||substr(md5('mf02-review-product:'||src.id),17,4)||'-'||substr(md5('mf02-review-product:'||src.id),21,12)
    WHERE EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=src.id)
      AND EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=src.id)
  ) THEN RAISE EXCEPTION 'A deterministic MF-02 REVIEW Product ID already exists'; END IF;

  -- A same-named unexpected index must stop before any persistent DDL.
  idx_oid := to_regclass('public."Product_name_key"');
  IF idx_oid IS NOT NULL THEN
    SELECT pg_get_indexdef(i.indexrelid) INTO actual_definition
    FROM pg_index i
    JOIN pg_class t ON t.oid=i.indrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attname='name'
    WHERE i.indexrelid=idx_oid AND n.nspname='public' AND t.relname='Product'
      AND i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnatts=1 AND i.indkey[0]=a.attnum
      AND pg_get_indexdef(i.indexrelid)='CREATE UNIQUE INDEX "Product_name_key" ON public."Product" USING btree (name)';
    IF actual_definition IS NULL THEN
      RAISE EXCEPTION 'public.Product_name_key definition differs from expected global unique Product(name) index';
    END IF;
    IF EXISTS(SELECT 1 FROM pg_constraint WHERE conindid=idx_oid) THEN
      RAISE EXCEPTION 'Product_name_key is constraint-backed and cannot be safely dropped as an index';
    END IF;
  END IF;
  IF EXISTS(
    SELECT 1 FROM pg_index i
    JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attname='name'
    WHERE n.nspname='public' AND t.relname='Product' AND i.indisunique AND i.indisvalid
      AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnatts=1 AND i.indkey[0]=a.attnum
      AND i.indexrelid<>COALESCE(idx_oid,0::oid)
  ) THEN RAISE EXCEPTION 'An alternate global unique Product.name index conflicts with MF-02'; END IF;
END $$;

-- Snapshot counts and role classification inside the same transaction. These
-- values make conservation checks portable across tenants and dataset sizes.
CREATE TEMP TABLE mf02_migration_baseline ON COMMIT DROP AS
SELECT
  (SELECT count(*) FROM "Product")::bigint AS product_count,
  (SELECT count(*) FROM "Review")::bigint AS review_count,
  (SELECT count(*) FROM "Sales")::bigint AS sales_count,
  (SELECT count(*) FROM "Prediction")::bigint AS prediction_count,
  (SELECT count(*) FROM "ForecastModelSelection")::bigint AS forecast_selection_count,
  (SELECT count(*) FROM "KeywordSummary")::bigint AS keyword_summary_count,
  (SELECT count(*) FROM "Insight")::bigint AS insight_count,
  (SELECT count(*) FROM "AiLog")::bigint AS ai_log_count,
  (SELECT count(*) FROM "Product" p WHERE EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id))::bigint AS review_products,
  (SELECT count(*) FROM "Product" p WHERE EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id))::bigint AS sales_products,
  (SELECT count(*) FROM "Product" p WHERE NOT EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id) AND NOT EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id))::bigint AS legacy_products,
  (SELECT count(*) FROM "Product" p WHERE EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id) AND EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id))::bigint AS mixed_products;

DO $$
DECLARE b RECORD; classified_count bigint;
BEGIN
  SELECT * INTO STRICT b FROM pg_temp.mf02_migration_baseline;
  SELECT count(*) FILTER (WHERE has_review AND NOT has_sales)
       + count(*) FILTER (WHERE has_sales AND NOT has_review)
       + count(*) FILTER (WHERE has_review AND has_sales)
       + count(*) FILTER (WHERE NOT has_review AND NOT has_sales)
    INTO classified_count
  FROM (
    SELECT p.id,
      EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id) AS has_review,
      EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id) AS has_sales
    FROM "Product" p
  ) classified;
  IF classified_count IS DISTINCT FROM b.product_count THEN
    RAISE EXCEPTION 'MF-02 legacy-only invariant failed after source lock: Product classification does not cover every source Product exactly once (products %, classified %)', b.product_count, classified_count;
  END IF;
END $$;

-- Retain source-level classification before any child rows are moved.
CREATE TEMP TABLE mf02_source_products ON COMMIT DROP AS
SELECT p.id AS "sourceProductId",p."userId" AS "ownerUserId",
  EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id) AS has_review,
  EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id) AS has_sales
FROM "Product" p;

CREATE TYPE "DatasetType" AS ENUM ('REVIEW','SALES','LEGACY_UNCLASSIFIED');
CREATE TYPE "DatasetStatus" AS ENUM ('STAGING','READY','PROCESSING','PROCESSED','PARTIAL','FAILED','LEGACY');
CREATE TYPE "ProductMappingStatus" AS ENUM ('PENDING','VALIDATED','REJECTED','REVOKED');
CREATE TYPE "InsightScope" AS ENUM ('REVIEW_ONLY','SALES_ONLY','MAPPED_COMBINED','LEGACY_UNVERIFIED');
CREATE TYPE "MappingActorType" AS ENUM ('USER','SYSTEM');

CREATE TABLE "Dataset" (
  "id" TEXT PRIMARY KEY,
  "ownerUserId" TEXT NOT NULL,
  "type" "DatasetType" NOT NULL,
  "source" TEXT NOT NULL,
  "sourceSystem" TEXT,
  "displayName" TEXT,
  "checksum" TEXT,
  "status" "DatasetStatus" NOT NULL DEFAULT 'STAGING',
  "schemaVersion" TEXT,
  "rowsAccepted" INTEGER NOT NULL DEFAULT 0 CHECK("rowsAccepted">=0),
  "rowsRejected" INTEGER NOT NULL DEFAULT 0 CHECK("rowsRejected">=0),
  "sourceMetadata" JSONB,
  "migrationKey" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Dataset_id_owner_key" UNIQUE("id","ownerUserId"),
  CONSTRAINT "Dataset_owner_fkey" FOREIGN KEY("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "Dataset_owner_type_status_idx" ON "Dataset"("ownerUserId","type","status");

ALTER TABLE "Product" ADD COLUMN "datasetId" TEXT;
ALTER TABLE "Product" ADD COLUMN "externalProductKey" TEXT;
ALTER TABLE "Product" ADD CONSTRAINT "Product_id_user_key" UNIQUE("id","userId");
ALTER TABLE "Product" ADD CONSTRAINT "Product_id_dataset_user_key" UNIQUE("id","datasetId","userId");

-- Approved design: Product.name is a display label and is allowed to repeat.
-- The historical DB still has this index although a prior migration intended to drop it.
DO $$
DECLARE idx_oid oid; actual_definition TEXT;
BEGIN
  idx_oid := to_regclass('public."Product_name_key"');
  IF idx_oid IS NOT NULL THEN
    SELECT pg_get_indexdef(i.indexrelid) INTO actual_definition
    FROM pg_index i
    JOIN pg_class t ON t.oid=i.indrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attname='name'
    WHERE i.indexrelid=idx_oid
      AND n.nspname='public' AND t.relname='Product'
      AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
      AND i.indexprs IS NULL AND i.indnatts=1 AND i.indkey[0]=a.attnum
      AND pg_get_indexdef(i.indexrelid) = 'CREATE UNIQUE INDEX "Product_name_key" ON public."Product" USING btree (name)';
    IF actual_definition IS NULL THEN
      RAISE EXCEPTION 'public.Product_name_key definition differs from expected global unique Product(name) index';
    END IF;
  END IF;
END $$;
DROP INDEX IF EXISTS public."Product_name_key";
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class t ON t.oid=i.indrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attname='name'
    WHERE n.nspname='public' AND t.relname='Product' AND i.indisunique
      AND i.indnatts=1 AND i.indkey[0]=a.attnum
  ) THEN RAISE EXCEPTION 'A global unique index on Product.name remains'; END IF;
END $$;

ALTER TABLE "Insight" ADD COLUMN "scope" "InsightScope" NOT NULL DEFAULT 'LEGACY_UNVERIFIED';
ALTER TABLE "Insight" ADD COLUMN "productMappingId" TEXT;
ALTER TABLE "Insight" ADD COLUMN "mappingVersion" INTEGER;
ALTER TABLE "Insight" ADD COLUMN "mappingValidatedAt" TIMESTAMP(3);
ALTER TABLE "Insight" ADD COLUMN "mappingReviewProductId" TEXT;
ALTER TABLE "Insight" ADD COLUMN "mappingSalesProductId" TEXT;
ALTER TABLE "Insight" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE "Insight" ADD COLUMN "isStale" BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE "Insight" ADD COLUMN "staleAt" TIMESTAMP(3);
ALTER TABLE "Insight" ADD COLUMN "staleReason" TEXT;

CREATE TABLE "ProductMapping" (
  "id" TEXT PRIMARY KEY,
  "ownerUserId" TEXT NOT NULL,
  "reviewDatasetId" TEXT NOT NULL,
  "salesDatasetId" TEXT NOT NULL,
  "reviewProductId" TEXT NOT NULL,
  "salesProductId" TEXT NOT NULL,
  "status" "ProductMappingStatus" NOT NULL DEFAULT 'PENDING',
  "version" INTEGER NOT NULL DEFAULT 1 CHECK("version">0),
  "createdByUserId" TEXT NOT NULL,
  "lastValidatedByUserId" TEXT,
  "lastValidatedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductMapping_id_owner_key" UNIQUE("id","ownerUserId"),
  CONSTRAINT "ProductMapping_owner_fkey" FOREIGN KEY("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMapping_creator_fkey" FOREIGN KEY("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMapping_validator_fkey" FOREIGN KEY("lastValidatedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMapping_review_dataset_fkey" FOREIGN KEY("reviewDatasetId","ownerUserId") REFERENCES "Dataset"("id","ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMapping_sales_dataset_fkey" FOREIGN KEY("salesDatasetId","ownerUserId") REFERENCES "Dataset"("id","ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMapping_review_product_fkey" FOREIGN KEY("reviewProductId","reviewDatasetId","ownerUserId") REFERENCES "Product"("id","datasetId","userId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMapping_sales_product_fkey" FOREIGN KEY("salesProductId","salesDatasetId","ownerUserId") REFERENCES "Product"("id","datasetId","userId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductMapping_validated_metadata_ck" CHECK("status"<>'VALIDATED' OR ("lastValidatedByUserId" IS NOT NULL AND "lastValidatedAt" IS NOT NULL))
);
CREATE INDEX "ProductMapping_owner_status_idx" ON "ProductMapping"("ownerUserId","status");
CREATE INDEX "ProductMapping_dataset_pair_status_idx" ON "ProductMapping"("reviewDatasetId","salesDatasetId","status");
-- PENDING reserves both sides within the dataset-pair scope; REJECTED/REVOKED release them.
CREATE UNIQUE INDEX "ProductMapping_active_review_scope_uq" ON "ProductMapping"("reviewDatasetId","salesDatasetId","reviewProductId") WHERE "status" IN ('PENDING','VALIDATED');
CREATE UNIQUE INDEX "ProductMapping_active_sales_scope_uq" ON "ProductMapping"("reviewDatasetId","salesDatasetId","salesProductId") WHERE "status" IN ('PENDING','VALIDATED');

CREATE TABLE "ProductMappingStatusEvent" (
  "id" TEXT PRIMARY KEY,
  "productMappingId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "actorUserId" TEXT,
  "actorType" "MappingActorType" NOT NULL,
  "fromStatus" "ProductMappingStatus",
  "toStatus" "ProductMappingStatus" NOT NULL,
  "reason" TEXT NOT NULL CHECK(length(trim("reason"))>0),
  "mappingVersion" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MappingEvent_mapping_fkey" FOREIGN KEY("productMappingId","ownerUserId") REFERENCES "ProductMapping"("id","ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MappingEvent_actor_fkey" FOREIGN KEY("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MappingEvent_version_key" UNIQUE("productMappingId","mappingVersion"),
  CONSTRAINT "MappingEvent_actor_tenant_ck" CHECK(("actorType"='USER' AND "actorUserId"="ownerUserId") OR ("actorType"='SYSTEM' AND "actorUserId" IS NULL))
);
CREATE INDEX "MappingEvent_owner_mapping_created_idx" ON "ProductMappingStatusEvent"("ownerUserId","productMappingId","createdAt");

CREATE TABLE "LegacyProductMigration" (
  "id" TEXT PRIMARY KEY,
  "sourceProductId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "role" "DatasetType" NOT NULL,
  "datasetId" TEXT NOT NULL,
  "targetProductId" TEXT NOT NULL,
  "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LegacyProductMigration_source_role_key" UNIQUE("sourceProductId","role"),
  CONSTRAINT "LegacyProductMigration_owner_fkey" FOREIGN KEY("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "LegacyProductMigration_dataset_fkey" FOREIGN KEY("datasetId","ownerUserId") REFERENCES "Dataset"("id","ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "LegacyProductMigration_source_fkey" FOREIGN KEY("sourceProductId","ownerUserId") REFERENCES "Product"("id","userId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "LegacyProductMigration_target_fkey" FOREIGN KEY("targetProductId","datasetId","ownerUserId") REFERENCES "Product"("id","datasetId","userId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "LegacyProductMigration_dataset_owner_idx" ON "LegacyProductMigration"("datasetId","ownerUserId");

CREATE UNIQUE INDEX "Product_dataset_externalKey_nonnull_uq" ON "Product"("datasetId","externalProductKey") WHERE "externalProductKey" IS NOT NULL;

-- Dataset role enforcement for child rows; unclassified legacy products can
-- remain without Review/Sales rows but cannot receive either kind.
CREATE FUNCTION "mf02_validate_product_child_dataset_type"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actual_type "DatasetType"; expected_type "DatasetType";
BEGIN
  expected_type := CASE WHEN TG_TABLE_NAME='Review' THEN 'REVIEW'::"DatasetType" ELSE 'SALES'::"DatasetType" END;
  SELECT d.type INTO actual_type FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId" WHERE p.id=NEW."productId";
  IF actual_type IS DISTINCT FROM expected_type THEN
    RAISE EXCEPTION '% rows require Product in % Dataset',TG_TABLE_NAME,expected_type;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Review_dataset_type_guard" BEFORE INSERT OR UPDATE OF "productId" ON "Review" FOR EACH ROW EXECUTE FUNCTION "mf02_validate_product_child_dataset_type"();
CREATE TRIGGER "Sales_dataset_type_guard" BEFORE INSERT OR UPDATE OF "productId" ON "Sales" FOR EACH ROW EXECUTE FUNCTION "mf02_validate_product_child_dataset_type"();

CREATE FUNCTION "mf02_validate_product_dataset_reassignment"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_type "DatasetType";
BEGIN
  IF NEW."datasetId" IS NOT DISTINCT FROM OLD."datasetId" THEN RETURN NEW; END IF;
  SELECT type INTO target_type FROM "Dataset" WHERE id=NEW."datasetId" AND "ownerUserId"=NEW."userId";
  IF EXISTS(SELECT 1 FROM "Review" WHERE "productId"=OLD.id) AND target_type IS DISTINCT FROM 'REVIEW' THEN
    RAISE EXCEPTION 'Product with Review rows must remain in a REVIEW Dataset';
  END IF;
  IF EXISTS(SELECT 1 FROM "Sales" WHERE "productId"=OLD.id) AND target_type IS DISTINCT FROM 'SALES' THEN
    RAISE EXCEPTION 'Product with Sales rows must remain in a SALES Dataset';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Product_dataset_role_guard" BEFORE UPDATE OF "datasetId" ON "Product" FOR EACH ROW EXECUTE FUNCTION "mf02_validate_product_dataset_reassignment"();

CREATE FUNCTION "mf02_dataset_type_immutable_with_products"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type IS DISTINCT FROM OLD.type AND EXISTS(SELECT 1 FROM "Product" WHERE "datasetId"=OLD.id) THEN
    RAISE EXCEPTION 'Dataset type cannot change after Products have been assigned';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Dataset_type_guard" BEFORE UPDATE OF "type" ON "Dataset" FOR EACH ROW EXECUTE FUNCTION "mf02_dataset_type_immutable_with_products"();

-- Stable text UUID derived from source Product.id. No names participate in identity.
CREATE FUNCTION "mf02_uuid_text"(seed TEXT) RETURNS TEXT LANGUAGE SQL IMMUTABLE STRICT AS $$
  SELECT substr(md5(seed),1,8)||'-'||substr(md5(seed),9,4)||'-'||substr(md5(seed),13,4)||'-'||substr(md5(seed),17,4)||'-'||substr(md5(seed),21,12)
$$;
REVOKE ALL ON FUNCTION "mf02_uuid_text"(TEXT) FROM PUBLIC;

CREATE FUNCTION "mf02_backfill_legacy_products"() RETURNS void LANGUAGE plpgsql AS $$
DECLARE b RECORD; split_count bigint; expected_migrated_products bigint;
BEGIN
  SELECT * INTO b FROM pg_temp.mf02_migration_baseline;
  IF NOT FOUND THEN RAISE EXCEPTION 'MF-02 dynamic baseline is unavailable in this transaction'; END IF;
  expected_migrated_products := b.product_count + b.mixed_products;

  WITH src AS (
    SELECT p.id,p."userId",p.name,p.category,p."createdAt",
      EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id) hr,
      EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id) hs
    FROM "Product" p WHERE p."datasetId" IS NULL
  ), roles AS (
    SELECT id,"userId",name,CASE WHEN hs THEN 'SALES'::"DatasetType" WHEN hr THEN 'REVIEW'::"DatasetType" ELSE 'LEGACY_UNCLASSIFIED'::"DatasetType" END role FROM src
    UNION ALL SELECT id,"userId",name,'REVIEW'::"DatasetType" FROM src WHERE hr AND hs
  )
  INSERT INTO "Dataset"("id","ownerUserId","type","source","displayName","status","migrationKey")
  SELECT "mf02_uuid_text"('mf02-dataset:'||id||':'||role::text),"userId",role,'LEGACY_MIGRATION',name,'LEGACY','mf02-legacy:'||id||':'||role::text FROM roles
  ON CONFLICT("migrationKey") DO NOTHING;

  WITH mixed AS (
    SELECT p.* FROM "Product" p WHERE p."datasetId" IS NULL
      AND EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id)
      AND EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id)
  )
  INSERT INTO "Product"("id","userId","datasetId","externalProductKey","name","category","createdAt")
  SELECT "mf02_uuid_text"('mf02-review-product:'||m.id),m."userId",d.id,NULL,m.name,m.category,m."createdAt"
  FROM mixed m JOIN "Dataset" d ON d."migrationKey"='mf02-legacy:'||m.id||':REVIEW'
  ON CONFLICT("id") DO NOTHING;

  -- Move review-side child rows while legacy mixed Products are still
  -- unassigned. The new deterministic REVIEW Product already belongs to a
  -- REVIEW Dataset, so Review_dataset_type_guard accepts this update.
  UPDATE "Review" r SET "productId"="mf02_uuid_text"('mf02-review-product:'||src.id)
  FROM "Product" src
  WHERE src."datasetId" IS NULL
    AND EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=src.id)
    AND r."productId"=src.id;
  UPDATE "KeywordSummary" k SET "productId"="mf02_uuid_text"('mf02-review-product:'||src.id)
  FROM "Product" src
  WHERE src."datasetId" IS NULL
    AND EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=src.id)
    AND EXISTS(
      SELECT 1
      FROM "Product" review_product
      JOIN "Dataset" review_dataset
        ON review_dataset.id=review_product."datasetId"
       AND review_dataset."ownerUserId"=review_product."userId"
      WHERE review_product.id="mf02_uuid_text"('mf02-review-product:'||src.id)
        AND review_product."userId"=src."userId"
        AND review_dataset.type='REVIEW'
    )
    AND k."productId"=src.id;

  IF EXISTS(
    SELECT 1 FROM "Product" src
    WHERE src."datasetId" IS NULL
      AND EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=src.id)
      AND (EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=src.id)
        OR EXISTS(SELECT 1 FROM "KeywordSummary" k WHERE k."productId"=src.id))
  ) THEN RAISE EXCEPTION 'Review-side rows remain on a mixed source Product before SALES reassignment'; END IF;

  -- Reassign original Product IDs only after all mixed Review rows have left.
  -- Review-only Products remain REVIEW; sales Products retain their old IDs.
  UPDATE "Product" p SET "datasetId"=d.id
  FROM "Dataset" d WHERE p."datasetId" IS NULL AND d."migrationKey"='mf02-legacy:'||p.id||':'||
    CASE WHEN EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id) THEN 'SALES'
         WHEN EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id) THEN 'REVIEW' ELSE 'LEGACY_UNCLASSIFIED' END;

  -- Build ledger rows from the deterministic role Datasets. This avoids
  -- reclassifying a mixed Product after its Reviews have been moved.
  WITH role_datasets AS (
    SELECT d.id AS "datasetId",d."ownerUserId",d.type AS role,d."migrationKey",
      split_part(d."migrationKey",':',2) AS "sourceProductId"
    FROM "Dataset" d WHERE d."migrationKey" LIKE 'mf02-legacy:%'
  ), roles AS (
    SELECT r."sourceProductId",r."ownerUserId",r.role,r."datasetId",
      CASE WHEN r.role='REVIEW' AND EXISTS(
        SELECT 1 FROM "Dataset" sd WHERE sd."migrationKey"='mf02-legacy:'||r."sourceProductId"||':SALES'
      ) THEN "mf02_uuid_text"('mf02-review-product:'||r."sourceProductId")
      ELSE r."sourceProductId" END AS "targetProductId"
    FROM role_datasets r JOIN "Product" src ON src.id=r."sourceProductId" AND src."userId"=r."ownerUserId"
  )
  INSERT INTO "LegacyProductMigration"("id","sourceProductId","ownerUserId","role","datasetId","targetProductId")
  SELECT "mf02_uuid_text"('mf02-ledger:'||r."sourceProductId"||':'||r.role::text),r."sourceProductId",r."ownerUserId",r.role,r."datasetId",r."targetProductId"
  FROM roles r
  ON CONFLICT("sourceProductId","role") DO NOTHING;

  -- Conflicts are accepted only when the complete persisted ledger row agrees
  -- with the deterministic expected values; uniqueness alone is insufficient.
  IF EXISTS(
    SELECT 1 FROM "LegacyProductMigration" l
    LEFT JOIN "Dataset" d ON d.id=l."datasetId"
    LEFT JOIN "Product" src ON src.id=l."sourceProductId"
    LEFT JOIN "Product" dst ON dst.id=l."targetProductId"
    WHERE d.id IS NULL OR src.id IS NULL OR dst.id IS NULL
      OR l."ownerUserId" IS DISTINCT FROM src."userId"
      OR d."ownerUserId" IS DISTINCT FROM l."ownerUserId"
      OR d.type IS DISTINCT FROM l.role
      OR d."migrationKey" IS DISTINCT FROM 'mf02-legacy:'||l."sourceProductId"||':'||l.role::text
      OR d.id IS DISTINCT FROM "mf02_uuid_text"('mf02-dataset:'||l."sourceProductId"||':'||l.role::text)
      OR dst."userId" IS DISTINCT FROM l."ownerUserId"
      OR dst."datasetId" IS DISTINCT FROM l."datasetId"
      OR dst.name IS DISTINCT FROM src.name
      OR dst.category IS DISTINCT FROM src.category
      OR l."targetProductId" IS DISTINCT FROM CASE
        WHEN l.role='REVIEW' AND EXISTS(SELECT 1 FROM "Dataset" rd WHERE rd."migrationKey"='mf02-legacy:'||l."sourceProductId"||':SALES')
          THEN "mf02_uuid_text"('mf02-review-product:'||l."sourceProductId")
        ELSE l."sourceProductId" END
  ) THEN RAISE EXCEPTION 'LegacyProductMigration ledger conflict or target mismatch'; END IF;

  IF (SELECT count(*) FROM "LegacyProductMigration" WHERE role='SALES')<>b.sales_products
     OR (SELECT count(*) FROM "LegacyProductMigration" WHERE role='REVIEW')<>b.review_products
     OR (SELECT count(*) FROM "LegacyProductMigration" WHERE role='LEGACY_UNCLASSIFIED')<>b.legacy_products THEN
    RAISE EXCEPTION 'LegacyProductMigration role reconciliation mismatch';
  END IF;
  IF (SELECT count(*) FROM "LegacyProductMigration")<>expected_migrated_products
     OR (SELECT count(DISTINCT "sourceProductId") FROM "LegacyProductMigration")<>b.product_count
     OR (SELECT count(*) FROM "Dataset" WHERE "migrationKey" LIKE 'mf02-legacy:%')<>expected_migrated_products
     OR (SELECT count(*) FROM "Product")<>expected_migrated_products
     OR (SELECT count(*) FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type='SALES')<>b.sales_products
     OR (SELECT count(*) FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type='REVIEW')<>b.review_products
     OR (SELECT count(*) FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type='LEGACY_UNCLASSIFIED')<>b.legacy_products THEN
    RAISE EXCEPTION 'Product and migration-ledger role/total counts mismatch';
  END IF;
  IF EXISTS(
    SELECT 1 FROM "LegacyProductMigration" GROUP BY "sourceProductId","ownerUserId"
    HAVING count(*)<>CASE WHEN bool_or(role='SALES') AND bool_or(role='REVIEW') THEN 2 ELSE 1 END
       OR (bool_or(role='LEGACY_UNCLASSIFIED') AND (bool_or(role='SALES') OR bool_or(role='REVIEW')))
  ) THEN RAISE EXCEPTION 'Each mixed source must have exactly two role ledgers; every other source exactly one'; END IF;
  IF EXISTS(
    SELECT 1 FROM pg_temp.mf02_source_products src
    WHERE (SELECT count(*) FROM "LegacyProductMigration" l WHERE l."sourceProductId"=src."sourceProductId" AND l."ownerUserId"=src."ownerUserId")
       <> CASE WHEN src.has_review AND src.has_sales THEN 2 ELSE 1 END
      OR (src.has_sales AND NOT EXISTS(SELECT 1 FROM "LegacyProductMigration" l WHERE l."sourceProductId"=src."sourceProductId" AND l."ownerUserId"=src."ownerUserId" AND l.role='SALES' AND l."targetProductId"=src."sourceProductId"))
      OR (src.has_review AND NOT EXISTS(SELECT 1 FROM "LegacyProductMigration" l WHERE l."sourceProductId"=src."sourceProductId" AND l."ownerUserId"=src."ownerUserId" AND l.role='REVIEW' AND l."targetProductId"=CASE WHEN src.has_sales THEN "mf02_uuid_text"('mf02-review-product:'||src."sourceProductId") ELSE src."sourceProductId" END))
      OR (NOT src.has_review AND NOT src.has_sales AND NOT EXISTS(SELECT 1 FROM "LegacyProductMigration" l WHERE l."sourceProductId"=src."sourceProductId" AND l."ownerUserId"=src."ownerUserId" AND l.role='LEGACY_UNCLASSIFIED' AND l."targetProductId"=src."sourceProductId"))
  ) OR EXISTS(
    SELECT 1 FROM "LegacyProductMigration" l
    WHERE NOT EXISTS(SELECT 1 FROM pg_temp.mf02_source_products src WHERE src."sourceProductId"=l."sourceProductId" AND src."ownerUserId"=l."ownerUserId")
  ) THEN RAISE EXCEPTION 'Legacy ledger does not exactly match the pre-backfill classification of every source Product'; END IF;
  IF (SELECT count(*) FROM "Review")<>b.review_count
     OR (SELECT count(*) FROM "Sales")<>b.sales_count
     OR (SELECT count(*) FROM "Prediction")<>b.prediction_count
     OR (SELECT count(*) FROM "ForecastModelSelection")<>b.forecast_selection_count
     OR (SELECT count(*) FROM "KeywordSummary")<>b.keyword_summary_count
     OR (SELECT count(*) FROM "Insight")<>b.insight_count
     OR (SELECT count(*) FROM "AiLog")<>b.ai_log_count
     OR (SELECT count(*) FROM "ProductMapping")<>0
     OR (SELECT count(*) FROM "ProductMappingStatusEvent")<>0 THEN
    RAISE EXCEPTION 'MF-02 row conservation or no-auto-mapping invariant failed';
  END IF;
  IF EXISTS(SELECT 1 FROM "Review" r JOIN "Product" p ON p.id=r."productId" JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type IS DISTINCT FROM 'REVIEW')
     OR EXISTS(SELECT 1 FROM "KeywordSummary" k JOIN "Product" p ON p.id=k."productId" JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type IS DISTINCT FROM 'REVIEW')
     OR EXISTS(SELECT 1 FROM "Sales" s JOIN "Product" p ON p.id=s."productId" JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type IS DISTINCT FROM 'SALES') THEN
    RAISE EXCEPTION 'Review/Sales child row Dataset role mismatch after backfill';
  END IF;
  IF EXISTS(
    SELECT 1 FROM "Dataset" d
    WHERE d."migrationKey" LIKE 'mf02-legacy:%'
      AND NOT EXISTS(
        SELECT 1 FROM "LegacyProductMigration" l
        WHERE l."datasetId"=d.id AND l."ownerUserId"=d."ownerUserId" AND l.role=d.type
          AND d."migrationKey"='mf02-legacy:'||l."sourceProductId"||':'||l.role::text
      )
  ) THEN RAISE EXCEPTION 'Legacy migration Dataset is missing its matching ledger row'; END IF;
  IF (SELECT count(*) FROM "LegacyProductMigration" WHERE role='REVIEW' AND "sourceProductId"<>"targetProductId")<>b.mixed_products
     OR EXISTS(
       SELECT 1 FROM "LegacyProductMigration" r
       WHERE r.role='REVIEW' AND r."sourceProductId"<>r."targetProductId"
         AND NOT EXISTS(
           SELECT 1 FROM "LegacyProductMigration" s
           WHERE s."sourceProductId"=r."sourceProductId" AND s."ownerUserId"=r."ownerUserId"
             AND s.role='SALES' AND s."targetProductId"=s."sourceProductId"
         )
     ) THEN RAISE EXCEPTION 'Mixed source does not have matching retained SALES and split REVIEW ledger rows'; END IF;

  UPDATE "Insight" SET "scope"='LEGACY_UNVERIFIED',"isActive"=FALSE,"isStale"=TRUE,
    "staleAt"=COALESCE("staleAt",CURRENT_TIMESTAMP),
    "staleReason"=COALESCE("staleReason",'Legacy analysis lacks validated ProductMapping provenance')
  WHERE "productMappingId" IS NULL;

ALTER TABLE "Insight" ALTER COLUMN "scope" SET DEFAULT 'SALES_ONLY';

  SELECT count(*) INTO split_count FROM "LegacyProductMigration" WHERE role='REVIEW' AND "sourceProductId"<>"targetProductId";
  IF split_count<>b.mixed_products THEN RAISE EXCEPTION 'Review split count differs from dynamic mixed baseline: expected %, got %',b.mixed_products,split_count; END IF;
END $$;

REVOKE ALL ON FUNCTION "mf02_backfill_legacy_products"() FROM PUBLIC;
SELECT "mf02_backfill_legacy_products"();
-- A second invocation is a transaction-local idempotency assertion.
SELECT "mf02_backfill_legacy_products"();

ALTER TABLE "Product" ALTER COLUMN "datasetId" SET NOT NULL;
ALTER TABLE "Product" ADD CONSTRAINT "Product_dataset_owner_fkey" FOREIGN KEY("datasetId","userId") REFERENCES "Dataset"("id","ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_mapping_fkey" FOREIGN KEY("productMappingId") REFERENCES "ProductMapping"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_review_snapshot_fkey" FOREIGN KEY("mappingReviewProductId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_sales_snapshot_fkey" FOREIGN KEY("mappingSalesProductId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_mapping_snapshot_ck" CHECK(
  ("scope"='MAPPED_COMBINED' AND "productMappingId" IS NOT NULL AND "mappingVersion" IS NOT NULL AND "mappingValidatedAt" IS NOT NULL AND "mappingReviewProductId" IS NOT NULL AND "mappingSalesProductId" IS NOT NULL AND "mappingSalesProductId"="productId")
  OR ("scope"<>'MAPPED_COMBINED' AND "productMappingId" IS NULL AND "mappingVersion" IS NULL AND "mappingValidatedAt" IS NULL AND "mappingReviewProductId" IS NULL AND "mappingSalesProductId" IS NULL));
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_not_active_stale_ck" CHECK(NOT("isActive" AND "isStale"));
CREATE INDEX "Insight_product_active_created_idx" ON "Insight"("productId","isActive","createdAt");
CREATE INDEX "Insight_mapping_version_idx" ON "Insight"("productMappingId","mappingVersion");

CREATE FUNCTION "mf02_validate_mapping_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rt "DatasetType"; st "DatasetType"; rd TEXT; sd TEXT; ru TEXT; su TEXT;
BEGIN
  SELECT type INTO rt FROM "Dataset" WHERE id=NEW."reviewDatasetId" AND "ownerUserId"=NEW."ownerUserId";
  SELECT type INTO st FROM "Dataset" WHERE id=NEW."salesDatasetId" AND "ownerUserId"=NEW."ownerUserId";
  SELECT "datasetId","userId" INTO rd,ru FROM "Product" WHERE id=NEW."reviewProductId";
  SELECT "datasetId","userId" INTO sd,su FROM "Product" WHERE id=NEW."salesProductId";
  IF rt IS DISTINCT FROM 'REVIEW' OR st IS DISTINCT FROM 'SALES' OR rd IS DISTINCT FROM NEW."reviewDatasetId" OR sd IS DISTINCT FROM NEW."salesDatasetId" OR ru IS DISTINCT FROM NEW."ownerUserId" OR su IS DISTINCT FROM NEW."ownerUserId" THEN RAISE EXCEPTION 'ProductMapping scope/type/tenant mismatch'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductMapping_scope_guard" BEFORE INSERT OR UPDATE ON "ProductMapping" FOR EACH ROW EXECUTE FUNCTION "mf02_validate_mapping_scope"();

CREATE FUNCTION "mf02_mapping_status_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor TEXT; why TEXT;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'PENDING' OR NEW.version<>1 OR NEW."createdByUserId"<>NEW."ownerUserId"
       OR NEW."lastValidatedByUserId" IS NOT NULL OR NEW."lastValidatedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'New mapping must be owner-created PENDING version 1 with null validation metadata';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW."ownerUserId",NEW."reviewDatasetId",NEW."salesDatasetId",NEW."reviewProductId",NEW."salesProductId") IS DISTINCT FROM (OLD."ownerUserId",OLD."reviewDatasetId",OLD."salesDatasetId",OLD."reviewProductId",OLD."salesProductId") THEN RAISE EXCEPTION 'Mapping scope immutable; replace it with a new mapping'; END IF;
  IF NEW."createdByUserId" IS DISTINCT FROM OLD."createdByUserId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN RAISE EXCEPTION 'Mapping creator and creation time are immutable'; END IF;
  IF NEW.version IS DISTINCT FROM OLD.version THEN RAISE EXCEPTION 'Mapping version is managed by status transition trigger'; END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    actor:=current_setting('app.user_id',true); why:=current_setting('app.mapping_reason',true);
    IF actor IS DISTINCT FROM NEW."ownerUserId" OR COALESCE(length(trim(why)),0)=0 THEN RAISE EXCEPTION 'Owner and app.mapping_reason required'; END IF;
    IF NOT ((OLD.status='PENDING' AND NEW.status IN ('VALIDATED','REJECTED','REVOKED')) OR (OLD.status='VALIDATED' AND NEW.status='REVOKED')) THEN RAISE EXCEPTION 'Invalid mapping status transition'; END IF;
    IF NEW."lastValidatedByUserId" IS DISTINCT FROM OLD."lastValidatedByUserId" OR NEW."lastValidatedAt" IS DISTINCT FROM OLD."lastValidatedAt" THEN RAISE EXCEPTION 'Validation metadata cannot be supplied by caller'; END IF;
    NEW.version:=OLD.version+1;
    IF NEW.status='VALIDATED' THEN NEW."lastValidatedByUserId":=actor; NEW."lastValidatedAt":=CURRENT_TIMESTAMP; END IF;
  ELSE
    IF NEW."lastValidatedByUserId" IS DISTINCT FROM OLD."lastValidatedByUserId" OR NEW."lastValidatedAt" IS DISTINCT FROM OLD."lastValidatedAt" THEN RAISE EXCEPTION 'Validation metadata changes only through VALIDATED transition'; END IF;
    NEW.version:=OLD.version;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductMapping_status_guard" BEFORE INSERT OR UPDATE ON "ProductMapping" FOR EACH ROW EXECUTE FUNCTION "mf02_mapping_status_guard"();

CREATE FUNCTION "mf02_mapping_event_stale"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor TEXT; why TEXT;
BEGIN
  IF TG_OP='INSERT' THEN
    INSERT INTO "ProductMappingStatusEvent"("id","productMappingId","ownerUserId","actorUserId","actorType","fromStatus","toStatus","reason","mappingVersion")
    VALUES(gen_random_uuid()::text,NEW.id,NEW."ownerUserId",NEW."createdByUserId",'USER',NULL,'PENDING','Mapping dibuat',NEW.version);
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    actor:=current_setting('app.user_id',true); why:=current_setting('app.mapping_reason',true);
    INSERT INTO "ProductMappingStatusEvent"("id","productMappingId","ownerUserId","actorUserId","actorType","fromStatus","toStatus","reason","mappingVersion")
    VALUES(gen_random_uuid()::text,NEW.id,NEW."ownerUserId",actor,'USER',OLD.status,NEW.status,why,NEW.version);
    IF OLD.status='VALIDATED' AND NEW.status<>'VALIDATED' THEN
      UPDATE "Insight" SET "isActive"=FALSE,"isStale"=TRUE,"staleAt"=CURRENT_TIMESTAMP,"staleReason"='Referenced ProductMapping revoked'
      WHERE "productMappingId"=NEW.id AND "scope"='MAPPED_COMBINED' AND NOT "isStale";
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductMapping_history_stale" AFTER INSERT OR UPDATE ON "ProductMapping" FOR EACH ROW EXECUTE FUNCTION "mf02_mapping_event_stale"();

CREATE FUNCTION "mf02_insight_mapping_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m "ProductMapping"%ROWTYPE;
BEGIN
  IF TG_OP='INSERT' AND NEW.scope='MAPPED_COMBINED' AND (NOT NEW."isActive" OR NEW."isStale") THEN
    RAISE EXCEPTION 'New combined Insight must be active and non-stale';
  END IF;
  IF TG_OP='UPDATE' AND (OLD.scope='MAPPED_COMBINED' OR NEW.scope='MAPPED_COMBINED')
     AND (NEW."productId",NEW.scope,NEW."productMappingId",NEW."mappingVersion",NEW."mappingValidatedAt",NEW."mappingReviewProductId",NEW."mappingSalesProductId")
       IS DISTINCT FROM
         (OLD."productId",OLD.scope,OLD."productMappingId",OLD."mappingVersion",OLD."mappingValidatedAt",OLD."mappingReviewProductId",OLD."mappingSalesProductId") THEN
    RAISE EXCEPTION 'Combined Insight provenance is immutable; retain history and mark it stale/inactive instead';
  END IF;
  IF NEW.scope='MAPPED_COMBINED' AND NOT NEW."isStale" THEN
    -- FOR SHARE serializes Insight insertion with mapping revoke/update.
    SELECT * INTO m FROM "ProductMapping" WHERE id=NEW."productMappingId" FOR SHARE;
    IF NOT FOUND
       OR m.status IS DISTINCT FROM 'VALIDATED'::"ProductMappingStatus"
       OR NEW."productMappingId" IS DISTINCT FROM m.id
       OR NEW."productId" IS DISTINCT FROM m."salesProductId"
       OR NEW."mappingSalesProductId" IS DISTINCT FROM m."salesProductId"
       OR NEW."mappingReviewProductId" IS DISTINCT FROM m."reviewProductId"
       OR NEW."mappingVersion" IS DISTINCT FROM m.version
       OR NEW."mappingValidatedAt" IS DISTINCT FROM m."lastValidatedAt" THEN
      RAISE EXCEPTION 'Insight snapshot differs from validated mapping';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Insight_mapping_guard" BEFORE INSERT OR UPDATE ON "Insight" FOR EACH ROW EXECUTE FUNCTION "mf02_insight_mapping_guard"();

DO $$
DECLARE b RECORD; expected_products bigint;
BEGIN
  SELECT * INTO b FROM pg_temp.mf02_migration_baseline;
  IF NOT FOUND THEN RAISE EXCEPTION 'MF-02 dynamic baseline is unavailable for final reconciliation'; END IF;
  expected_products:=b.product_count+b.mixed_products;
  IF (SELECT count(*) FROM "Product")<>expected_products
     OR (SELECT count(*) FROM "Dataset" WHERE "migrationKey" LIKE 'mf02-legacy:%')<>expected_products
     OR (SELECT count(*) FROM "LegacyProductMigration")<>expected_products
     OR (SELECT count(*) FROM "Review")<>b.review_count
     OR (SELECT count(*) FROM "Sales")<>b.sales_count
     OR (SELECT count(*) FROM "Prediction")<>b.prediction_count
     OR (SELECT count(*) FROM "ForecastModelSelection")<>b.forecast_selection_count
     OR (SELECT count(*) FROM "KeywordSummary")<>b.keyword_summary_count
     OR (SELECT count(*) FROM "Insight")<>b.insight_count
     OR (SELECT count(*) FROM "AiLog")<>b.ai_log_count
     OR (SELECT count(*) FROM "ProductMapping")<>0
     OR (SELECT count(*) FROM "ProductMappingStatusEvent")<>0 THEN
    RAISE EXCEPTION 'MF-02 dynamic postcondition row conservation mismatch';
  END IF;
  IF (SELECT count(*) FROM "LegacyProductMigration" WHERE role='SALES')<>b.sales_products
     OR (SELECT count(*) FROM "LegacyProductMigration" WHERE role='REVIEW')<>b.review_products
     OR (SELECT count(*) FROM "LegacyProductMigration" WHERE role='LEGACY_UNCLASSIFIED')<>b.legacy_products
     OR (SELECT count(*) FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type='SALES')<>b.sales_products
     OR (SELECT count(*) FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type='REVIEW')<>b.review_products
     OR (SELECT count(*) FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type='LEGACY_UNCLASSIFIED')<>b.legacy_products THEN
    RAISE EXCEPTION 'MF-02 dynamic Product/ledger role count mismatch';
  END IF;
  IF EXISTS(SELECT 1 FROM "Insight" WHERE scope<>'LEGACY_UNVERIFIED' OR "isActive" OR NOT "isStale") THEN RAISE EXCEPTION 'Legacy insight state mismatch'; END IF;
  IF EXISTS(SELECT 1 FROM "Product" p LEFT JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId" WHERE d.id IS NULL) THEN RAISE EXCEPTION 'Product dataset owner orphan'; END IF;
  IF EXISTS(SELECT 1 FROM "Review" r JOIN "Product" p ON p.id=r."productId" JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type IS DISTINCT FROM 'REVIEW') THEN RAISE EXCEPTION 'Review assigned outside REVIEW Dataset'; END IF;
  IF EXISTS(SELECT 1 FROM "Sales" s JOIN "Product" p ON p.id=s."productId" JOIN "Dataset" d ON d.id=p."datasetId" WHERE d.type IS DISTINCT FROM 'SALES') THEN RAISE EXCEPTION 'Sales assigned outside SALES Dataset'; END IF;
  IF EXISTS(
    SELECT 1 FROM "Product" p JOIN "Dataset" d ON d.id=p."datasetId"
    WHERE d.type='LEGACY_UNCLASSIFIED'
      AND (EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=p.id)
        OR EXISTS(SELECT 1 FROM "Sales" s WHERE s."productId"=p.id))
  ) THEN RAISE EXCEPTION 'LEGACY_UNCLASSIFIED Product has Review/Sales rows'; END IF;
  IF EXISTS(SELECT 1 FROM "LegacyProductMigration" WHERE role='SALES' AND "sourceProductId"<>"targetProductId") THEN RAISE EXCEPTION 'Sales Product.id changed'; END IF;
  IF (SELECT count(*) FROM "LegacyProductMigration" WHERE role='REVIEW' AND "sourceProductId"<>"targetProductId")<>b.mixed_products
     OR EXISTS(
       SELECT 1 FROM "LegacyProductMigration" r
       WHERE r.role='REVIEW' AND r."sourceProductId"<>r."targetProductId"
         AND NOT EXISTS(SELECT 1 FROM "LegacyProductMigration" s WHERE s."sourceProductId"=r."sourceProductId" AND s."ownerUserId"=r."ownerUserId" AND s.role='SALES' AND s."targetProductId"=s."sourceProductId")
     ) THEN RAISE EXCEPTION 'Mixed source ledger pair mismatch'; END IF;
  IF EXISTS(
    SELECT 1 FROM "LegacyProductMigration" l
    LEFT JOIN "Dataset" d ON d.id=l."datasetId" AND d."ownerUserId"=l."ownerUserId"
    LEFT JOIN "Product" p ON p.id=l."targetProductId" AND p."datasetId"=l."datasetId" AND p."userId"=l."ownerUserId"
    WHERE d.id IS NULL OR p.id IS NULL OR d.type IS DISTINCT FROM l.role
      OR d."migrationKey" IS DISTINCT FROM 'mf02-legacy:'||l."sourceProductId"||':'||l.role::text
      OR d.id IS DISTINCT FROM "mf02_uuid_text"('mf02-dataset:'||l."sourceProductId"||':'||l.role::text)
      OR l."ownerUserId" IS DISTINCT FROM (SELECT src."userId" FROM "Product" src WHERE src.id=l."sourceProductId")
      OR l."targetProductId" IS DISTINCT FROM CASE
        WHEN l.role='REVIEW' AND EXISTS(SELECT 1 FROM "Dataset" rd WHERE rd."migrationKey"='mf02-legacy:'||l."sourceProductId"||':SALES')
          THEN "mf02_uuid_text"('mf02-review-product:'||l."sourceProductId")
        ELSE l."sourceProductId" END
  ) THEN RAISE EXCEPTION 'Legacy ledger dataset/target integrity mismatch'; END IF;
  IF EXISTS(
    SELECT 1 FROM "LegacyProductMigration" l
    JOIN "Product" src ON src.id=l."sourceProductId"
    JOIN "Product" dst ON dst.id=l."targetProductId"
    WHERE l.role='REVIEW' AND l."sourceProductId"<>l."targetProductId"
      AND (src.name IS DISTINCT FROM dst.name OR src.category IS DISTINCT FROM dst.category)
  ) THEN RAISE EXCEPTION 'Review-side Product display fields differ from legacy source'; END IF;
  IF EXISTS(
    SELECT 1 FROM "LegacyProductMigration" l
    JOIN "Product" src ON src.id=l."sourceProductId"
    WHERE l.role='REVIEW' AND l."sourceProductId"<>l."targetProductId"
      AND (EXISTS(SELECT 1 FROM "Review" r WHERE r."productId"=src.id)
        OR EXISTS(SELECT 1 FROM "KeywordSummary" k WHERE k."productId"=src.id))
  ) THEN RAISE EXCEPTION 'Review-side child rows remain on a mixed SALES Product'; END IF;
  IF EXISTS(SELECT 1 FROM "ProductMapping" WHERE status='VALIDATED') THEN RAISE EXCEPTION 'Unexpected auto-validated mapping'; END IF;
END $$;

COMMIT;
