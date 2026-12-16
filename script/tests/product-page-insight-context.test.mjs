import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  getInsightContextKey,
  resolveDashboardInsightContext,
} from "../../lib/dashboard-insight-context.mjs";

const productId = "sales-product-1";
const dailySales = {
  frequency: "D",
  scope: "SALES_ONLY",
  productMappingId: null,
  healthScore: 62,
  riskLevel: "high",
  dominantIssue: "Penjualan menurun",
  sentimentAvailable: false,
  sentimentAvailabilityStatus: "unavailable",
  sentimentScore: 0,
};
const weeklyMapped = {
  frequency: "W",
  scope: "MAPPED_COMBINED",
  productMappingId: "mapping-2",
  provenance: { reviewDatasetId: "review-dataset-2" },
  healthScore: 88,
  riskLevel: "low",
  dominantIssue: "Pengiriman",
  sentimentAvailable: true,
  sentimentAvailabilityStatus: "available",
  sentimentScore: 0,
};

test("Product without contexts has an explicit empty selection", () => {
  assert.deepEqual(resolveDashboardInsightContext(productId, [], ""), { kind: "none" });
});

test("a single D SALES_ONLY context is automatically selected", () => {
  const result = resolveDashboardInsightContext(productId, [dailySales], "");
  assert.equal(result.kind, "selected");
  assert.equal(result.context.frequency, "D");
  assert.equal(result.context.scope, "SALES_ONLY");
});

test("multiple D/W and SALES_ONLY/MAPPED_COMBINED contexts require an explicit choice", () => {
  const result = resolveDashboardInsightContext(productId, [weeklyMapped, dailySales], "");
  assert.equal(result.kind, "required");
  assert.equal(result.contexts.length, 2);
  assert.deepEqual(result.contexts.map(({ frequency, scope }) => [frequency, scope]), [
    ["D", "SALES_ONLY"],
    ["W", "MAPPED_COMBINED"],
  ]);
});

test("risk, health, and issue all come from the explicitly selected context", () => {
  const contexts = [dailySales, weeklyMapped];
  const selectedKey = getInsightContextKey(productId, weeklyMapped);
  const result = resolveDashboardInsightContext(productId, contexts, selectedKey);
  assert.equal(result.kind, "selected");
  assert.deepEqual(
    [result.context.frequency, result.context.scope, result.context.healthScore, result.context.riskLevel, result.context.dominantIssue],
    ["W", "MAPPED_COMBINED", 88, "low", "Pengiriman"],
  );
  assert.deepEqual(
    [result.context.sentimentAvailable, result.context.sentimentAvailabilityStatus, result.context.sentimentScore],
    [true, "available", 0],
  );
});

test("each selected context preserves its own true, false, or unknown sentiment snapshot", () => {
  for (const [availability, status] of [
    [true, "available"],
    [false, "unavailable"],
    [null, "unknown"],
  ]) {
    const candidate = {
      ...weeklyMapped,
      sentimentAvailable: availability,
      sentimentAvailabilityStatus: status,
      sentimentScore: 0,
    };
    const result = resolveDashboardInsightContext(
      productId,
      [candidate, dailySales],
      getInsightContextKey(productId, candidate),
    );
    assert.equal(result.kind, "selected");
    assert.equal(result.context.sentimentAvailable, availability);
    assert.equal(result.context.sentimentAvailabilityStatus, status);
    assert.equal(result.context.sentimentScore, 0);
  }
});

test("a context removed or invalidated after selection does not fall back", () => {
  const selectedKey = getInsightContextKey(productId, weeklyMapped);
  const result = resolveDashboardInsightContext(productId, [dailySales], selectedKey);
  assert.deepEqual(result, { kind: "invalid" });
});

test("Product page reads contexts and never uses insights array order", async () => {
  const page = await readFile(new URL("../../app/dashboard/products/page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /insights\s*\??\.\s*\[0\]/);
  assert.match(page, /resolveDashboardInsightContext\(/);
  assert.match(page, /product\.contexts\s*\?\?\s*\[\]/);
  assert.match(page, /insightContextLabel\(/);
  assert.match(page, /healthScoreAvailable\s*\?/);
  assert.match(page, /insight\?\.riskLevel/);
  assert.match(page, /insight\?\.dominantIssue/);
  assert.match(page, /insight\.sentimentAvailable === true/);
  assert.match(page, /insight\.sentimentAvailable === false/);
  assert.match(page, /Status belum diketahui/);
  assert.match(page, /insight\.sentimentScore \?\? "—"/);
  assert.match(page, /const insight = resolution\.kind === "selected" \? resolution\.context : null/);
  assert.doesNotMatch(page, /review\.sentiment|analyzedReview|sentimentScore\s*===\s*0/);
  assert.match(page, /resolution\.kind === "invalid"/);
  assert.match(page, /product\.name, product\.category, riskLabel, contextLabel/);
});

test("legacy Product list, counts, search, and inventory columns remain present", async () => {
  const page = await readFile(new URL("../../app/dashboard/products/page.tsx", import.meta.url), "utf8");
  for (const marker of [
    'placeholder="Cari produk..."',
    'label="Total produk"',
    'label="Total ulasan"',
    'label="Sudah dianalisis"',
    'label="Risiko tinggi"',
    "Kategori",
    "Tipe dataset",
    "Ulasan (REVIEW)",
    "Sales (SALES)",
  ]) assert.ok(page.includes(marker), `existing Product feature missing: ${marker}`);
});
