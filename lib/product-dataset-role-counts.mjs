/**
 * Preserve the product-list response shape while exposing dataset role and
 * ensuring review/sales counts are only surfaced for their matching role.
 */
/**
 * @param {string} ownerUserId
 * @returns {{
 *   product: import("@prisma/client").Prisma.ProductWhereInput,
 *   review: import("@prisma/client").Prisma.ReviewWhereInput,
 *   sales: import("@prisma/client").Prisma.SalesWhereInput
 * }}
 */
export function buildProductRoleFilters(ownerUserId) {
  return {
    product: {
      userId: ownerUserId,
      dataset: { is: { ownerUserId } },
    },
    review: {
      product: {
        userId: ownerUserId,
        dataset: { is: { ownerUserId, type: "REVIEW" } },
      },
    },
    sales: {
      product: {
        userId: ownerUserId,
        dataset: { is: { ownerUserId, type: "SALES" } },
      },
    },
  };
}

export function applyDatasetRoleCounts(products, reviewCounts, salesCounts) {
  const reviewsByProduct = new Map(
    reviewCounts.map(({ productId, _count }) => [productId, _count._all]),
  );
  const salesByProduct = new Map(
    salesCounts.map(({ productId, _count }) => [productId, _count._all]),
  );

  return products.map(({ dataset, _count, ...product }) => {
    const datasetType = dataset?.type ?? null;

    return {
      ...product,
      datasetType,
      _count: {
        ..._count,
        reviews:
          datasetType === "REVIEW" ? reviewsByProduct.get(product.id) ?? 0 : 0,
        sales:
          datasetType === "SALES" ? salesByProduct.get(product.id) ?? 0 : 0,
      },
    };
  });
}
