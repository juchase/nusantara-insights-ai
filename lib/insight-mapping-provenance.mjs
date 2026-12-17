export function hasValidCombinedInsightProvenance(insight, mapping, ownerUserId) {
  if (!insight || !mapping || !ownerUserId) return false;
  const reviewProduct = mapping.reviewProduct;
  const salesProduct = mapping.salesProduct;
  const reviewDataset = mapping.reviewDataset;
  const salesDataset = mapping.salesDataset;
  const insightValidatedAt = insight.mappingValidatedAt instanceof Date
    ? insight.mappingValidatedAt.getTime()
    : Number.NaN;
  const mappingValidatedAt = mapping.lastValidatedAt instanceof Date
    ? mapping.lastValidatedAt.getTime()
    : Number.NaN;

  return insight.scope === "MAPPED_COMBINED" &&
    insight.isActive === true && insight.isStale === false &&
    insight.productMappingId === mapping.id && mapping.status === "VALIDATED" &&
    typeof mapping.lastValidatedByUserId === "string" && mapping.lastValidatedByUserId.length > 0 &&
    mapping.ownerUserId === ownerUserId &&
    mapping.reviewProductId === insight.mappingReviewProductId &&
    mapping.salesProductId === insight.mappingSalesProductId &&
    mapping.salesProductId === insight.productId &&
    mapping.salesProductId === salesProduct?.id &&
    mapping.reviewProductId === reviewProduct?.id &&
    mapping.version === insight.mappingVersion &&
    Number.isFinite(insightValidatedAt) && insightValidatedAt === mappingValidatedAt &&
    reviewProduct?.userId === ownerUserId && salesProduct?.userId === ownerUserId &&
    reviewProduct?.datasetId === mapping.reviewDatasetId &&
    salesProduct?.datasetId === mapping.salesDatasetId &&
    reviewDataset?.id === mapping.reviewDatasetId &&
    salesDataset?.id === mapping.salesDatasetId &&
    reviewDataset?.ownerUserId === ownerUserId &&
    salesDataset?.ownerUserId === ownerUserId &&
    ["PROCESSED", "PARTIAL"].includes(reviewDataset?.status) &&
    ["PROCESSED", "PARTIAL"].includes(salesDataset?.status) &&
    (reviewDataset?.status !== "PARTIAL" || reviewDataset.rowsAccepted > 0) &&
    (salesDataset?.status !== "PARTIAL" || salesDataset.rowsAccepted > 0) &&
    reviewDataset?.type === "REVIEW" && salesDataset?.type === "SALES";
}

export function resolveInsightReviewProduct(insight, mapping, ownerUserId) {
  if (insight?.scope === "SALES_ONLY" && insight.isActive === true && insight.isStale === false) {
    return { allowed: true, reviewProductId: null };
  }
  if (insight?.scope === "MAPPED_COMBINED" && hasValidCombinedInsightProvenance(insight, mapping, ownerUserId)) {
    return { allowed: true, reviewProductId: insight.mappingReviewProductId };
  }
  return { allowed: false, reviewProductId: null };
}
