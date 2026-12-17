import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";

import { enqueueSalesDownstreamStages } from "../../lib/sales-downstream-stage.mjs";
import { isEligibleProductMappingPair } from "../../lib/product-mapping-policy.mjs";
import {
  claimDatasetProcessingStage,
  completeDatasetProcessingStage,
} from "../../lib/dataset-processing-stage-worker.mjs";
import {
  createPrismaPreflightAdapter,
  verifyWorkerDatabasePreflight,
} from "../../lib/mf02-worker-database-preflight.mjs";
import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";

const optedIn = process.env.MF02_PRODUCT_MAPPING_SALES_PG === "1";

function authorizedDatabaseUrl() {
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("DATABASE_URL is required when MF02_PRODUCT_MAPPING_SALES_PG=1");

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL URL");
  }

  const actual = {
    protocol: url.protocol,
    host: url.hostname,
    port: Number(url.port),
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
    role: decodeURIComponent(url.username),
    schema: url.searchParams.get("schema") ?? "public",
  };
  const expected = MF02_INTEGRATION_TARGET;

  if (
    !["postgresql:", "postgres:"].includes(actual.protocol) ||
    actual.host !== expected.host ||
    actual.port !== expected.port ||
    actual.database !== expected.database ||
    actual.role !== expected.role ||
    actual.schema !== expected.schema
  ) {
    throw new Error("DATABASE_URL does not match the approved disposable MF-02 target");
  }
  return value;
}

// Worker functions normally open their own interactive transaction. This proxy
// binds those transactions to the surrounding test transaction so the complete
// scenario can be rolled back atomically without granting fixture DELETE rights.
function bindWorkerToTransaction(tx) {
  let bound;
  bound = new Proxy(tx, {
    get(target, property) {
      if (property === "$transaction") {
        return async (callback) => callback(bound);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return bound;
}

test("PostgreSQL Product Mapping → SALES downstream → Forecast/Insight worker", { skip: !optedIn }, async () => {
  const databaseUrl = authorizedDatabaseUrl();
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
    log: [{ emit: "event", level: "query" }],
  });
  // Temporary diagnostic: print SQL text only (never bind values or credentials).
  prisma.$on("query", (event) => {
    if (/"ProductMapping"/i.test(event.query)) {
      console.error("MF02_PRODUCT_MAPPING_SQL:", event.query);
    }
  });
  const rollbackSignal = new Error("MF02_PRODUCT_MAPPING_SALES_E2E_ROLLBACK");
  let rolledBack = false;
  let fixtureEmail = null;

  try {
    const preflight = await verifyWorkerDatabasePreflight(
      createPrismaPreflightAdapter(prisma),
      MF02_INTEGRATION_TARGET,
    );
    assert.equal(preflight.status, "PASS");
    assert.equal(preflight.identity.database_name, MF02_INTEGRATION_TARGET.database);
    assert.equal(preflight.identity.role_name, MF02_INTEGRATION_TARGET.role);
    assert.equal(preflight.identity.server_port, MF02_INTEGRATION_TARGET.port);
    assert.equal(preflight.identity.server_version_num, MF02_INTEGRATION_TARGET.serverVersionNum);

    try {
      await prisma.$transaction(async (tx) => {
        const userId = randomUUID();
        const reviewDatasetId = randomUUID();
        const salesDatasetId = randomUUID();
        const reviewProductId = randomUUID();
        const salesProductId = randomUUID();
        const uploadRunId = randomUUID();
        const mappingId = randomUUID();
        const suffix = randomUUID();
        fixtureEmail = `mf02-map-e2e-${suffix}@example.invalid`;

        await tx.user.create({
          data: { id: userId, email: fixtureEmail, name: "MF02 Product Mapping E2E" },
        });
        await tx.dataset.createMany({
          data: [
            {
              id: reviewDatasetId,
              ownerUserId: userId,
              type: "REVIEW",
              source: `mf02-map-e2e-review:${suffix}`,
              displayName: "MF02 E2E REVIEW",
              status: "PROCESSED",
              rowsAccepted: 1,
            },
            {
              id: salesDatasetId,
              ownerUserId: userId,
              type: "SALES",
              source: `mf02-map-e2e-sales:${suffix}`,
              displayName: "MF02 E2E SALES",
              checksum: `mf02-e2e-checksum:${suffix}`,
              status: "PROCESSED",
              rowsAccepted: 1,
            },
          ],
        });
        await tx.product.createMany({
          data: [
            {
              id: reviewProductId,
              userId,
              datasetId: reviewDatasetId,
              externalProductKey: `mf02-e2e-product:${suffix}`,
              name: "Produk E2E REVIEW",
            },
            {
              id: salesProductId,
              userId,
              datasetId: salesDatasetId,
              externalProductKey: `mf02-e2e-product:${suffix}`,
              name: "Produk E2E SALES",
            },
          ],
        });
        const [reviewProduct, salesProduct] = await Promise.all([
          tx.product.findFirst({
            where: { id: reviewProductId, userId, datasetId: reviewDatasetId },
            select: { id: true, name: true, externalProductKey: true, userId: true, datasetId: true,
              dataset: { select: { id: true, ownerUserId: true, type: true, status: true, rowsAccepted: true } } },
          }),
          tx.product.findFirst({
            where: { id: salesProductId, userId, datasetId: salesDatasetId },
            select: { id: true, name: true, externalProductKey: true, userId: true, datasetId: true,
              dataset: { select: { id: true, ownerUserId: true, type: true, status: true, rowsAccepted: true } } },
          }),
        ]);
        assert.equal(isEligibleProductMappingPair(reviewProduct, salesProduct, userId), true);

        await tx.datasetUploadRun.create({
          data: {
            id: uploadRunId,
            uploadAttemptId: `mf02-map-e2e-upload:${suffix}`,
            datasetId: salesDatasetId,
            ownerUserId: userId,
            checksum: `mf02-e2e-checksum:${suffix}`,
            datasetType: "SALES",
            expectedBatchCount: 1,
            expectedRecordCount: 1,
            preRejectedCount: 0,
            status: "COMPLETED",
            completedAt: new Date(),
          },
        });

        // Mirrors the POST route's tenant-scoped, PENDING mapping creation.
        await tx.productMapping.create({
          data: {
            id: mappingId,
            ownerUserId: userId,
            createdByUserId: userId,
            reviewDatasetId,
            salesDatasetId,
            reviewProductId,
            salesProductId,
            status: "PENDING",
            version: 1,
          },
        });
        const pending = await tx.productMapping.findUnique({ where: { id: mappingId } });
        assert.equal(pending?.status, "PENDING");
        assert.equal(pending?.version, 1);

        // Mirrors the PATCH route's transaction-local trigger context and update.
        await tx.$queryRaw`SELECT set_config('app.user_id', ${userId}, true)`;
        await tx.$queryRaw`SELECT set_config('app.mapping_reason', 'MF02 PostgreSQL E2E validation', true)`;
        const validated = await tx.productMapping.update({
          where: { id_ownerUserId: { id: mappingId, ownerUserId: userId } },
          data: { status: "VALIDATED" },
        });
        assert.equal(validated.status, "VALIDATED");
        assert.equal(validated.version, 2);
        assert.equal(validated.lastValidatedByUserId, userId);
        assert.ok(validated.lastValidatedAt instanceof Date);

        // Call the production enqueue service in the same transaction as validation.
        const stages = await enqueueSalesDownstreamStages(tx, {
          uploadRunId,
          ownerUserId: userId,
          productIds: [salesProductId],
        });
        assert.equal(stages.length, 3);
        const daily = stages.find((stage) => stage.stageType === "FORECAST" && stage.frequency === "D");
        const weekly = stages.find((stage) => stage.stageType === "FORECAST" && stage.frequency === "W");
        const insight = stages.find((stage) => stage.stageType === "INSIGHT");
        assert.ok(daily && weekly && insight, "expected Forecast Daily, Forecast Weekly, and Insight Daily stages");
        assert.equal(insight.scope, "MAPPED_COMBINED");
        assert.equal(insight.productMappingId, mappingId);
        assert.equal(insight.mappingVersion, 2);
        assert.ok(daily.inputFingerprint && weekly.inputFingerprint && insight.inputFingerprint);

        const repeatedStages = await enqueueSalesDownstreamStages(tx, {
          uploadRunId, ownerUserId: userId, productIds: [salesProductId],
        });
        assert.deepEqual(
          repeatedStages.map((stage) => stage.id).sort(),
          stages.map((stage) => stage.id).sort(),
          "repeated enqueue must reuse the persisted taskKey winners",
        );

        const persistedStages = await tx.datasetProcessingStage.findMany({
          where: { uploadRunId, ownerUserId: userId },
          orderBy: [{ stageType: "asc" }, { frequency: "asc" }],
        });
        assert.equal(persistedStages.length, 3);
        assert.equal(new Set(persistedStages.map((stage) => stage.taskKey)).size, 3);

        const worker = bindWorkerToTransaction(tx);
        const blockedInsight = await claimDatasetProcessingStage(worker, {
          stageType: "INSIGHT",
          stageId: insight.id,
        });
        assert.equal(blockedInsight, null, "Insight must not be claimable before Forecast Daily completes");

        const dailyClaim = await claimDatasetProcessingStage(worker, {
          stageType: "FORECAST",
          stageId: daily.id,
        });
        assert.ok(dailyClaim, "Forecast Daily should be claimable");
        assert.equal(await completeDatasetProcessingStage(worker, dailyClaim), true);

        const insightClaim = await claimDatasetProcessingStage(worker, {
          stageType: "INSIGHT",
          stageId: insight.id,
        });
        assert.ok(insightClaim, "Insight should become claimable after Forecast Daily completes");
        assert.equal(await completeDatasetProcessingStage(worker, insightClaim), true);

        const weeklyClaim = await claimDatasetProcessingStage(worker, {
          stageType: "FORECAST",
          stageId: weekly.id,
        });
        assert.ok(weeklyClaim, "Forecast Weekly should be independently claimable");
        assert.equal(await completeDatasetProcessingStage(worker, weeklyClaim), true);

        const finalStages = await tx.datasetProcessingStage.findMany({
          where: { uploadRunId, ownerUserId: userId },
          select: { stageType: true, frequency: true, scope: true, status: true, mappingVersion: true },
        });
        assert.equal(finalStages.length, 3);
        assert.ok(finalStages.every((stage) => stage.status === "COMPLETED"));
        assert.ok(finalStages.some((stage) => stage.stageType === "INSIGHT" && stage.scope === "MAPPED_COMBINED" && stage.mappingVersion === 2));

        // Abort the outer transaction after all assertions: no fixture rows persist.
        throw rollbackSignal;
      }, { timeout: 60_000, maxWait: 10_000 });
    } catch (error) {
      if (error !== rollbackSignal) throw error;
      rolledBack = true;
    }

    assert.equal(rolledBack, true, "the E2E fixture transaction must be rolled back");
    assert.ok(fixtureEmail, "the test must have created a unique fixture marker");
    assert.equal(await prisma.user.count({ where: { email: fixtureEmail } }), 0, "rolled-back E2E fixtures must not persist");
  } finally {
    await prisma.$disconnect();
  }
});
