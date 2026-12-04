-- PostgreSQL invariants required by the application but not expressible in
-- Prisma schema. This migration belongs only to the isolated dev baseline.
BEGIN;

-- Product role and Dataset identity enforcement.
CREATE UNIQUE INDEX "Product_dataset_externalKey_nonnull_uq"
  ON "Product"("datasetId", "externalProductKey")
  WHERE "externalProductKey" IS NOT NULL;

CREATE FUNCTION "mf02_validate_product_child_dataset_type"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actual_type "DatasetType"; expected_type "DatasetType";
BEGIN
  expected_type := CASE WHEN TG_TABLE_NAME='Review' THEN 'REVIEW'::"DatasetType" ELSE 'SALES'::"DatasetType" END;
  SELECT d.type INTO actual_type
  FROM "Product" p
  JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
  WHERE p.id=NEW."productId";
  IF actual_type IS DISTINCT FROM expected_type THEN
    RAISE EXCEPTION '% rows require Product in % Dataset', TG_TABLE_NAME, expected_type;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Review_dataset_type_guard"
  BEFORE INSERT OR UPDATE OF "productId" ON "Review"
  FOR EACH ROW EXECUTE FUNCTION "mf02_validate_product_child_dataset_type"();
CREATE TRIGGER "Sales_dataset_type_guard"
  BEFORE INSERT OR UPDATE OF "productId" ON "Sales"
  FOR EACH ROW EXECUTE FUNCTION "mf02_validate_product_child_dataset_type"();

CREATE FUNCTION "mf02_validate_product_dataset_reassignment"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_type "DatasetType";
BEGIN
  IF NEW."datasetId" IS NOT DISTINCT FROM OLD."datasetId" THEN RETURN NEW; END IF;
  SELECT type INTO target_type FROM "Dataset"
  WHERE id=NEW."datasetId" AND "ownerUserId"=NEW."userId";
  IF EXISTS(SELECT 1 FROM "Review" WHERE "productId"=OLD.id) AND target_type IS DISTINCT FROM 'REVIEW' THEN
    RAISE EXCEPTION 'Product with Review rows must remain in a REVIEW Dataset';
  END IF;
  IF EXISTS(SELECT 1 FROM "Sales" WHERE "productId"=OLD.id) AND target_type IS DISTINCT FROM 'SALES' THEN
    RAISE EXCEPTION 'Product with Sales rows must remain in a SALES Dataset';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Product_dataset_role_guard"
  BEFORE UPDATE OF "datasetId" ON "Product"
  FOR EACH ROW EXECUTE FUNCTION "mf02_validate_product_dataset_reassignment"();

CREATE FUNCTION "mf02_dataset_type_immutable_with_products"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type IS DISTINCT FROM OLD.type AND EXISTS(SELECT 1 FROM "Product" WHERE "datasetId"=OLD.id) THEN
    RAISE EXCEPTION 'Dataset type cannot change after Products have been assigned';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Dataset_type_guard"
  BEFORE UPDATE OF "type" ON "Dataset"
  FOR EACH ROW EXECUTE FUNCTION "mf02_dataset_type_immutable_with_products"();

-- ProductMapping scope, transition history, and Insight invalidation.
CREATE UNIQUE INDEX "ProductMapping_active_review_scope_uq"
  ON "ProductMapping"("reviewDatasetId", "salesDatasetId", "reviewProductId")
  WHERE "status" IN ('PENDING', 'VALIDATED');
CREATE UNIQUE INDEX "ProductMapping_active_sales_scope_uq"
  ON "ProductMapping"("reviewDatasetId", "salesDatasetId", "salesProductId")
  WHERE "status" IN ('PENDING', 'VALIDATED');

ALTER TABLE "Dataset"
  ADD CONSTRAINT "Dataset_rowsAccepted_nonnegative_ck" CHECK ("rowsAccepted" >= 0),
  ADD CONSTRAINT "Dataset_rowsRejected_nonnegative_ck" CHECK ("rowsRejected" >= 0);
ALTER TABLE "ProductMapping"
  ADD CONSTRAINT "ProductMapping_version_positive_ck" CHECK (version > 0);
ALTER TABLE "ProductMapping"
  ADD CONSTRAINT "ProductMapping_validated_metadata_ck"
  CHECK ("status" <> 'VALIDATED' OR ("lastValidatedByUserId" IS NOT NULL AND "lastValidatedAt" IS NOT NULL));
ALTER TABLE "ProductMappingStatusEvent"
  ADD CONSTRAINT "MappingEvent_reason_ck" CHECK (length(trim("reason")) > 0),
  ADD CONSTRAINT "MappingEvent_actor_tenant_ck"
  CHECK (("actorType"='USER' AND "actorUserId"="ownerUserId") OR ("actorType"='SYSTEM' AND "actorUserId" IS NULL));

CREATE FUNCTION "mf02_validate_mapping_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE review_type "DatasetType"; sales_type "DatasetType"; review_dataset TEXT; sales_dataset TEXT; review_owner TEXT; sales_owner TEXT;
BEGIN
  SELECT type INTO review_type FROM "Dataset" WHERE id=NEW."reviewDatasetId" AND "ownerUserId"=NEW."ownerUserId";
  SELECT type INTO sales_type FROM "Dataset" WHERE id=NEW."salesDatasetId" AND "ownerUserId"=NEW."ownerUserId";
  SELECT "datasetId", "userId" INTO review_dataset, review_owner FROM "Product" WHERE id=NEW."reviewProductId";
  SELECT "datasetId", "userId" INTO sales_dataset, sales_owner FROM "Product" WHERE id=NEW."salesProductId";
  IF review_type IS DISTINCT FROM 'REVIEW' OR sales_type IS DISTINCT FROM 'SALES'
     OR review_dataset IS DISTINCT FROM NEW."reviewDatasetId" OR sales_dataset IS DISTINCT FROM NEW."salesDatasetId"
     OR review_owner IS DISTINCT FROM NEW."ownerUserId" OR sales_owner IS DISTINCT FROM NEW."ownerUserId" THEN
    RAISE EXCEPTION 'ProductMapping scope/type/tenant mismatch';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductMapping_scope_guard"
  BEFORE INSERT OR UPDATE ON "ProductMapping"
  FOR EACH ROW EXECUTE FUNCTION "mf02_validate_mapping_scope"();

CREATE FUNCTION "mf02_mapping_status_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor TEXT; reason_value TEXT;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.version <> 1 OR NEW."createdByUserId" <> NEW."ownerUserId"
       OR NEW."lastValidatedByUserId" IS NOT NULL OR NEW."lastValidatedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'New mapping must be owner-created PENDING version 1 with null validation metadata';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW."ownerUserId", NEW."reviewDatasetId", NEW."salesDatasetId", NEW."reviewProductId", NEW."salesProductId")
       IS DISTINCT FROM
     (OLD."ownerUserId", OLD."reviewDatasetId", OLD."salesDatasetId", OLD."reviewProductId", OLD."salesProductId") THEN
    RAISE EXCEPTION 'Mapping scope immutable; replace it with a new mapping';
  END IF;
  IF NEW."createdByUserId" IS DISTINCT FROM OLD."createdByUserId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'Mapping creator and creation time are immutable';
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'Mapping version is managed by status transition trigger';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    actor := current_setting('app.user_id', true);
    reason_value := current_setting('app.mapping_reason', true);
    IF actor IS DISTINCT FROM NEW."ownerUserId" OR COALESCE(length(trim(reason_value)), 0)=0 THEN
      RAISE EXCEPTION 'Owner and app.mapping_reason required';
    END IF;
    IF NOT ((OLD.status='PENDING' AND NEW.status IN ('VALIDATED','REJECTED','REVOKED'))
            OR (OLD.status='VALIDATED' AND NEW.status='REVOKED')) THEN
      RAISE EXCEPTION 'Invalid mapping status transition';
    END IF;
    IF NEW."lastValidatedByUserId" IS DISTINCT FROM OLD."lastValidatedByUserId"
       OR NEW."lastValidatedAt" IS DISTINCT FROM OLD."lastValidatedAt" THEN
      RAISE EXCEPTION 'Validation metadata cannot be supplied by caller';
    END IF;
    NEW.version := OLD.version + 1;
    IF NEW.status='VALIDATED' THEN
      NEW."lastValidatedByUserId" := actor;
      NEW."lastValidatedAt" := CURRENT_TIMESTAMP;
    END IF;
  ELSE
    IF NEW."lastValidatedByUserId" IS DISTINCT FROM OLD."lastValidatedByUserId"
       OR NEW."lastValidatedAt" IS DISTINCT FROM OLD."lastValidatedAt" THEN
      RAISE EXCEPTION 'Validation metadata changes only through VALIDATED transition';
    END IF;
    NEW.version := OLD.version;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductMapping_status_guard"
  BEFORE INSERT OR UPDATE ON "ProductMapping"
  FOR EACH ROW EXECUTE FUNCTION "mf02_mapping_status_guard"();

CREATE FUNCTION "mf02_mapping_event_stale"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor TEXT; reason_value TEXT;
BEGIN
  IF TG_OP='INSERT' THEN
    INSERT INTO "ProductMappingStatusEvent"(
      "id", "productMappingId", "ownerUserId", "actorUserId", "actorType", "fromStatus", "toStatus", "reason", "mappingVersion"
    ) VALUES (gen_random_uuid()::text, NEW.id, NEW."ownerUserId", NEW."createdByUserId", 'USER', NULL, 'PENDING', 'Mapping dibuat', NEW.version);
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    actor := current_setting('app.user_id', true);
    reason_value := current_setting('app.mapping_reason', true);
    INSERT INTO "ProductMappingStatusEvent"(
      "id", "productMappingId", "ownerUserId", "actorUserId", "actorType", "fromStatus", "toStatus", "reason", "mappingVersion"
    ) VALUES (gen_random_uuid()::text, NEW.id, NEW."ownerUserId", actor, 'USER', OLD.status, NEW.status, reason_value, NEW.version);
    IF OLD.status='VALIDATED' AND NEW.status<>'VALIDATED' THEN
      UPDATE "Insight" SET "isActive"=FALSE, "isStale"=TRUE,
        "staleAt"=CURRENT_TIMESTAMP, "staleReason"='Referenced ProductMapping revoked'
      WHERE "productMappingId"=NEW.id AND "scope"='MAPPED_COMBINED' AND NOT "isStale";
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductMapping_history_stale"
  AFTER INSERT OR UPDATE ON "ProductMapping"
  FOR EACH ROW EXECUTE FUNCTION "mf02_mapping_event_stale"();

-- Insight provenance, active-context uniqueness, and generation identity.
ALTER TABLE "Insight"
  ADD CONSTRAINT "Insight_mapping_snapshot_ck" CHECK (
    ("scope"='MAPPED_COMBINED' AND "productMappingId" IS NOT NULL AND "mappingVersion" IS NOT NULL
      AND "mappingValidatedAt" IS NOT NULL AND "mappingReviewProductId" IS NOT NULL
      AND "mappingSalesProductId" IS NOT NULL AND "mappingSalesProductId"="productId")
    OR
    ("scope"<>'MAPPED_COMBINED' AND "productMappingId" IS NULL AND "mappingVersion" IS NULL
      AND "mappingValidatedAt" IS NULL AND "mappingReviewProductId" IS NULL AND "mappingSalesProductId" IS NULL)
  ),
  ADD CONSTRAINT "Insight_not_active_stale_ck" CHECK (NOT ("isActive" AND "isStale")),
  ADD CONSTRAINT "Insight_canonical_active_frequency_ck" CHECK (
    "scope" NOT IN ('SALES_ONLY','MAPPED_COMBINED') OR NOT "isActive" OR "isStale"
    OR ("freq" IS NOT NULL AND "freq" IN ('D','W'))
  ),
  ADD CONSTRAINT "Insight_legacy_inactive_ck" CHECK (
    "scope" NOT IN ('REVIEW_ONLY','LEGACY_UNVERIFIED') OR NOT "isActive"
  );

CREATE UNIQUE INDEX "Insight_sales_only_active_context_uq"
  ON "Insight"("productId", "freq")
  WHERE "isActive" AND NOT "isStale" AND "scope"='SALES_ONLY';
CREATE UNIQUE INDEX "Insight_mapped_combined_active_context_uq"
  ON "Insight"("productId", "freq", "productMappingId")
  WHERE "isActive" AND NOT "isStale" AND "scope"='MAPPED_COMBINED';

CREATE FUNCTION "mf02_insight_mapping_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mapping_row "ProductMapping"%ROWTYPE;
BEGIN
  IF TG_OP='INSERT' AND NEW."scope"='MAPPED_COMBINED' AND (NOT NEW."isActive" OR NEW."isStale") THEN
    RAISE EXCEPTION 'New combined Insight must be active and non-stale';
  END IF;
  IF TG_OP='UPDATE' AND (OLD."scope"='MAPPED_COMBINED' OR NEW."scope"='MAPPED_COMBINED')
     AND (NEW."productId", NEW."scope", NEW."productMappingId", NEW."mappingVersion", NEW."mappingValidatedAt", NEW."mappingReviewProductId", NEW."mappingSalesProductId")
       IS DISTINCT FROM
         (OLD."productId", OLD."scope", OLD."productMappingId", OLD."mappingVersion", OLD."mappingValidatedAt", OLD."mappingReviewProductId", OLD."mappingSalesProductId") THEN
    RAISE EXCEPTION 'Combined Insight provenance is immutable; retain history and mark it stale/inactive instead';
  END IF;
  IF NEW."scope"='MAPPED_COMBINED' AND NOT NEW."isStale" THEN
    SELECT * INTO mapping_row FROM "ProductMapping" WHERE id=NEW."productMappingId" FOR SHARE;
    IF NOT FOUND
       OR mapping_row.status IS DISTINCT FROM 'VALIDATED'::"ProductMappingStatus"
       OR NEW."productMappingId" IS DISTINCT FROM mapping_row.id
       OR NEW."productId" IS DISTINCT FROM mapping_row."salesProductId"
       OR NEW."mappingSalesProductId" IS DISTINCT FROM mapping_row."salesProductId"
       OR NEW."mappingReviewProductId" IS DISTINCT FROM mapping_row."reviewProductId"
       OR NEW."mappingVersion" IS DISTINCT FROM mapping_row.version
       OR NEW."mappingValidatedAt" IS DISTINCT FROM mapping_row."lastValidatedAt" THEN
      RAISE EXCEPTION 'Insight snapshot differs from validated mapping';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Insight_mapping_guard"
  BEFORE INSERT OR UPDATE ON "Insight"
  FOR EACH ROW EXECUTE FUNCTION "mf02_insight_mapping_guard"();

-- Upload ledger checks keep claim, lease, checkpoint, and row counts coherent.
ALTER TABLE "DatasetUploadRun"
  ADD CONSTRAINT "DatasetUploadRun_expected_batches_ck" CHECK ("expectedBatchCount" > 0),
  ADD CONSTRAINT "DatasetUploadRun_expected_records_ck" CHECK ("expectedRecordCount" > 0),
  ADD CONSTRAINT "DatasetUploadRun_pre_rejected_ck" CHECK ("preRejectedCount" >= 0),
  ADD CONSTRAINT "DatasetUploadRun_user_dataset_type_ck" CHECK ("datasetType" IN ('REVIEW','SALES')),
  ADD CONSTRAINT "DatasetUploadRun_completion_ck" CHECK (("status"='COMPLETED') = ("completedAt" IS NOT NULL));

ALTER TABLE "DatasetUploadBatch"
  ADD CONSTRAINT "DatasetUploadBatch_nonnegative_ck" CHECK (
    "batchNumber">=0 AND "sourceRecordStart">=1 AND "sourceRecordEndExclusive">"sourceRecordStart"
    AND "recordCount">0 AND "attemptCount">=0 AND "acceptedCount">=0 AND "rejectedCount">=0
    AND "reviewCreatedCount">=0 AND "reviewMatchedCount">=0
  ),
  ADD CONSTRAINT "DatasetUploadBatch_lease_ck" CHECK (
    ("status"='PROCESSING' AND "workerToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
    OR ("status"<>'PROCESSING' AND "workerToken" IS NULL AND "leaseExpiresAt" IS NULL)
  ),
  ADD CONSTRAINT "DatasetUploadBatch_completion_ck" CHECK (
    ("status"='COMPLETED' AND "completedAt" IS NOT NULL AND "acceptedCount"+"rejectedCount"="recordCount")
    OR ("status"<>'COMPLETED' AND "completedAt" IS NULL)
  ),
  ADD CONSTRAINT "DatasetUploadBatch_review_counts_ck" CHECK ("reviewCreatedCount"+"reviewMatchedCount"<="acceptedCount");

COMMIT;
