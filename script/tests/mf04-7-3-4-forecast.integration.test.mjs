import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { encode } from "next-auth/jwt";

const enabled = process.env.MF04_E2E_FORECAST === "1";
const DATABASE_NAME = "nusantarainsight_ai_mf04_pgtest_01";
const DATABASE_ROLE = "nusantara_mf04_pgtest";

function validateTargets() {
  const raw = process.env.MF04_TEST_DATABASE_URL;
  if (!raw) throw new Error("MF04_TEST_DATABASE_URL is required; value is never printed");
  let dbUrl;
  try {
    dbUrl = new URL(raw);
  } catch {
    throw new Error("MF04_TEST_DATABASE_URL is invalid; credentials are never printed");
  }

  const database = decodeURIComponent(dbUrl.pathname.replace(/^\/+/, ""));
  const role = decodeURIComponent(dbUrl.username);
  if (
    !["postgres:", "postgresql:"].includes(dbUrl.protocol) ||
    !["127.0.0.1", "::1", "[::1]"].includes(dbUrl.hostname) ||
    dbUrl.port !== "5433" ||
    database !== DATABASE_NAME ||
    role !== DATABASE_ROLE
  ) {
    throw new Error(
      "Forecast E2E is restricted to 127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01 as nusantara_mf04_pgtest",
    );
  }

  const nextUrl = process.env.MF04_E2E_NEXT_URL || "http://127.0.0.1:3100";
  const parsedNext = new URL(nextUrl);
  if (
    parsedNext.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(parsedNext.hostname) ||
    parsedNext.port !== "3100"
  ) {
    throw new Error("MF04_E2E_NEXT_URL must target isolated Next.js loopback port 3100");
  }
  if (!process.env.NEXTAUTH_SECRET || !process.env.INTERNAL_API_SECRET) {
    throw new Error("NEXTAUTH_SECRET and INTERNAL_API_SECRET must be present; values are never printed");
  }
  return { databaseUrl: raw, nextUrl };
}

async function sessionCookie(user, secret) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await encode({
    secret,
    maxAge: 3600,
    token: {
      sub: user.id,
      userId: user.id,
      role: user.role,
      iat: now,
      exp: now + 3600,
      jti: randomUUID(),
    },
  });
  return `next-auth.session-token=${jwt}`;
}

async function readJson(response) {
  const raw = await response.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return { nonJsonResponse: true };
  }
}

function makeCompleteWeeklySalesHistory() {
  const today = new Date();
  const utcToday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  // End on the latest Sunday not later than today, so weekly aggregation
  // contains complete ISO weeks and no partial leading/trailing week.
  const end = new Date(utcToday);
  end.setUTCDate(end.getUTCDate() - end.getUTCDay());
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 139);

  const rows = [];
  for (let i = 0; i < 140; i += 1) {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + i);
    const seasonal = Math.round(3 * Math.sin((i * 2 * Math.PI) / 7));
    const trend = Math.floor(i / 28);
    const quantity = Math.max(1, 18 + seasonal + trend + (i % 5));
    rows.push({
      date,
      quantity,
      promotionFlag: i % 14 === 0,
    });
  }
  return { rows, throughDate: end };
}

test(
  "MF04.7.3.4 daily and weekly forecast generation, persistence, selection and tenant isolation",
  { skip: !enabled, timeout: 600_000 },
  async (t) => {
    const { databaseUrl, nextUrl } = validateTargets();
    const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const suffix = randomUUID();
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const datasetId = randomUUID();
    const productId = randomUUID();
    const email = `mf04-forecast-e2e-${suffix}@example.invalid`;
    const otherEmail = `mf04-forecast-e2e-other-${suffix}@example.invalid`;
    let user;
    let otherUser;
    let cookie;
    let otherCookie;
    let fixtureCreated = false;

    try {
      await prisma.$connect();

      user = await prisma.user.create({
        data: {
          id: userId,
          email,
          name: "MF04 Forecast E2E Fixture",
          role: "USER",
        },
        select: { id: true, role: true },
      });
      otherUser = await prisma.user.create({
        data: {
          id: otherUserId,
          email: otherEmail,
          name: "MF04 Forecast E2E Isolation Fixture",
          role: "USER",
        },
        select: { id: true, role: true },
      });
      cookie = await sessionCookie(user, process.env.NEXTAUTH_SECRET);
      otherCookie = await sessionCookie(otherUser, process.env.NEXTAUTH_SECRET);

      const { rows, throughDate } = makeCompleteWeeklySalesHistory();
      await prisma.dataset.create({
        data: {
          id: datasetId,
          ownerUserId: userId,
          type: "SALES",
          source: "mf04-forecast-e2e-fixture",
          sourceSystem: "MF04_E2E_FORECAST",
          displayName: "MF04 Forecast E2E Fixture",
          status: "PROCESSED",
          schemaVersion: "mf04-e2e-v1",
          rowsAccepted: rows.length,
          rowsRejected: 0,
          dataThroughDate: throughDate,
        },
      });
      await prisma.product.create({
        data: {
          id: productId,
          userId,
          datasetId,
          externalProductKey: `MF04-FORECAST-${suffix}`,
          name: "MF04 Forecast Fixture Product",
          category: "E2E",
        },
      });
      await prisma.sales.createMany({
        data: rows.map((row) => ({
          productId,
          date: row.date,
          quantity: row.quantity,
          promotionFlag: row.promotionFlag,
        })),
      });
      fixtureCreated = true;

      await t.test("forecast API rejects unauthenticated generation", async () => {
        const response = await fetch(`${nextUrl}/api/forecast/v2/${productId}?frequency=D`, {
          method: "POST",
        });
        assert.equal(response.status, 401);
      });

      await t.test("forecast API rejects unsupported frequency before upstream work", async () => {
        const response = await fetch(`${nextUrl}/api/forecast/v2/${productId}?frequency=M`, {
          method: "POST",
          headers: { Cookie: cookie },
        });
        assert.equal(response.status, 400);
      });

      let dailyPayload;
      await t.test("daily forecast is generated through Next.js and FastAPI", async () => {
        const response = await fetch(`${nextUrl}/api/forecast/v2/${productId}?frequency=D`, {
          method: "POST",
          headers: { Cookie: cookie },
        });
        dailyPayload = await readJson(response);
        assert.equal(response.status, 200, JSON.stringify(dailyPayload));
        assert.equal(dailyPayload.success, true);
        assert.equal(dailyPayload.status, "success");
        assert.equal(dailyPayload.product_id, productId);
        assert.equal(dailyPayload.freq, "D");
        assert.equal(dailyPayload.forecast.length, 7);
        assert.ok(dailyPayload.totalInserted >= 1);
        assert.ok(dailyPayload.model_used);
        assert.ok(dailyPayload.forecast.every((point) =>
          typeof point.date === "string" &&
          Number.isFinite(point.predicted_sales) &&
          point.predicted_sales >= 0
        ));
      });

      let weeklyPayload;
      await t.test("weekly forecast is generated through Next.js and FastAPI", async () => {
        const response = await fetch(`${nextUrl}/api/forecast/v2/${productId}?frequency=W`, {
          method: "POST",
          headers: { Cookie: cookie },
        });
        weeklyPayload = await readJson(response);
        assert.equal(response.status, 200, JSON.stringify(weeklyPayload));
        assert.equal(weeklyPayload.success, true);
        assert.equal(weeklyPayload.status, "success");
        assert.equal(weeklyPayload.product_id, productId);
        assert.equal(weeklyPayload.freq, "W");
        assert.equal(weeklyPayload.forecast.length, 4);
        assert.ok(weeklyPayload.totalInserted >= 1);
        assert.ok(weeklyPayload.model_used);
        assert.ok(weeklyPayload.forecast.every((point) =>
          typeof point.date === "string" &&
          Number.isFinite(point.predicted_sales) &&
          point.predicted_sales >= 0
        ));
      });

      await t.test("forecast predictions and model selections persist for both frequencies", async () => {
        const [daily, weekly, selections] = await Promise.all([
          prisma.prediction.findMany({
            where: { productId, freq: "D" },
            orderBy: { predictionDate: "asc" },
          }),
          prisma.prediction.findMany({
            where: { productId, freq: "W" },
            orderBy: { predictionDate: "asc" },
          }),
          prisma.forecastModelSelection.findMany({
            where: { productId },
            orderBy: { frequency: "asc" },
          }),
        ]);

        assert.equal(daily.length, 7);
        assert.equal(weekly.length, 4);
        assert.ok(daily.every((row) => Number.isFinite(row.predictedSales) && row.predictedSales >= 0));
        assert.ok(weekly.every((row) => Number.isFinite(row.predictedSales) && row.predictedSales >= 0));
        assert.ok(daily.every((row) => row.modelVersion?.startsWith("forecasting_v2:D:")));
        assert.ok(weekly.every((row) => row.modelVersion?.startsWith("forecasting_v2:W:")));
        assert.deepEqual(selections.map((row) => row.frequency).sort(), ["D", "W"]);
        assert.ok(selections.every((row) => typeof row.selectedModel === "string" && row.selectedModel.length > 0));
      });

      await t.test("predictions read API returns actuals and frequency-specific forecast", async () => {
        for (const [frequency, expectedCount] of [["D", 7], ["W", 4]]) {
          const response = await fetch(
            `${nextUrl}/api/predictions/${productId}?freq=${frequency}`,
            { headers: { Cookie: cookie } },
          );
          const body = await readJson(response);
          assert.equal(response.status, 200, JSON.stringify(body));
          assert.equal(body.sales.length, 140);
          assert.equal(body.predictions.length, expectedCount);
          assert.equal(body.freq, frequency);
          assert.ok(body.predictions.every((row) => row.freq === frequency));
        }
      });

      await t.test("forecast selection API exposes persisted selection for D and W", async () => {
        for (const frequency of ["D", "W"]) {
          const response = await fetch(
            `${nextUrl}/api/forecast/selection/${productId}?frequency=${frequency}`,
            { headers: { Cookie: cookie } },
          );
          const body = await readJson(response);
          assert.equal(response.status, 200, JSON.stringify(body));
          assert.equal(body.freq, frequency);
          assert.ok(typeof body.model_selected === "string" && body.model_selected.length > 0);
          assert.ok(typeof body.strategy === "string" && body.strategy.length > 0);
        }
      });

      await t.test("another user cannot trigger forecast for the fixture product", async () => {
        const response = await fetch(`${nextUrl}/api/forecast/v2/${productId}?frequency=D`, {
          method: "POST",
          headers: { Cookie: otherCookie },
        });
        assert.equal(response.status, 404);
      });
    } finally {
      // Delete only records rooted at the unique generated product/dataset/user IDs.
      try {
        await prisma.prediction.deleteMany({ where: { productId } });
        await prisma.forecastModelSelection.deleteMany({ where: { productId } });
        await prisma.forecastGenerationCounter.deleteMany({ where: { productId } });
        await prisma.keywordSummary.deleteMany({ where: { productId } });
        await prisma.review.deleteMany({ where: { productId } });
        await prisma.sales.deleteMany({ where: { productId } });
        await prisma.product.deleteMany({ where: { id: productId, datasetId, userId } });
        await prisma.dataset.deleteMany({
          where: { id: datasetId, ownerUserId: userId, sourceSystem: "MF04_E2E_FORECAST" },
        });
        await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
      } catch (cleanupError) {
        process.stderr.write(
          `MF04_FORECAST_FIXTURE_CLEANUP_FAILED:${cleanupError instanceof Error ? cleanupError.name : "unknown"}\n`,
        );
      } finally {
        await prisma.$disconnect();
      }
    }

    assert.ok(fixtureCreated, "forecast fixture was created");
    const cleanupVerifier = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    try {
      await cleanupVerifier.$connect();
      const [datasetCount, productCount, predictionCount, selectionCount, userCount] =
        await Promise.all([
          cleanupVerifier.dataset.count({ where: { id: datasetId } }),
          cleanupVerifier.product.count({ where: { id: productId } }),
          cleanupVerifier.prediction.count({ where: { productId } }),
          cleanupVerifier.forecastModelSelection.count({ where: { productId } }),
          cleanupVerifier.user.count({ where: { id: { in: [userId, otherUserId] } } }),
        ]);
      assert.deepEqual(
        { datasetCount, productCount, predictionCount, selectionCount, userCount },
        { datasetCount: 0, productCount: 0, predictionCount: 0, selectionCount: 0, userCount: 0 },
      );
    } finally {
      await cleanupVerifier.$disconnect();
    }
  },
);
