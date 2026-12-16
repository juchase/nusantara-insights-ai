-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('user', 'demo');

-- CreateEnum
CREATE TYPE "DatasetType" AS ENUM ('REVIEW', 'SALES', 'LEGACY_UNCLASSIFIED');

-- CreateEnum
CREATE TYPE "DatasetStatus" AS ENUM ('STAGING', 'READY', 'PROCESSING', 'PROCESSED', 'PARTIAL', 'FAILED', 'LEGACY');

-- CreateEnum
CREATE TYPE "DatasetUploadRunStatus" AS ENUM ('PROCESSING', 'COMPLETED');

-- CreateEnum
CREATE TYPE "DatasetUploadBatchStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "ProductMappingStatus" AS ENUM ('PENDING', 'VALIDATED', 'REJECTED', 'REVOKED');

-- CreateEnum
CREATE TYPE "InsightScope" AS ENUM ('REVIEW_ONLY', 'SALES_ONLY', 'MAPPED_COMBINED', 'LEGACY_UNVERIFIED');

-- CreateEnum
CREATE TYPE "MappingActorType" AS ENUM ('USER', 'SYSTEM');

-- CreateEnum
CREATE TYPE "ForecastFrequency" AS ENUM ('D', 'W');

-- CreateEnum
CREATE TYPE "DatasetProcessingStageType" AS ENUM ('SENTIMENT', 'KEYWORD_SUMMARY', 'FORECAST', 'INSIGHT');

-- CreateEnum
CREATE TYPE "DatasetProcessingStageStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "password" TEXT,
    "role" "UserRole" NOT NULL DEFAULT 'user',
    "avatar" TEXT,
    "isDemo" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "emailVerified" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Account" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerAccountId" TEXT NOT NULL,
    "refresh_token" TEXT,
    "access_token" TEXT,
    "expires_at" INTEGER,
    "token_type" TEXT,
    "scope" TEXT,
    "id_token" TEXT,
    "session_state" TEXT,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "sessionToken" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expires" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VerificationToken" (
    "identifier" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "expires" TIMESTAMP(3) NOT NULL
);

-- CreateTable
CREATE TABLE "Product" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "datasetId" TEXT NOT NULL,
    "externalProductKey" TEXT,
    "name" TEXT NOT NULL,
    "category" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Dataset" (
    "id" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "type" "DatasetType" NOT NULL,
    "source" TEXT NOT NULL,
    "sourceSystem" TEXT,
    "displayName" TEXT,
    "checksum" TEXT,
    "status" "DatasetStatus" NOT NULL DEFAULT 'STAGING',
    "schemaVersion" TEXT,
    "rowsAccepted" INTEGER NOT NULL DEFAULT 0,
    "rowsRejected" INTEGER NOT NULL DEFAULT 0,
    "sourceMetadata" JSONB,
    "migrationKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Dataset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatasetUploadRun" (
    "id" TEXT NOT NULL,
    "uploadAttemptId" TEXT NOT NULL,
    "datasetId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "datasetType" "DatasetType" NOT NULL,
    "expectedBatchCount" INTEGER NOT NULL,
    "expectedRecordCount" INTEGER NOT NULL,
    "preRejectedCount" INTEGER NOT NULL,
    "status" "DatasetUploadRunStatus" NOT NULL DEFAULT 'PROCESSING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "DatasetUploadRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatasetUploadBatch" (
    "id" TEXT NOT NULL,
    "uploadRunId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "batchNumber" INTEGER NOT NULL,
    "sourceRecordStart" INTEGER NOT NULL,
    "sourceRecordEndExclusive" INTEGER NOT NULL,
    "recordCount" INTEGER NOT NULL,
    "status" "DatasetUploadBatchStatus" NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "workerToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "acceptedCount" INTEGER NOT NULL DEFAULT 0,
    "rejectedCount" INTEGER NOT NULL DEFAULT 0,
    "reviewCreatedCount" INTEGER NOT NULL DEFAULT 0,
    "reviewMatchedCount" INTEGER NOT NULL DEFAULT 0,
    "errorCategory" VARCHAR(100),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DatasetUploadBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatasetProcessingStage" (
    "id" TEXT NOT NULL,
    "taskKey" TEXT NOT NULL,
    "stageType" "DatasetProcessingStageType" NOT NULL,
    "status" "DatasetProcessingStageStatus" NOT NULL DEFAULT 'PENDING',
    "ownerUserId" TEXT NOT NULL,
    "triggerDatasetId" TEXT NOT NULL,
    "uploadRunId" TEXT NOT NULL,
    "subjectDatasetId" TEXT NOT NULL,
    "subjectProductId" TEXT NOT NULL,
    "subjectReviewId" TEXT,
    "productMappingId" TEXT,
    "frequency" "ForecastFrequency",
    "scope" "InsightScope",
    "mappingVersion" INTEGER,
    "inputFingerprint" TEXT NOT NULL,
    "processorVersion" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "workerToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "errorCategory" VARCHAR(100),
    "outputRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DatasetProcessingStage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductMapping" (
    "id" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "reviewDatasetId" TEXT NOT NULL,
    "salesDatasetId" TEXT NOT NULL,
    "reviewProductId" TEXT NOT NULL,
    "salesProductId" TEXT NOT NULL,
    "status" "ProductMappingStatus" NOT NULL DEFAULT 'PENDING',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT NOT NULL,
    "lastValidatedByUserId" TEXT,
    "lastValidatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductMappingStatusEvent" (
    "id" TEXT NOT NULL,
    "productMappingId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorType" "MappingActorType" NOT NULL,
    "fromStatus" "ProductMappingStatus",
    "toStatus" "ProductMappingStatus" NOT NULL,
    "reason" TEXT NOT NULL,
    "mappingVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductMappingStatusEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LegacyProductMigration" (
    "id" TEXT NOT NULL,
    "sourceProductId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "role" "DatasetType" NOT NULL,
    "datasetId" TEXT NOT NULL,
    "targetProductId" TEXT NOT NULL,
    "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LegacyProductMigration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Review" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "reviewText" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "sentiment" TEXT,
    "reviewDate" TIMESTAMP(3) NOT NULL,
    "aspect" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Review_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Sales" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "promotionFlag" BOOLEAN DEFAULT false,

    CONSTRAINT "Sales_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Prediction" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "predictedSales" INTEGER NOT NULL,
    "predictionDate" TIMESTAMP(3) NOT NULL,
    "modelVersion" TEXT,
    "upperBound" INTEGER,
    "lowerBound" INTEGER,
    "freq" "ForecastFrequency" NOT NULL DEFAULT 'D',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Prediction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ForecastModelSelection" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "frequency" TEXT NOT NULL,
    "selectedModel" TEXT NOT NULL,
    "selectionReason" TEXT NOT NULL,
    "strategy" TEXT NOT NULL DEFAULT 'adaptive_selection',
    "validationMae" DOUBLE PRECISION,
    "validationRmse" DOUBLE PRECISION,
    "validationWape" DOUBLE PRECISION,
    "nPredictions" INTEGER NOT NULL DEFAULT 0,
    "evaluationStatus" TEXT NOT NULL DEFAULT 'success',
    "evaluationVersion" TEXT NOT NULL DEFAULT 'v1',
    "dataPoints" INTEGER NOT NULL,
    "dataVersion" TEXT,
    "evaluatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ForecastModelSelection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Insight" (
    "id" TEXT NOT NULL,
    "generationKey" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "scope" "InsightScope" NOT NULL DEFAULT 'SALES_ONLY',
    "productMappingId" TEXT,
    "mappingVersion" INTEGER,
    "mappingValidatedAt" TIMESTAMP(3),
    "mappingReviewProductId" TEXT,
    "mappingSalesProductId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isStale" BOOLEAN NOT NULL DEFAULT false,
    "staleAt" TIMESTAMP(3),
    "staleReason" TEXT,
    "summary" TEXT NOT NULL,
    "executiveSummary" TEXT,
    "insights" JSONB NOT NULL,
    "recommendations" JSONB NOT NULL,
    "sentimentScore" DOUBLE PRECISION NOT NULL,
    "dominantIssue" TEXT NOT NULL,
    "demandTrend" TEXT NOT NULL,
    "demandGrowthPct" DOUBLE PRECISION NOT NULL,
    "riskLevel" TEXT NOT NULL,
    "healthScore" INTEGER NOT NULL,
    "confidence" DOUBLE PRECISION,
    "confidenceLabel" TEXT,
    "confidenceMessage" TEXT,
    "confidenceColor" TEXT,
    "freq" TEXT DEFAULT 'D',
    "modelVersion" TEXT,
    "llmUsed" BOOLEAN NOT NULL DEFAULT false,
    "llmModel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Insight_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiLog" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "llmResponse" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KeywordSummary" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "word" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'lainnya',

    CONSTRAINT "KeywordSummary_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Account_provider_providerAccountId_key" ON "Account"("provider", "providerAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "Session_sessionToken_key" ON "Session"("sessionToken");

-- CreateIndex
CREATE UNIQUE INDEX "VerificationToken_token_key" ON "VerificationToken"("token");

-- CreateIndex
CREATE UNIQUE INDEX "VerificationToken_identifier_token_key" ON "VerificationToken"("identifier", "token");

-- CreateIndex
CREATE INDEX "Product_datasetId_idx" ON "Product"("datasetId");

-- CreateIndex
CREATE UNIQUE INDEX "Product_id_user_key" ON "Product"("id", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Product_id_dataset_user_key" ON "Product"("id", "datasetId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Dataset_migrationKey_key" ON "Dataset"("migrationKey");

-- CreateIndex
CREATE INDEX "Dataset_owner_type_status_idx" ON "Dataset"("ownerUserId", "type", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Dataset_id_owner_key" ON "Dataset"("id", "ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetUploadRun_uploadAttemptId_key" ON "DatasetUploadRun"("uploadAttemptId");

-- CreateIndex
CREATE INDEX "DatasetUploadRun_ownerUserId_status_idx" ON "DatasetUploadRun"("ownerUserId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetUploadRun_id_ownerUserId_key" ON "DatasetUploadRun"("id", "ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetUploadRun_id_dataset_owner_key" ON "DatasetUploadRun"("id", "datasetId", "ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetUploadRun_datasetId_ownerUserId_key" ON "DatasetUploadRun"("datasetId", "ownerUserId");

-- CreateIndex
CREATE INDEX "DatasetUploadBatch_status_leaseExpiresAt_idx" ON "DatasetUploadBatch"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "DatasetUploadBatch_ownerUserId_uploadRunId_status_idx" ON "DatasetUploadBatch"("ownerUserId", "uploadRunId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetUploadBatch_uploadRunId_batchNumber_key" ON "DatasetUploadBatch"("uploadRunId", "batchNumber");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetProcessingStage_taskKey_key" ON "DatasetProcessingStage"("taskKey");

-- CreateIndex
CREATE INDEX "DatasetProcessingStage_owner_status_created_idx" ON "DatasetProcessingStage"("ownerUserId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "DatasetProcessingStage_status_lease_idx" ON "DatasetProcessingStage"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "DatasetProcessingStage_run_type_status_idx" ON "DatasetProcessingStage"("uploadRunId", "stageType", "status");

-- CreateIndex
CREATE INDEX "DatasetProcessingStage_product_type_frequency_idx" ON "DatasetProcessingStage"("subjectProductId", "stageType", "frequency");

-- CreateIndex
CREATE INDEX "DatasetProcessingStage_mapping_type_frequency_idx" ON "DatasetProcessingStage"("productMappingId", "stageType", "frequency");

-- CreateIndex
CREATE INDEX "ProductMapping_owner_status_idx" ON "ProductMapping"("ownerUserId", "status");

-- CreateIndex
CREATE INDEX "ProductMapping_dataset_pair_status_idx" ON "ProductMapping"("reviewDatasetId", "salesDatasetId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ProductMapping_id_owner_key" ON "ProductMapping"("id", "ownerUserId");

-- CreateIndex
CREATE INDEX "MappingEvent_owner_mapping_created_idx" ON "ProductMappingStatusEvent"("ownerUserId", "productMappingId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "MappingEvent_version_key" ON "ProductMappingStatusEvent"("productMappingId", "mappingVersion");

-- CreateIndex
CREATE INDEX "LegacyProductMigration_dataset_owner_idx" ON "LegacyProductMigration"("datasetId", "ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "LegacyProductMigration_source_role_key" ON "LegacyProductMigration"("sourceProductId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "Review_productId_reviewText_reviewDate_key" ON "Review"("productId", "reviewText", "reviewDate");

-- CreateIndex
CREATE UNIQUE INDEX "Sales_productId_date_key" ON "Sales"("productId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "Prediction_product_freq_date_key" ON "Prediction"("productId", "freq", "predictionDate");

-- CreateIndex
CREATE INDEX "ForecastModelSelection_productId_frequency_evaluatedAt_idx" ON "ForecastModelSelection"("productId", "frequency", "evaluatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ForecastModelSelection_productId_frequency_key" ON "ForecastModelSelection"("productId", "frequency");

-- CreateIndex
CREATE UNIQUE INDEX "Insight_generationKey_key" ON "Insight"("generationKey");

-- CreateIndex
CREATE INDEX "Insight_productId_idx" ON "Insight"("productId");

-- CreateIndex
CREATE INDEX "Insight_product_active_created_idx" ON "Insight"("productId", "isActive", "createdAt");

-- CreateIndex
CREATE INDEX "Insight_mapping_version_idx" ON "Insight"("productMappingId", "mappingVersion");

-- CreateIndex
CREATE UNIQUE INDEX "KeywordSummary_productId_word_key" ON "KeywordSummary"("productId", "word");

-- AddForeignKey
ALTER TABLE "Account" ADD CONSTRAINT "Account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_dataset_owner_fkey" FOREIGN KEY ("datasetId", "userId") REFERENCES "Dataset"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dataset" ADD CONSTRAINT "Dataset_owner_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetUploadRun" ADD CONSTRAINT "DatasetUploadRun_datasetId_ownerUserId_fkey" FOREIGN KEY ("datasetId", "ownerUserId") REFERENCES "Dataset"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetUploadBatch" ADD CONSTRAINT "DatasetUploadBatch_uploadRunId_ownerUserId_fkey" FOREIGN KEY ("uploadRunId", "ownerUserId") REFERENCES "DatasetUploadRun"("id", "ownerUserId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetProcessingStage" ADD CONSTRAINT "DatasetProcessingStage_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetProcessingStage" ADD CONSTRAINT "DatasetProcessingStage_uploadRunId_triggerDatasetId_ownerU_fkey" FOREIGN KEY ("uploadRunId", "triggerDatasetId", "ownerUserId") REFERENCES "DatasetUploadRun"("id", "datasetId", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetProcessingStage" ADD CONSTRAINT "DatasetProcessingStage_subjectProductId_subjectDatasetId_o_fkey" FOREIGN KEY ("subjectProductId", "subjectDatasetId", "ownerUserId") REFERENCES "Product"("id", "datasetId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetProcessingStage" ADD CONSTRAINT "DatasetProcessingStage_subjectReviewId_fkey" FOREIGN KEY ("subjectReviewId") REFERENCES "Review"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetProcessingStage" ADD CONSTRAINT "DatasetProcessingStage_productMappingId_ownerUserId_fkey" FOREIGN KEY ("productMappingId", "ownerUserId") REFERENCES "ProductMapping"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_owner_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_creator_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_validator_fkey" FOREIGN KEY ("lastValidatedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_review_dataset_fkey" FOREIGN KEY ("reviewDatasetId", "ownerUserId") REFERENCES "Dataset"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_sales_dataset_fkey" FOREIGN KEY ("salesDatasetId", "ownerUserId") REFERENCES "Dataset"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_review_product_fkey" FOREIGN KEY ("reviewProductId", "reviewDatasetId", "ownerUserId") REFERENCES "Product"("id", "datasetId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_sales_product_fkey" FOREIGN KEY ("salesProductId", "salesDatasetId", "ownerUserId") REFERENCES "Product"("id", "datasetId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMappingStatusEvent" ADD CONSTRAINT "MappingEvent_mapping_fkey" FOREIGN KEY ("productMappingId", "ownerUserId") REFERENCES "ProductMapping"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductMappingStatusEvent" ADD CONSTRAINT "MappingEvent_actor_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegacyProductMigration" ADD CONSTRAINT "LegacyProductMigration_owner_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegacyProductMigration" ADD CONSTRAINT "LegacyProductMigration_dataset_fkey" FOREIGN KEY ("datasetId", "ownerUserId") REFERENCES "Dataset"("id", "ownerUserId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegacyProductMigration" ADD CONSTRAINT "LegacyProductMigration_source_fkey" FOREIGN KEY ("sourceProductId", "ownerUserId") REFERENCES "Product"("id", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegacyProductMigration" ADD CONSTRAINT "LegacyProductMigration_target_fkey" FOREIGN KEY ("targetProductId", "datasetId", "ownerUserId") REFERENCES "Product"("id", "datasetId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Review" ADD CONSTRAINT "Review_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sales" ADD CONSTRAINT "Sales_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prediction" ADD CONSTRAINT "Prediction_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ForecastModelSelection" ADD CONSTRAINT "ForecastModelSelection_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_mapping_fkey" FOREIGN KEY ("productMappingId") REFERENCES "ProductMapping"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_review_snapshot_fkey" FOREIGN KEY ("mappingReviewProductId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Insight" ADD CONSTRAINT "Insight_sales_snapshot_fkey" FOREIGN KEY ("mappingSalesProductId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KeywordSummary" ADD CONSTRAINT "KeywordSummary_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
