import assert from "node:assert/strict";
import test from "node:test";
import { isEligibleProductMappingPair } from "../../lib/product-mapping-policy.mjs";

const owner = "tenant-a";
const review = {
  name: "Mouse Wireless",
  externalProductKey: "sku-001",
  userId: owner,
  datasetId: "review-ds",
  dataset: {
    id: "review-ds",
    ownerUserId: owner,
    type: "REVIEW",
    status: "PROCESSED",
    rowsAccepted: 10,
  },
};
const sales = {
  name: "Mouse Wireless",
  externalProductKey: "sku-001",
  userId: owner,
  datasetId: "sales-ds",
  dataset: {
    id: "sales-ds",
    ownerUserId: owner,
    type: "SALES",
    status: "PROCESSED",
    rowsAccepted: 10,
  },
};

test("processed REVIEW and SALES datasets owned by the session tenant are eligible", () => {
  assert.equal(isEligibleProductMappingPair(review, sales, owner), true);
});

for (const status of ["PROCESSING", "FAILED"]) {
  test(`mapping pair with ${status} Dataset is not eligible`, () => {
    assert.equal(
      isEligibleProductMappingPair(
        review,
        { ...sales, dataset: { ...sales.dataset, status } },
        owner,
      ),
      false,
    );
  });
}

test("cross-tenant ownership and swapped dataset roles are rejected", () => {
  assert.equal(
    isEligibleProductMappingPair(
      review,
      { ...sales, userId: "tenant-b" },
      owner,
    ),
    false,
  );
  assert.equal(
    isEligibleProductMappingPair(
      { ...review, dataset: { ...review.dataset, type: "SALES" } },
      sales,
      owner,
    ),
    false,
  );
  assert.equal(
    isEligibleProductMappingPair(
      review,
      { ...sales, dataset: { ...sales.dataset, type: "REVIEW" } },
      owner,
    ),
    false,
  );
  assert.equal(
    isEligibleProductMappingPair(
      { ...review, datasetId: "other-dataset" },
      sales,
      owner,
    ),
    false,
  );
});

test("PARTIAL datasets with accepted rows are eligible for mapping", () => {
  assert.equal(
    isEligibleProductMappingPair(
      {
        ...review,
        dataset: { ...review.dataset, status: "PARTIAL", rowsAccepted: 3 },
      },
      sales,
      owner,
    ),
    true,
  );
  assert.equal(
    isEligibleProductMappingPair(
      {
        ...review,
        dataset: { ...review.dataset, status: "PARTIAL", rowsAccepted: 0 },
      },
      sales,
      owner,
    ),
    false,
  );
});

test("different canonical product keys are rejected even when names match", async () => {
  assert.equal(
    isEligibleProductMappingPair(
      review,
      { ...sales, externalProductKey: "sku-002" },
      owner,
    ),
    false,
  );
});

test("same canonical product key allows different display names", () => {
  assert.equal(
    isEligibleProductMappingPair(
      review,
      { ...sales, name: "Mouse Wireless Black" },
      owner,
    ),
    true,
  );
});

test("when canonical key is missing, normalized names must match exactly", () => {
  assert.equal(
    isEligibleProductMappingPair(
      { ...review, externalProductKey: null, name: "  Mouse   Wireless " },
      { ...sales, externalProductKey: null, name: "mouse wireless" },
      owner,
    ),
    true,
  );
  assert.equal(
    isEligibleProductMappingPair(
      { ...review, externalProductKey: null },
      { ...sales, externalProductKey: null, name: "Mouse Gaming" },
      owner,
    ),
    false,
  );
});

test("when only one product has a canonical key, normalized names must match", () => {
  // REVIEW tanpa key, SALES memiliki key, nama sama: diterima.
  assert.equal(
    isEligibleProductMappingPair(
      { ...review, externalProductKey: null, name: "  Mouse   Wireless " },
      { ...sales, name: "mouse wireless" },
      owner,
    ),
    true,
  );

  // REVIEW tanpa key, SALES memiliki key, nama berbeda: ditolak.
  assert.equal(
    isEligibleProductMappingPair(
      { ...review, externalProductKey: null },
      { ...sales, name: "Mouse Gaming" },
      owner,
    ),
    false,
  );

  // REVIEW memiliki key, SALES tanpa key, nama sama: diterima.
  assert.equal(
    isEligibleProductMappingPair(
      { ...review, name: "  Mouse   Wireless " },
      { ...sales, externalProductKey: null, name: "mouse wireless" },
      owner,
    ),
    true,
  );

  // REVIEW memiliki key, SALES tanpa key, nama berbeda: ditolak.
  assert.equal(
    isEligibleProductMappingPair(
      review,
      { ...sales, externalProductKey: null, name: "Mouse Gaming" },
      owner,
    ),
    false,
  );
});
