import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  addSalesInsightGenerationOptions,
  buildProductInsightContexts,
} from "../../lib/product-insight-contexts.mjs";
import { buildProductRoleFilters } from "../../lib/product-dataset-role-counts.mjs";

const owner = "owner-1";
const stamp = new Date("2026-10-01T12:00:00.000Z");

function salesInsight(overrides = {}) {
  return {
    id: "insight-sales-d",
    productId: "sales-product-1",
    product: { userId: owner },
    isActive: true,
    isStale: false,
    freq: "D",
    scope: "SALES_ONLY",
    productMappingId: null,
    sentimentAvailable: false,
    sentimentScore: 0,
    healthScore: 70,
    riskLevel: "low",
    dominantIssue: "Pertumbuhan stabil",
    updatedAt: stamp,
    createdAt: stamp,
    ...overrides,
  };
}

function mappedInsight(overrides = {}) {
  const mapping = {
    id: "mapping-1",
    ownerUserId: owner,
    status: "VALIDATED",
    reviewProductId: "review-product-1",
    salesProductId: "sales-product-1",
    reviewDatasetId: "review-dataset-1",
    salesDatasetId: "sales-dataset-1",
    version: 2,
    lastValidatedByUserId: owner,
    lastValidatedAt: stamp,
    reviewProduct: {
      id: "review-product-1",
      userId: owner,
      datasetId: "review-dataset-1",
      dataset: { id: "review-dataset-1", ownerUserId: owner, type: "REVIEW", status: "PROCESSED" },
    },
    salesProduct: {
      id: "sales-product-1",
      userId: owner,
      datasetId: "sales-dataset-1",
      dataset: { id: "sales-dataset-1", ownerUserId: owner, type: "SALES", status: "PROCESSED" },
    },
    reviewDataset: { id: "review-dataset-1", ownerUserId: owner, type: "REVIEW", status: "PROCESSED" },
    salesDataset: { id: "sales-dataset-1", ownerUserId: owner, type: "SALES", status: "PROCESSED" },
  };
  return {
    id: "insight-mapped-d",
    productId: "sales-product-1",
    product: { userId: owner },
    isActive: true,
    isStale: false,
    freq: "D",
    scope: "MAPPED_COMBINED",
    productMappingId: mapping.id,
    sentimentAvailable: true,
    sentimentScore: 0,
    mappingVersion: mapping.version,
    mappingValidatedAt: stamp,
    mappingReviewProductId: mapping.reviewProductId,
    mappingSalesProductId: mapping.salesProductId,
    healthScore: 85,
    riskLevel: "low",
    dominantIssue: "Pengiriman",
    updatedAt: stamp,
    createdAt: stamp,
    productMapping: mapping,
    ...overrides,
  };
}

test("Product without Insight returns an empty context list", () => {
  assert.deepEqual(buildProductInsightContexts([], owner), []);
});

test("one active context preserves existing summary fields and adds context metadata", () => {
  const [context] = buildProductInsightContexts([salesInsight()], owner);
  assert.equal(context.frequency, "D");
  assert.equal(context.freq, "D");
  assert.equal(context.scope, "SALES_ONLY");
  assert.equal(context.productMappingId, null);
  assert.equal(context.generationId, "insight-sales-d");
  assert.equal(context.provenance, null);
  assert.equal(context.healthScore, null);
  assert.equal(context.sentimentAvailable, false);
  assert.equal(context.sentimentAvailabilityStatus, "unavailable");
  assert.equal(context.riskLevel, "unavailable");
  assert.equal(context.dominantIssue, "unavailable");
  assert.equal(context.updatedAt, stamp);
});

test("all D/W SALES_ONLY and MAPPED_COMBINED contexts are retained", () => {
  const inputs = [
    salesInsight({ id: "sales-w", freq: "W" }),
    mappedInsight({ id: "mapped-w", freq: "W" }),
    salesInsight(),
    mappedInsight(),
  ];
  const contexts = buildProductInsightContexts(inputs, owner);
  assert.equal(contexts.length, 4);
  assert.deepEqual(contexts.map(({ frequency, scope, productMappingId }) => [frequency, scope, productMappingId]), [
    ["D", "MAPPED_COMBINED", "mapping-1"],
    ["D", "SALES_ONLY", null],
    ["W", "MAPPED_COMBINED", "mapping-1"],
    ["W", "SALES_ONLY", null],
  ]);
  const mapped = contexts.find(({ scope, frequency }) => scope === "MAPPED_COMBINED" && frequency === "D");
  assert.equal(mapped?.sentimentAvailable, true);
  assert.equal(mapped?.sentimentScore, 0);
  assert.equal(mapped?.healthScore, 85);
  assert.deepEqual(mapped?.provenance, {
    mappingVersion: 2,
    validatedAt: stamp,
    reviewProductId: "review-product-1",
    reviewDatasetId: "review-dataset-1",
    salesDatasetId: "sales-dataset-1",
  });
});

test("mapped Insight with revoked or mismatched provenance is omitted", () => {
  const revokedMapping = { ...mappedInsight().productMapping, status: "REVOKED" };
  const revoked = mappedInsight({ productMapping: revokedMapping });
  const mismatch = mappedInsight({ mappingVersion: 99 });
  const contexts = buildProductInsightContexts([salesInsight(), revoked, mismatch], owner);
  assert.deepEqual(contexts.map(({ scope }) => scope), ["SALES_ONLY"]);
});

test("inactive, stale, and foreign-owner contexts are omitted", () => {
  const contexts = buildProductInsightContexts([
    salesInsight({ id: "inactive", isActive: false }),
    salesInsight({ id: "stale", isStale: true }),
    salesInsight({ id: "foreign", product: { userId: "owner-2" } }),
  ], owner);
  assert.deepEqual(contexts, []);
});

test("GET product data filters Product, Review, and Sales through the same tenant owner", () => {
  const filters = buildProductRoleFilters(owner);
  assert.deepEqual(filters.product, {
    userId: owner,
    dataset: { is: { ownerUserId: owner } },
  });
  assert.deepEqual(filters.review.product, {
    userId: owner,
    dataset: { is: { ownerUserId: owner, type: "REVIEW" } },
  });
  assert.deepEqual(filters.sales.product, {
    userId: owner,
    dataset: { is: { ownerUserId: owner, type: "SALES" } },
  });
});

test("contexts are ordered deterministically without using createdAt or suppressing rows", () => {
  const early = salesInsight({ id: "early", createdAt: new Date("2020-01-01T00:00:00Z") });
  const late = salesInsight({ id: "late", freq: "W", createdAt: new Date("2030-01-01T00:00:00Z") });
  const forward = buildProductInsightContexts([early, late], owner);
  const reverse = buildProductInsightContexts([late, early], owner);
  assert.deepEqual(forward, reverse);
  assert.equal(forward.length, 2);
});

test("availability snapshot remains true, false, or unknown independently per context", () => {
  const contexts = buildProductInsightContexts([
    mappedInsight({ id: "true-snapshot", sentimentAvailable: true }),
    mappedInsight({ id: "false-snapshot", sentimentAvailable: false }),
    mappedInsight({ id: "legacy-snapshot", sentimentAvailable: null }),
  ], owner);
  const byId = new Map(contexts.map((context) => [context.generationId, context]));
  assert.equal(byId.get("true-snapshot")?.sentimentAvailable, true);
  assert.equal(byId.get("false-snapshot")?.sentimentAvailable, false);
  assert.equal(byId.get("legacy-snapshot")?.sentimentAvailable, null);
  assert.equal(byId.get("legacy-snapshot")?.sentimentAvailabilityStatus, "unknown");
  assert.equal(byId.get("legacy-snapshot")?.healthScoreAvailable, null);
  assert.equal(byId.get("legacy-snapshot")?.riskLevel, "unknown");
  assert.equal(byId.get("legacy-snapshot")?.sentimentScore, 0);
});

test("current Review presence cannot alter an Insight snapshot", () => {
  const noCurrentReviews = buildProductInsightContexts([
    mappedInsight({ sentimentAvailable: true }),
  ], owner)[0];
  const currentReviewsExist = buildProductInsightContexts([
    mappedInsight({ sentimentAvailable: false }),
  ], owner, new Set(["review-product-1"]))[0];
  assert.equal(noCurrentReviews?.sentimentAvailable, true);
  assert.equal(currentReviewsExist?.sentimentAvailable, false);
});

test("GET /api/products keeps legacy insights and returns the full contexts list", async () => {
  const route = await readFile(new URL("../../app/api/products/route.ts", import.meta.url), "utf8");
  assert.match(route, /where:\s*\{\s*isActive:\s*true,\s*isStale:\s*false\s*\}/);
  const insightStart = route.indexOf("insights: {");
  const productOrder = route.indexOf('        orderBy: { createdAt: "desc" },', insightStart);
  assert.ok(insightStart >= 0 && productOrder > insightStart);
  assert.doesNotMatch(route.slice(insightStart, productOrder), /orderBy:|take:/);
  for (const field of [
    "id: true", "freq", "scope", "productMappingId", "mappingVersion",
    "sentimentAvailable: true", "sentimentScore: true",
    "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId",
    "isActive", "isStale", "product: { select: { userId: true } }",
  ]) assert.ok(route.includes(field), `missing Insight projection ${field}`);
  assert.match(route, /buildProductInsightContexts\(/);
  assert.match(route, /insights:\s*contexts/);
  assert.match(route, /contexts,\s*\/\/ Keep the existing key and summary shape for callers during migration\.\s*insights: contexts/);
  assert.match(route, /buildProductRoleFilters\(ownerUserId\)/);
  assert.doesNotMatch(route, /analyzedReviewCounts|sentiment:\s*\{\s*in:/);
  assert.match(route, /buildProductInsightContexts\(\s*product\.insights\s*\?\?\s*\[\],\s*ownerUserId,?\s*\)/);
});



test("eligible SALES products expose missing daily and weekly SALES_ONLY generation options", () => {
  const contexts = addSalesInsightGenerationOptions([], { hasSales: true });
  assert.deepEqual(
    contexts.map((item) => [item.frequency, item.scope, item.productMappingId, item.generationId]),
    [
      ["D", "SALES_ONLY", null, null],
      ["W", "SALES_ONLY", null, null],
    ],
  );
});

test("mapped products also expose daily SALES_ONLY without inventing a mapping", () => {
  const dailyMapped = buildProductInsightContexts([mappedInsight()], owner);
  const contexts = addSalesInsightGenerationOptions(dailyMapped, { hasSales: true });
  assert.deepEqual(
    contexts.map((item) => [item.frequency, item.scope, item.productMappingId]),
    [
      ["D", "MAPPED_COMBINED", "mapping-1"],
      ["D", "SALES_ONLY", null],
      ["W", "MAPPED_COMBINED", "mapping-1"],
      ["W", "SALES_ONLY", null],
    ],
  );
  assert.equal(contexts.find((item) => item.frequency === "D" && item.scope === "SALES_ONLY").generationId, null);
  assert.equal(contexts.find((item) => item.frequency === "W" && item.scope === "MAPPED_COMBINED").generationId, null);
});

test("weekly generation options are exposed for SALES products without inventing mappings", () => {
  const daily = buildProductInsightContexts([salesInsight(), mappedInsight()], owner);
  const contexts = addSalesInsightGenerationOptions(daily, { hasSales: true });
  assert.deepEqual(
    contexts.filter((item) => item.frequency === "W").map((item) => [item.scope, item.productMappingId]),
    [["MAPPED_COMBINED", "mapping-1"], ["SALES_ONLY", null]],
  );
  const weeklyMapped = contexts.find((item) => item.frequency === "W" && item.scope === "MAPPED_COMBINED");
  assert.equal(weeklyMapped.generationId, null);
  assert.equal(weeklyMapped.provenance.reviewProductId, "review-product-1");
});

test("weekly generation options are not exposed without SALES rows", () => {
  const daily = buildProductInsightContexts([salesInsight(), mappedInsight()], owner);
  assert.deepEqual(addSalesInsightGenerationOptions(daily, { hasSales: false }), daily);
});

test("persisted weekly contexts are not duplicated by generation options", () => {
  const dailyAndWeekly = buildProductInsightContexts([
    salesInsight(),
    mappedInsight(),
    salesInsight({ id: "sales-weekly", freq: "W" }),
    mappedInsight({ id: "mapped-weekly", freq: "W" }),
  ], owner);
  const contexts = addSalesInsightGenerationOptions(dailyAndWeekly, { hasSales: true });
  assert.equal(contexts.filter((item) => item.frequency === "W" && item.scope === "SALES_ONLY").length, 1);
  assert.equal(contexts.filter((item) => item.frequency === "W" && item.scope === "MAPPED_COMBINED").length, 1);
});
