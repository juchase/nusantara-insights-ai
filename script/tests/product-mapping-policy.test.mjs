import assert from "node:assert/strict";
import test from "node:test";
import { isEligibleProductMappingPair } from "../../lib/product-mapping-policy.mjs";

const owner = "tenant-a";
const review = { userId: owner, datasetId: "review-ds", dataset: { id: "review-ds", ownerUserId: owner, type: "REVIEW", status: "PROCESSED" } };
const sales = { userId: owner, datasetId: "sales-ds", dataset: { id: "sales-ds", ownerUserId: owner, type: "SALES", status: "PROCESSED" } };

test("processed REVIEW and SALES datasets owned by the session tenant are eligible", () => {
  assert.equal(isEligibleProductMappingPair(review, sales, owner), true);
});

for (const status of ["PROCESSING", "PARTIAL", "FAILED"]) {
  test(`mapping pair with ${status} Dataset is not eligible`, () => {
    assert.equal(isEligibleProductMappingPair(review, { ...sales, dataset: { ...sales.dataset, status } }, owner), false);
  });
}

test("cross-tenant ownership and swapped dataset roles are rejected", () => {
  assert.equal(isEligibleProductMappingPair(review, { ...sales, userId: "tenant-b" }, owner), false);
  assert.equal(isEligibleProductMappingPair({ ...review, dataset: { ...review.dataset, type: "SALES" } }, sales, owner), false);
  assert.equal(isEligibleProductMappingPair(review, { ...sales, dataset: { ...sales.dataset, type: "REVIEW" } }, owner), false);
  assert.equal(isEligibleProductMappingPair({ ...review, datasetId: "other-dataset" }, sales, owner), false);
});
