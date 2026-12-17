import assert from "node:assert/strict";
import test from "node:test";
import { hasValidCombinedInsightProvenance, resolveInsightReviewProduct } from "../../lib/insight-mapping-provenance.mjs";

const owner = "tenant-a";
const validatedAt = new Date("2026-11-30T10:00:00.123Z");
const base = {
  insight: {
    scope: "MAPPED_COMBINED", isActive: true, isStale: false,
    productId: "sales-p", productMappingId: "mapping-1", mappingVersion: 4,
    mappingValidatedAt: validatedAt, mappingReviewProductId: "review-p",
    mappingSalesProductId: "sales-p",
  },
  mapping: {
    id: "mapping-1", ownerUserId: owner, status: "VALIDATED", version: 4,
    lastValidatedAt: validatedAt, lastValidatedByUserId: owner,
    reviewDatasetId: "review-d", salesDatasetId: "sales-d",
    reviewProductId: "review-p", salesProductId: "sales-p",
    reviewDataset: { id: "review-d", ownerUserId: owner, type: "REVIEW", status: "PROCESSED" },
    salesDataset: { id: "sales-d", ownerUserId: owner, type: "SALES", status: "PROCESSED" },
    reviewProduct: { id: "review-p", userId: owner, datasetId: "review-d" },
    salesProduct: { id: "sales-p", userId: owner, datasetId: "sales-d" },
  },
};

test("validated mapping dengan snapshot lengkap dan cocok boleh disajikan", () => {
  assert.equal(hasValidCombinedInsightProvenance(base.insight, base.mapping, owner), true);
});

for (const status of ["PENDING", "REVOKED", "REJECTED"]) {
  test(`mapping ${status} ditolak`, () => {
    assert.equal(hasValidCombinedInsightProvenance(base.insight, { ...base.mapping, status }, owner), false);
  });
}

const mutations = [
  ["mapping ID berbeda", (i) => ({ ...i, productMappingId: "other" })],
  ["Review Product ID berbeda", (i) => ({ ...i, mappingReviewProductId: "other" })],
  ["Sales Product ID berbeda", (i) => ({ ...i, mappingSalesProductId: "other" })],
  ["mapping version berbeda", (i) => ({ ...i, mappingVersion: 3 })],
  ["validatedAt berbeda", (i) => ({ ...i, mappingValidatedAt: new Date(validatedAt.getTime() + 1) })],
  ["Insight stale", (i) => ({ ...i, isStale: true })],
  ["Insight inactive", (i) => ({ ...i, isActive: false })],
];
for (const [label, mutate] of mutations) {
  test(`${label} ditolak`, () => {
    assert.equal(hasValidCombinedInsightProvenance(mutate(base.insight), base.mapping, owner), false);
  });
}

test("owner, dataset type, dan dataset/product relation yang tidak cocok ditolak", () => {
  assert.equal(hasValidCombinedInsightProvenance(base.insight, { ...base.mapping, ownerUserId: "tenant-b" }, owner), false);
  assert.equal(hasValidCombinedInsightProvenance(base.insight, { ...base.mapping, reviewDataset: { ...base.mapping.reviewDataset, type: "SALES" } }, owner), false);
  assert.equal(hasValidCombinedInsightProvenance(base.insight, { ...base.mapping, salesProduct: { ...base.mapping.salesProduct, userId: "tenant-b" } }, owner), false);
  assert.equal(hasValidCombinedInsightProvenance(base.insight, { ...base.mapping, reviewProduct: { ...base.mapping.reviewProduct, datasetId: "other" } }, owner), false);
});

test("tanggal NULL atau tanpa nilai valid ditolak", () => {
  assert.equal(hasValidCombinedInsightProvenance({ ...base.insight, mappingValidatedAt: null }, base.mapping, owner), false);
  assert.equal(hasValidCombinedInsightProvenance(base.insight, { ...base.mapping, lastValidatedAt: null }, owner), false);
});

test("mapping tanpa validator atau dataset yang belum PROCESSED ditolak", () => {
  assert.equal(hasValidCombinedInsightProvenance(
    base.insight,
    { ...base.mapping, lastValidatedByUserId: null },
    owner,
  ), false);
  assert.equal(hasValidCombinedInsightProvenance(
    base.insight,
    { ...base.mapping, reviewDataset: { ...base.mapping.reviewDataset, status: "PROCESSING" } },
    owner,
  ), false);
  assert.equal(hasValidCombinedInsightProvenance(
    base.insight,
    { ...base.mapping, salesDataset: { ...base.mapping.salesDataset, status: "FAILED" } },
    owner,
  ), false);
});

test("scope LEGACY_UNVERIFIED tidak dianggap combined tervalidasi", () => {
  assert.equal(hasValidCombinedInsightProvenance({ ...base.insight, scope: "LEGACY_UNVERIFIED" }, base.mapping, owner), false);
  assert.deepEqual(resolveInsightReviewProduct({ ...base.insight, scope: "LEGACY_UNVERIFIED" }, base.mapping, owner), { allowed: false, reviewProductId: null });
});

test("SALES_ONLY tetap boleh disajikan tanpa ProductMapping", () => {
  assert.deepEqual(resolveInsightReviewProduct({ scope: "SALES_ONLY", isActive: true, isStale: false }, null, owner), {
    allowed: true,
    reviewProductId: null,
  });
});

test("snapshot SALES_ONLY tidak membaca Review meski mapping tervalidasi muncul kemudian", () => {
  assert.deepEqual(
    resolveInsightReviewProduct({ scope: "SALES_ONLY", isActive: true, isStale: false }, base.mapping, owner),
    { allowed: true, reviewProductId: null },
  );
});

test("Insight mapped provenance accepts PARTIAL datasets only when rows were accepted", () => {
  const partialMapping = {
    ...base.mapping,
    reviewDataset: { ...base.mapping.reviewDataset, status: "PARTIAL", rowsAccepted: 5 },
    salesDataset: { ...base.mapping.salesDataset, status: "PARTIAL", rowsAccepted: 2 },
  };
  assert.equal(hasValidCombinedInsightProvenance(base.insight, partialMapping, owner), true);
  assert.equal(hasValidCombinedInsightProvenance(base.insight, {
    ...partialMapping,
    reviewDataset: { ...partialMapping.reviewDataset, rowsAccepted: 0 },
  }, owner), false);
});
