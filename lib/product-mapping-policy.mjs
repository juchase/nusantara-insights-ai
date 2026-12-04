export function isEligibleProductMappingPair(reviewProduct, salesProduct, ownerUserId) {
  return Boolean(
    reviewProduct && salesProduct && ownerUserId &&
    reviewProduct.userId === ownerUserId &&
    salesProduct.userId === ownerUserId &&
    reviewProduct.datasetId && salesProduct.datasetId &&
    reviewProduct.dataset?.id === reviewProduct.datasetId &&
    salesProduct.dataset?.id === salesProduct.datasetId &&
    reviewProduct.dataset?.ownerUserId === ownerUserId &&
    salesProduct.dataset?.ownerUserId === ownerUserId &&
    reviewProduct.dataset?.type === "REVIEW" &&
    salesProduct.dataset?.type === "SALES" &&
    reviewProduct.dataset?.status === "PROCESSED" &&
    salesProduct.dataset?.status === "PROCESSED"
  );
}
