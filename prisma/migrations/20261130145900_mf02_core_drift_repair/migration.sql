BEGIN;

-- Repair the function definition left by the earlier manual simulation.
-- This migration only replaces the helper; it never invokes the backfill.
CREATE OR REPLACE FUNCTION "mf02_backfill_legacy_products"() RETURNS void LANGUAGE plpgsql AS $$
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

REVOKE ALL ON FUNCTION "mf02_uuid_text"(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION "mf02_backfill_legacy_products"() FROM PUBLIC;

-- Product.datasetId is declared indexed by Prisma schema; the original core
-- SQL omitted that index. Accept an existing index only if its definition is
-- exactly the expected valid btree index.
DO $$
DECLARE
  idx_oid oid;
  actual_definition text;
BEGIN
  idx_oid := to_regclass('public."Product_datasetId_idx"');
  IF idx_oid IS NOT NULL THEN
    SELECT pg_get_indexdef(i.indexrelid)
      INTO actual_definition
    FROM pg_index i
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'datasetId'
    JOIN pg_am am ON am.oid = (SELECT relam FROM pg_class WHERE oid = i.indexrelid)
    WHERE i.indexrelid = idx_oid
      AND n.nspname = 'public'
      AND t.relname = 'Product'
      AND i.indisvalid
      AND i.indisready
      AND NOT i.indisunique
      AND i.indpred IS NULL
      AND i.indexprs IS NULL
      AND i.indnatts = 1
      AND i.indkey[0] = a.attnum
      AND am.amname = 'btree'
      AND pg_get_indexdef(i.indexrelid) = 'CREATE INDEX "Product_datasetId_idx" ON public."Product" USING btree ("datasetId")';
    IF actual_definition IS NULL THEN
      RAISE EXCEPTION 'public.Product_datasetId_idx exists with an unexpected definition';
    END IF;
  ELSE
    CREATE INDEX "Product_datasetId_idx" ON "Product"("datasetId");
  END IF;
END $$;

COMMIT;
