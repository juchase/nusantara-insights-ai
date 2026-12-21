import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { encode } from "next-auth/jwt";

const enabled = process.env.MF04_E2E_INSIGHT === "1";
const DATABASE_NAME = "nusantarainsight_ai_mf04_pgtest_01";
const DATABASE_ROLE = "nusantara_mf04_pgtest";

function validateTargets() {
  const raw = process.env.MF04_TEST_DATABASE_URL;
  if (!raw) throw new Error("MF04_TEST_DATABASE_URL is required; value is never printed");
  let dbUrl;
  try { dbUrl = new URL(raw); } catch { throw new Error("MF04_TEST_DATABASE_URL is invalid; credentials are never printed"); }
  const database = decodeURIComponent(dbUrl.pathname.replace(/^\/+/, ""));
  const role = decodeURIComponent(dbUrl.username);
  if (!["postgres:", "postgresql:"].includes(dbUrl.protocol) ||
      !["127.0.0.1", "::1", "[::1]"].includes(dbUrl.hostname) ||
      dbUrl.port !== "5433" || database !== DATABASE_NAME || role !== DATABASE_ROLE) {
    throw new Error("Insight E2E is restricted to 127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01 as nusantara_mf04_pgtest");
  }
  const nextUrl = process.env.MF04_E2E_NEXT_URL || "http://127.0.0.1:3100";
  const parsedNext = new URL(nextUrl);
  if (parsedNext.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(parsedNext.hostname) || parsedNext.port !== "3100") {
    throw new Error("MF04_E2E_NEXT_URL must target isolated Next.js loopback port 3100");
  }
  if (!process.env.NEXTAUTH_SECRET || !process.env.INTERNAL_API_SECRET) {
    throw new Error("NEXTAUTH_SECRET and INTERNAL_API_SECRET must be present; values are never printed");
  }
  return { databaseUrl: raw, nextUrl };
}

async function sessionCookie(user, secret) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await encode({ secret, maxAge: 3600, token: {
    sub: user.id, userId: user.id, role: user.role, iat: now, exp: now + 3600, jti: randomUUID(),
  } });
  return `next-auth.session-token=${jwt}`;
}

async function readJson(response) {
  const raw = await response.text();
  try { return raw ? JSON.parse(raw) : {}; } catch { return { nonJsonResponse: true }; }
}

function makeCompleteWeeklySalesHistory() {
  const today = new Date();
  const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  end.setUTCDate(end.getUTCDate() - end.getUTCDay());
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 139);
  const rows = [];
  for (let i = 0; i < 140; i += 1) {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + i);
    rows.push({ date, quantity: Math.max(1, 18 + Math.round(3 * Math.sin((i * 2 * Math.PI) / 7)) + Math.floor(i / 28) + (i % 5)), promotionFlag: i % 14 === 0 });
  }
  return { rows, throughDate: end };
}

test("MF04.7.3.5 Insight generation, weekly forecast dependency, persistence, reader contract and tenant isolation", {
  skip: !enabled, timeout: 600_000,
}, async (t) => {
  const { databaseUrl, nextUrl } = validateTargets();
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const suffix = randomUUID();
  const userId = randomUUID();
  const otherUserId = randomUUID();
  const datasetId = randomUUID();
  const productId = randomUUID();
  let user, otherUser, cookie, otherCookie;
  let fixtureCreated = false;

  try {
    await prisma.$connect();
    user = await prisma.user.create({ data: { id: userId, email: `mf04-insight-${suffix}@example.invalid`, name: "MF04 Insight E2E Fixture", role: "USER" }, select: { id: true, role: true } });
    otherUser = await prisma.user.create({ data: { id: otherUserId, email: `mf04-insight-other-${suffix}@example.invalid`, name: "MF04 Insight Isolation Fixture", role: "USER" }, select: { id: true, role: true } });
    cookie = await sessionCookie(user, process.env.NEXTAUTH_SECRET);
    otherCookie = await sessionCookie(otherUser, process.env.NEXTAUTH_SECRET);
    const { rows, throughDate } = makeCompleteWeeklySalesHistory();
    await prisma.dataset.create({ data: {
      id: datasetId, ownerUserId: userId, type: "SALES", source: "mf04-insight-e2e-fixture",
      sourceSystem: "MF04_E2E_INSIGHT", displayName: "MF04 Insight E2E Fixture", status: "PROCESSED",
      schemaVersion: "mf04-e2e-v1", rowsAccepted: rows.length, rowsRejected: 0, dataThroughDate: throughDate,
    } });
    await prisma.product.create({ data: {
      id: productId, userId, datasetId, externalProductKey: `MF04-INSIGHT-${suffix}`,
      name: "MF04 Insight Fixture Product", category: "E2E",
    } });
    await prisma.sales.createMany({ data: rows.map((row) => ({ productId, ...row })) });
    fixtureCreated = true;

    await t.test("Insight generation rejects unauthenticated requests", async () => {
      const response = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "D", scope: "SALES_ONLY" }) });
      assert.equal(response.status, 401);
    });

    await t.test("Insight generation rejects invalid frequency and scope before upstream work", async () => {
      const invalidFrequency = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "M", scope: "SALES_ONLY" }) });
      assert.equal(invalidFrequency.status, 400);
      const invalidScope = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "D", scope: "UNKNOWN" }) });
      assert.equal(invalidScope.status, 400);
      const missingMapping = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "D", scope: "MAPPED_COMBINED" }) });
      assert.equal(missingMapping.status, 400);
    });

    await t.test("non-owner cannot generate Insight for fixture product", async () => {
      const response = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { Cookie: otherCookie, "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "D", scope: "SALES_ONLY" }) });
      assert.equal(response.status, 404);
    });

    let dailyInsight;
    await t.test("daily SALES_ONLY Insight is generated from saved daily forecast", async () => {
      const forecast = await fetch(`${nextUrl}/api/forecast/v2/${productId}?frequency=D`, { method: "POST", headers: { Cookie: cookie } });
      const forecastPayload = await readJson(forecast);
      assert.equal(forecast.status, 200, JSON.stringify(forecastPayload));
      assert.equal(forecastPayload.freq, "D");
      const response = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "D", scope: "SALES_ONLY" }) });
      dailyInsight = await readJson(response);
      assert.equal(response.status, 200, JSON.stringify(dailyInsight));
      assert.equal(dailyInsight.scope, "SALES_ONLY");
      assert.equal(dailyInsight.forecast_frequency, "D");
      assert.equal(dailyInsight.active_context?.frequency, "D");
      assert.ok(typeof dailyInsight.generation_key === "string" && dailyInsight.generation_key.length > 10);
      assert.ok(typeof dailyInsight.summary === "string" && dailyInsight.summary.length > 0);
      assert.ok(Array.isArray(dailyInsight.insights));
      assert.ok(Array.isArray(dailyInsight.recommendations));
    });

    let weeklyInsight;
    await t.test("weekly Insight prepares and consumes weekly forecast only", async () => {
      const response = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "W", scope: "SALES_ONLY" }) });
      weeklyInsight = await readJson(response);
      assert.equal(response.status, 200, JSON.stringify(weeklyInsight));
      assert.equal(weeklyInsight.scope, "SALES_ONLY");
      assert.equal(weeklyInsight.forecast_frequency, "W");
      assert.equal(weeklyInsight.active_context?.frequency, "W");
      assert.ok(weeklyInsight.generation_key);
    });

    await t.test("daily and weekly Insight snapshots persist with distinct active contexts", async () => {
      const rows = await prisma.insight.findMany({ where: { productId, isActive: true, isStale: false }, orderBy: { freq: "asc" } });
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((row) => row.freq).sort(), ["D", "W"]);
      assert.ok(rows.every((row) => row.scope === "SALES_ONLY" && row.ownerUserId === userId && row.productMappingId === null));
      assert.ok(rows.every((row) => typeof row.generationKey === "string" && row.generationKey.length > 10));
      assert.equal(new Set(rows.map((row) => row.generationKey)).size, 2);
      assert.ok(rows.every((row) => typeof row.summary === "string" && row.summary.length > 0));
      const outbox = await prisma.notificationOutbox.findMany({ where: { insightId: { in: rows.map((row) => row.id) } } });
      assert.ok(outbox.length >= 2, "expected lifecycle notification outbox events for persisted Insights");
    });

    await t.test("same generation request reuses the canonical Insight", async () => {
      const response = await fetch(`${nextUrl}/api/insights/${productId}`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ frequency: "D", scope: "SALES_ONLY" }) });
      const payload = await readJson(response);
      assert.equal(response.status, 200, JSON.stringify(payload));
      assert.equal(payload.generation_key, dailyInsight.generation_key);
      const count = await prisma.insight.count({ where: { productId, freq: "D", isActive: true, isStale: false } });
      assert.equal(count, 1);
    });

    await t.test("Insight reader API returns explicit D and W contexts to owner", async () => {
      for (const frequency of ["D", "W"]) {
        const response = await fetch(`${nextUrl}/api/insights/${productId}?frequency=${frequency}&scope=SALES_ONLY`, { headers: { Cookie: cookie } });
        const payload = await readJson(response);
        assert.equal(response.status, 200, JSON.stringify(payload));
        assert.equal(payload.freq, frequency);
        assert.equal(payload.scope, "SALES_ONLY");
        assert.ok(payload.id);
      }
    });

    await t.test("another tenant cannot read the fixture Insight", async () => {
      const response = await fetch(`${nextUrl}/api/insights/${productId}?frequency=D&scope=SALES_ONLY`, { headers: { Cookie: otherCookie } });
      assert.equal(response.status, 403);
    });
  } finally {
    if (fixtureCreated) {
      const insights = await prisma.insight.findMany({ where: { productId }, select: { id: true } });
      const insightIds = insights.map((row) => row.id);
      const outboxRows = await prisma.notificationOutbox.findMany({ where: { insightId: { in: insightIds } }, select: { id: true } });
      const outboxIds = outboxRows.map((row) => row.id);
      if (outboxIds.length) {
        await prisma.notification.deleteMany({ where: { sourceOutboxId: { in: outboxIds } } });
        await prisma.notificationOutboxAttempt.deleteMany({ where: { outboxId: { in: outboxIds } } });
        await prisma.notificationOutbox.deleteMany({ where: { id: { in: outboxIds } } });
      }
      await prisma.insight.deleteMany({ where: { productId } });
      await prisma.prediction.deleteMany({ where: { productId } });
      await prisma.forecastModelSelection.deleteMany({ where: { productId } });
      await prisma.forecastGenerationCounter.deleteMany({ where: { productId } }).catch(() => {});
      await prisma.keywordSummary.deleteMany({ where: { productId } });
      await prisma.review.deleteMany({ where: { productId } });
      await prisma.sales.deleteMany({ where: { productId } });
      await prisma.product.deleteMany({ where: { id: productId } });
      await prisma.dataset.deleteMany({ where: { id: datasetId } });
    }
    if (user) await prisma.user.deleteMany({ where: { id: userId } });
    if (otherUser) await prisma.user.deleteMany({ where: { id: otherUserId } });
    await prisma.$disconnect();
  }
});
