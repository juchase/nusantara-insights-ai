import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { encode } from "next-auth/jwt";

const enabled = process.env.MF04_E2E_DATASET === "1";
const DEFAULT_NEXT_URL = "http://127.0.0.1:3100";
const APPROVED_DATABASE = "nusantarainsight_ai_mf04_pgtest_01";
const APPROVED_ROLE = "nusantara_mf04_pgtest";

function requireSafeTarget() {
  const raw = process.env.MF04_TEST_DATABASE_URL;
  if (!raw) throw new Error("MF04_TEST_DATABASE_URL is required; values are never printed");

  let databaseUrl;
  try {
    databaseUrl = new URL(raw);
  } catch {
    throw new Error("MF04_TEST_DATABASE_URL is invalid; credentials were not printed");
  }

  const database = decodeURIComponent(databaseUrl.pathname.replace(/^\/+/, ""));
  const role = decodeURIComponent(databaseUrl.username);
  if (
    !["postgres:", "postgresql:"].includes(databaseUrl.protocol) ||
    !["127.0.0.1", "::1", "[::1]"].includes(databaseUrl.hostname) ||
    databaseUrl.port !== "5433" ||
    database !== APPROVED_DATABASE ||
    role !== APPROVED_ROLE
  ) {
    throw new Error(
      "Dataset E2E is restricted to 127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01 as nusantara_mf04_pgtest",
    );
  }

  const nextUrl = process.env.MF04_E2E_NEXT_URL || DEFAULT_NEXT_URL;
  const parsedNext = new URL(nextUrl);
  if (
    parsedNext.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(parsedNext.hostname) ||
    parsedNext.port !== "3100"
  ) {
    throw new Error("MF04_E2E_NEXT_URL must target the isolated Next.js loopback port 3100");
  }

  if (!process.env.NEXTAUTH_SECRET || !process.env.INTERNAL_API_SECRET) {
    throw new Error("NEXTAUTH_SECRET and INTERNAL_API_SECRET must be present; values are never printed");
  }

  return { databaseUrl: raw, nextUrl };
}

async function createSessionCookie(user, secret) {
  const now = Math.floor(Date.now() / 1000);
  const token = await encode({
    secret,
    maxAge: 60 * 60,
    token: {
      sub: user.id,
      userId: user.id,
      role: user.role,
      iat: now,
      exp: now + 60 * 60,
      jti: randomUUID(),
    },
  });
  return `next-auth.session-token=${token}`;
}

function makeSalesCsv() {
  // Two valid sales records and one intentionally invalid date.
  // All records belong to one SKU so the test verifies product grouping.
  return [
    "product,sku,date,quantity",
    "Kopi MF04 Dataset E2E,MF04-E2E-SKU,2026-12-01,12",
    "Kopi MF04 Dataset E2E,MF04-E2E-SKU,2026-12-02,18",
    "Kopi MF04 Dataset E2E,MF04-E2E-SKU,2026-02-30,7",
  ].join("\n");
}

async function responseJson(response) {
  const raw = await response.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return { nonJsonResponse: true };
  }
}

test(
  "MF04.7.3.3 live SALES dataset upload, persistence, status, idempotency and tenant isolation",
  { skip: !enabled, timeout: 180_000 },
  async (t) => {
    const { databaseUrl, nextUrl } = requireSafeTarget();
    const secret = process.env.NEXTAUTH_SECRET;
    const prisma = new PrismaClient({
      datasources: { db: { url: databaseUrl } },
    });

    const suffix = randomUUID();
    const primaryUserId = randomUUID();
    const otherUserId = randomUUID();
    const uploadId = randomUUID();
    const primaryEmail = `mf04-dataset-e2e-${suffix}@example.invalid`;
    const otherEmail = `mf04-dataset-e2e-other-${suffix}@example.invalid`;
    let primaryUser;
    let otherUser;
    let primaryCookie;
    let otherCookie;
    let uploadCompleted = false;

    try {
      await prisma.$connect();

      primaryUser = await prisma.user.create({
        data: {
          id: primaryUserId,
          email: primaryEmail,
          name: "MF04 Dataset E2E Fixture",
          role: "USER",
        },
        select: { id: true, role: true },
      });
      otherUser = await prisma.user.create({
        data: {
          id: otherUserId,
          email: otherEmail,
          name: "MF04 Dataset E2E Isolation Fixture",
          role: "USER",
        },
        select: { id: true, role: true },
      });

      primaryCookie = await createSessionCookie(primaryUser, secret);
      otherCookie = await createSessionCookie(otherUser, secret);

      await t.test("unauthenticated upload is rejected before persistence", async () => {
        const form = new FormData();
        form.set("file", new Blob(["product,sku,date,quantity\nX,X,2026-12-01,1"], {
          type: "text/csv",
        }), "unauthenticated.csv");
        form.set("datasetType", "SALES");
        form.set("uploadId", randomUUID());

        const response = await fetch(`${nextUrl}/api/upload-dataset`, {
          method: "POST",
          body: form,
        });
        assert.equal(response.status, 401);
      });

      const csv = makeSalesCsv();
      const uploadForm = () => {
        const form = new FormData();
        form.set("file", new Blob([csv], { type: "text/csv" }), "mf04-dataset-e2e.csv");
        form.set("datasetType", "SALES");
        form.set("uploadId", uploadId);
        return form;
      };

      let uploadBody;
      await t.test("authenticated SALES CSV upload completes and reports reconciled counts", async () => {
        const response = await fetch(`${nextUrl}/api/upload-dataset`, {
          method: "POST",
          headers: { Cookie: primaryCookie },
          body: uploadForm(),
        });
        uploadBody = await responseJson(response);

        assert.equal(response.status, 200, JSON.stringify(uploadBody));
        assert.equal(uploadBody.dataset?.id, uploadId);
        assert.equal(uploadBody.dataset?.type, "SALES");
        assert.equal(uploadBody.dataset?.status, "PARTIAL");
        assert.equal(uploadBody.success, 2);
        assert.equal(uploadBody.skipped, 1);
        assert.equal(uploadBody.downstreamStages?.length, 3);
        assert.deepEqual(
          uploadBody.downstreamStages.map((stage) => `${stage.stageType}:${stage.frequency}`).sort(),
          ["FORECAST:D", "FORECAST:W", "INSIGHT:D"],
        );
        uploadCompleted = true;
      });

      await t.test("dataset status endpoint exposes consistent upload ledger to its owner", async () => {
        const response = await fetch(`${nextUrl}/api/datasets/${uploadId}`, {
          headers: { Cookie: primaryCookie },
        });
        const body = await responseJson(response);

        assert.equal(response.status, 200, JSON.stringify(body));
        assert.equal(body.dataset?.id, uploadId);
        assert.equal(body.dataset?.status, "PARTIAL");
        assert.equal(body.recovery?.status, "COMPLETED");
        assert.equal(body.recovery?.totalsConsistent, true);
        assert.equal(body.recovery?.expectedRecords, 2);
        assert.equal(body.recovery?.preRejected, 1);
        assert.equal(body.recovery?.batches?.accepted, 2);
        assert.equal(body.recovery?.batches?.rejected, 0);
      });

      await t.test("same upload attempt is idempotent and does not duplicate records", async () => {
        const response = await fetch(`${nextUrl}/api/upload-dataset`, {
          method: "POST",
          headers: { Cookie: primaryCookie },
          body: uploadForm(),
        });
        const body = await responseJson(response);

        assert.equal(response.status, 200, JSON.stringify(body));
        assert.equal(body.existing, true);
        assert.equal(body.dataset?.id, uploadId);
        assert.equal(body.dataset?.status, "PARTIAL");
      });

      await t.test("another user cannot read the fixture dataset", async () => {
        const response = await fetch(`${nextUrl}/api/datasets/${uploadId}`, {
          headers: { Cookie: otherCookie },
        });
        const body = await responseJson(response);
        assert.equal(response.status, 404, JSON.stringify(body));
      });

      await t.test("database persistence matches API counts and downstream stage contract", async () => {
        const dataset = await prisma.dataset.findFirst({
          where: { id: uploadId, ownerUserId: primaryUserId },
          include: {
            uploadRun: {
              include: {
                batches: { orderBy: { batchNumber: "asc" } },
              },
            },
            products: {
              include: { sales: true },
            },
          },
        });

        assert.ok(dataset, "dataset fixture must exist");
        assert.equal(dataset.sourceSystem, "CSV_UPLOAD");
        assert.equal(dataset.type, "SALES");
        assert.equal(dataset.status, "PARTIAL");
        assert.equal(dataset.rowsAccepted, 2);
        assert.equal(dataset.rowsRejected, 1);

        assert.ok(dataset.uploadRun);
        assert.equal(dataset.uploadRun.status, "COMPLETED");
        assert.equal(dataset.uploadRun.expectedRecordCount, 2);
        assert.equal(dataset.uploadRun.preRejectedCount, 1);
        assert.equal(dataset.uploadRun.batches.length, 1);
        assert.equal(dataset.uploadRun.batches[0].status, "COMPLETED");
        assert.equal(dataset.uploadRun.batches[0].acceptedCount, 2);
        assert.equal(dataset.uploadRun.batches[0].rejectedCount, 0);

        assert.equal(dataset.products.length, 1);
        assert.equal(dataset.products[0].name, "Kopi MF04 Dataset E2E");
        assert.equal(dataset.products[0].sales.length, 2);
        assert.deepEqual(
          dataset.products[0].sales.map((sale) => sale.quantity).sort((a, b) => a - b),
          [12, 18],
        );

        const stages = await prisma.datasetProcessingStage.findMany({
          where: {
            uploadRunId: dataset.uploadRun.id,
            ownerUserId: primaryUserId,
          },
          select: { stageType: true, frequency: true, status: true, scope: true },
          orderBy: [{ stageType: "asc" }, { frequency: "asc" }],
        });
        assert.equal(stages.length, 3);
        assert.deepEqual(
          stages.map((stage) => `${stage.stageType}:${stage.frequency}`).sort(),
          ["FORECAST:D", "FORECAST:W", "INSIGHT:D"],
        );
        assert.ok(stages.every((stage) => stage.status === "PENDING"));
        assert.ok(stages.find((stage) => stage.stageType === "INSIGHT")?.scope === "SALES_ONLY");
      });
    } finally {
      // Cleanup is strictly scoped to the generated uploadId and fixture users.
      // Child rows are removed explicitly to respect restrictive foreign keys.
      try {
        const run = await prisma.datasetUploadRun.findFirst({
          where: { datasetId: uploadId, ownerUserId: primaryUserId },
          select: { id: true },
        });
        const productRows = await prisma.product.findMany({
          where: { datasetId: uploadId, userId: primaryUserId },
          select: { id: true },
        });
        const productIds = productRows.map((row) => row.id);

        if (run) {
          const stages = await prisma.datasetProcessingStage.findMany({
            where: { uploadRunId: run.id, ownerUserId: primaryUserId },
            select: { id: true },
          });
          const stageIds = stages.map((row) => row.id);

          if (stageIds.length) {
            await prisma.prediction.deleteMany({
              where: { forecastStageId: { in: stageIds } },
            });
            await prisma.forecastGeneration.deleteMany({
              where: { stageId: { in: stageIds } },
            });
            await prisma.datasetProcessingStageAttempt.deleteMany({
              where: { stageId: { in: stageIds } },
            });
            await prisma.datasetProcessingStageRetryRequest.deleteMany({
              where: { stageId: { in: stageIds } },
            });
            await prisma.datasetProcessingStage.deleteMany({
              where: { id: { in: stageIds }, uploadRunId: run.id, ownerUserId: primaryUserId },
            });
          }
        }

        if (productIds.length) {
          await prisma.forecastGenerationCounter.deleteMany({
            where: { productId: { in: productIds } },
          });
          await prisma.keywordSummary.deleteMany({
            where: { productId: { in: productIds } },
          });
          await prisma.review.deleteMany({
            where: { productId: { in: productIds } },
          });
          await prisma.sales.deleteMany({
            where: { productId: { in: productIds } },
          });
          await prisma.product.deleteMany({
            where: { id: { in: productIds }, datasetId: uploadId, userId: primaryUserId },
          });
        }

        await prisma.notification.deleteMany({
          where: { userId: { in: [primaryUserId, otherUserId] } },
        });
        await prisma.datasetUploadRun.deleteMany({
          where: { datasetId: uploadId, ownerUserId: primaryUserId },
        });
        await prisma.dataset.deleteMany({
          where: { id: uploadId, ownerUserId: primaryUserId, sourceSystem: "CSV_UPLOAD" },
        });
        await prisma.user.deleteMany({
          where: { id: { in: [primaryUserId, otherUserId] } },
        });
      } catch (cleanupError) {
        // Never mask the original assertion; print only the safe error class.
        process.stderr.write(
          `MF04_DATASET_FIXTURE_CLEANUP_FAILED:${cleanupError instanceof Error ? cleanupError.name : "unknown"}\n`,
        );
      } finally {
        await prisma.$disconnect();
      }
    }

    assert.ok(primaryUser && otherUser, "fixture users were created");
    assert.ok(uploadId, "fixture upload ID was generated");
    if (uploadCompleted) {
      const residual = await prisma.$connect().then(async () => {
        const [datasetCount, userCount] = await Promise.all([
          prisma.dataset.count({ where: { id: uploadId } }),
          prisma.user.count({ where: { id: { in: [primaryUserId, otherUserId] } } }),
        ]);
        await prisma.$disconnect();
        return { datasetCount, userCount };
      });
      assert.deepEqual(residual, { datasetCount: 0, userCount: 0 });
    }
  },
);
