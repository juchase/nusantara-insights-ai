/**
 * Acquires the same PostgreSQL transaction advisory locks used by the
 * SQLAlchemy Keyword Summary processor. Call inside the transaction that
 * changes Product name or Review input.
 */
export async function lockKeywordSummaryProducts(tx, productIds) {
  if (!Array.isArray(productIds)) throw new TypeError("productIds must be an array");
  const orderedIds = [...new Set(productIds)].sort();
  if (orderedIds.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new TypeError("productIds must contain non-empty strings");
  }

  for (const productId of orderedIds) {
    await tx.$queryRaw`
      WITH acquired AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtextextended(${productId}, 9102))
      )
      SELECT TRUE AS "locked" FROM acquired
    `;
  }
  return orderedIds;
}
