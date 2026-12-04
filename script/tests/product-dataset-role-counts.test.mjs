import assert from "node:assert/strict";
import test from "node:test";

import {
  applyDatasetRoleCounts,
  buildProductRoleFilters,
} from "../../lib/product-dataset-role-counts.mjs";

const product = (id, name, type) => ({
  id,
  name,
  category: "Perangkat",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  dataset: type ? { type } : null,
  _count: { predictions: 2 },
  insights: [],
});

const grouped = (productId, count) => ({ productId, _count: { _all: count } });

test("database filters bind products and counts to the session owner and role", () => {
  const filters = buildProductRoleFilters("tenant-a");

  assert.deepEqual(filters.product, {
    userId: "tenant-a",
    dataset: { is: { ownerUserId: "tenant-a" } },
  });
  assert.deepEqual(filters.review, {
    product: {
      userId: "tenant-a",
      dataset: { is: { ownerUserId: "tenant-a", type: "REVIEW" } },
    },
  });
  assert.deepEqual(filters.sales, {
    product: {
      userId: "tenant-a",
      dataset: { is: { ownerUserId: "tenant-a", type: "SALES" } },
    },
  });
});

test("role counts stay scoped by Product ID even when names match", () => {
  const result = applyDatasetRoleCounts(
    [
      product("review-1", "Produk sama", "REVIEW"),
      product("sales-1", "Produk sama", "SALES"),
    ],
    [grouped("review-1", 12), grouped("sales-1", 99)],
    [grouped("sales-1", 7), grouped("review-1", 88)],
  );

  assert.equal(result[0].datasetType, "REVIEW");
  assert.deepEqual(result[0]._count, { predictions: 2, reviews: 12, sales: 0 });
  assert.equal(result[1].datasetType, "SALES");
  assert.deepEqual(result[1]._count, { predictions: 2, reviews: 0, sales: 7 });
});

test("legacy or missing Dataset role exposes neither Review nor Sales counts", () => {
  const result = applyDatasetRoleCounts(
    [
      product("legacy-1", "Produk lama", "LEGACY_UNCLASSIFIED"),
      product("no-dataset", "Tanpa dataset", null),
    ],
    [grouped("legacy-1", 5), grouped("no-dataset", 3)],
    [grouped("legacy-1", 6), grouped("no-dataset", 4)],
  );

  assert.equal(result[0].datasetType, "LEGACY_UNCLASSIFIED");
  assert.deepEqual(result[0]._count, { predictions: 2, reviews: 0, sales: 0 });
  assert.equal(result[1].datasetType, null);
  assert.deepEqual(result[1]._count, { predictions: 2, reviews: 0, sales: 0 });
});
