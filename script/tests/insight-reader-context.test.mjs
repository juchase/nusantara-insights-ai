import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  InsightReaderContextError,
  buildInsightReaderWhere,
  parseInsightReaderContext,
  selectAvailableInsightContext,
} from "../../lib/insight-reader-context.mjs";

const owner = "owner-1";
const otherOwner = "owner-2";
const stamp = new Date("2026-10-01T12:00:00.000Z");

function mappedInsight(overrides = {}) {
  const mapping = {
    id: "mapping-1",
    ownerUserId: owner,
    status: "VALIDATED",
    reviewProductId: "review-product-1",
    salesProductId: "sales-product-1",
    reviewDatasetId: "review-dataset-1",
    salesDatasetId: "sales-dataset-1",
    version: 3,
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
    id: "insight-1",
    productId: "sales-product-1",
    product: { userId: owner },
    freq: "D",
    scope: "MAPPED_COMBINED",
    productMappingId: mapping.id,
    mappingVersion: mapping.version,
    mappingValidatedAt: stamp,
    mappingReviewProductId: mapping.reviewProductId,
    mappingSalesProductId: mapping.salesProductId,
    isActive: true,
    isStale: false,
    productMapping: mapping,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    ...overrides,
  };
}

function salesOnlyInsight(overrides = {}) {
  return {
    id: "sales-only-1",
    productId: "sales-product-1",
    product: { userId: owner },
    freq: "D",
    scope: "SALES_ONLY",
    productMappingId: null,
    isActive: true,
    isStale: false,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    ...overrides,
  };
}

function params(query = "") {
  return new URLSearchParams(query);
}

test("explicit D/W SALES_ONLY and MAPPED_COMBINED contexts produce exact filters", () => {
  for (const frequency of ["D", "W"]) {
    const salesOnly = parseInsightReaderContext(params(`frequency=${frequency}&scope=SALES_ONLY`));
    assert.deepEqual(buildInsightReaderWhere(salesOnly), {
      freq: frequency,
      scope: "SALES_ONLY",
      productMappingId: null,
    });
    const mapped = parseInsightReaderContext(params(`frequency=${frequency}&scope=MAPPED_COMBINED&productMappingId=mapping-1`));
    assert.deepEqual(buildInsightReaderWhere(mapped), {
      freq: frequency,
      scope: "MAPPED_COMBINED",
      productMappingId: "mapping-1",
    });
  }
});

test("invalid frequency, incomplete context, and scope/mapping conflicts are rejected", () => {
  const cases = [
    ["frequency=X&scope=SALES_ONLY", "INVALID_FREQUENCY"],
    ["frequency=D&scope=MAPPED_COMBINED", "INVALID_CONTEXT"],
    ["frequency=D&scope=SALES_ONLY&productMappingId=mapping-1", "INVALID_CONTEXT"],
    ["scope=SALES_ONLY", "INVALID_CONTEXT"],
    ["productMappingId=mapping-1", "INVALID_CONTEXT"],
    ["frequency=D&scope=SALES_ONLY&frequency=W", "INVALID_CONTEXT"],
  ];
  for (const [query, code] of cases) {
    assert.throws(
      () => parseInsightReaderContext(params(query)),
      (error) => error instanceof InsightReaderContextError && error.code === code,
      query,
    );
  }
});

test("context-free selection returns none, the sole context, or explicit choices", () => {
  assert.deepEqual(selectAvailableInsightContext([], owner), { kind: "none" });
  const one = salesOnlyInsight();
  assert.deepEqual(selectAvailableInsightContext([one], owner), { kind: "selected", insight: one });
  const mappedOnly = mappedInsight();
  assert.deepEqual(selectAvailableInsightContext([mappedOnly], owner), { kind: "selected", insight: mappedOnly });

  const weekly = salesOnlyInsight({ id: "sales-weekly", freq: "W" });
  const mapped = mappedInsight();
  const selection = selectAvailableInsightContext([mapped, weekly, one], owner);
  assert.equal(selection.kind, "required");
  if (selection.kind === "required") {
    assert.deepEqual(selection.contexts.map(({ frequency, scope, productMappingId }) => [frequency, scope, productMappingId]), [
      ["D", "MAPPED_COMBINED", "mapping-1"],
      ["D", "SALES_ONLY", null],
      ["W", "SALES_ONLY", null],
    ]);
  }
});

test("revoked or provenance-mismatched active mapping fails closed", () => {
  const revoked = mappedInsight({ productMapping: { ...mappedInsight().productMapping, status: "REVOKED" } });
  assert.deepEqual(selectAvailableInsightContext([revoked], owner), { kind: "invalid" });

  const mismatch = mappedInsight({ mappingVersion: 2 });
  assert.deepEqual(selectAvailableInsightContext([mismatch], owner), { kind: "invalid" });

  // An invalid mapped row must not silently downgrade to SALES_ONLY.
  assert.deepEqual(selectAvailableInsightContext([salesOnlyInsight(), revoked], owner), { kind: "invalid" });
});

test("inactive and stale rows are unavailable; another tenant's rows are never selected", () => {
  assert.deepEqual(selectAvailableInsightContext([
    salesOnlyInsight({ isActive: false }),
    salesOnlyInsight({ id: "stale", isStale: true }),
  ], owner), { kind: "none" });
  assert.deepEqual(selectAvailableInsightContext([
    salesOnlyInsight({ product: { userId: otherOwner } }),
  ], owner), { kind: "none" });
});

test("selection does not use createdAt to resolve multiple contexts", () => {
  const old = salesOnlyInsight({ id: "old", createdAt: new Date("2020-01-01T00:00:00Z") });
  const newest = salesOnlyInsight({ id: "newest", freq: "W", createdAt: new Date("2030-01-01T00:00:00Z") });
  const forward = selectAvailableInsightContext([old, newest], owner);
  const reverse = selectAvailableInsightContext([newest, old], owner);
  assert.equal(forward.kind, "required");
  assert.deepEqual(forward, reverse);
});

test("GET route scopes rows, applies explicit filters, and returns context choices without date selection", async () => {
  const route = await readFile(new URL("../../app/api/insights/[productId]/route.ts", import.meta.url), "utf8");
  assert.match(route, /parseInsightReaderContext\(request\.nextUrl\.searchParams\)/);
  assert.ok(route.includes('product: { userId: session.user.id, dataset: { type: "SALES", ownerUserId: session.user.id } }'));
  assert.match(route, /isActive:\s*true,\s*isStale:\s*false/);
  assert.ok(route.includes("ownerUserId: session.user.id"));
  assert.ok(route.includes("salesProductId: productId"));
  assert.ok(route.includes('status: "VALIDATED"'));
  assert.ok(route.includes('reviewDataset: { ownerUserId: session.user.id, type: "REVIEW", OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] }'));
  assert.ok(route.includes('salesDataset: { ownerUserId: session.user.id, type: "SALES", OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] }'));
  assert.match(route, /\.\.\.buildInsightReaderWhere\(readerContext\)/);
  assert.ok(route.includes('code: "CONTEXT_REQUIRED"'));
  assert.ok(route.includes("contexts: resolution.contexts"));
  assert.ok(route.includes('productMappingId: insight.scope === "MAPPED_COMBINED" ? insight.productMappingId : null'));
  assert.doesNotMatch(route, /orderBy\s*:\s*\{\s*createdAt\s*:\s*"desc"\s*\}/);
});

test("GET Insight reads snapshot availability from the selected row and separates live Review analytics", async () => {
  const route = await readFile(new URL("../../app/api/insights/[productId]/route.ts", import.meta.url), "utf8");
  assert.match(route, /const sentimentAvailable = insight\.sentimentAvailable === true[\s\S]*: null;/);
  assert.match(route, /buildInsightSentimentView\(insight\)/);
  assert.match(route, /sentiment_available:\s*sentimentAvailable/);
  assert.match(route, /sentiment_score:\s*insight\.sentimentScore/);
  assert.match(route, /sentiment_availability_status:\s*sentimentView\.sentiment_availability_status/);
  assert.match(route, /review_analytics:\s*\{/);
  assert.match(route, /const reviewAnalyticsAvailable =[\s\S]*totalReviews > 0/);
  assert.doesNotMatch(route, /const sentimentAvailable\s*=\s*\n?\s*insight\.scope\s*===/);
});
