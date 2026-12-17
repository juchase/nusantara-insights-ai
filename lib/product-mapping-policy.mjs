function normalizeProductName(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").trim().toLocaleLowerCase("id-ID").replace(/\s+/g, " ")
    : "";
}

export function hasMatchingProductIdentity(reviewProduct, salesProduct) {
  if (!reviewProduct || !salesProduct) return false;
  const reviewKey = typeof reviewProduct.externalProductKey === "string" ? reviewProduct.externalProductKey.trim() : "";
  const salesKey = typeof salesProduct.externalProductKey === "string" ? salesProduct.externalProductKey.trim() : "";

  // Prefer canonical source identifiers when both datasets provide them.
  if (reviewKey && salesKey) return reviewKey === salesKey;

  // If either source lacks an identifier, require an exact normalized name.
  const reviewName = normalizeProductName(reviewProduct.name);
  const salesName = normalizeProductName(salesProduct.name);
  return Boolean(reviewName && salesName && reviewName === salesName);
}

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
    ["PROCESSED", "PARTIAL"].includes(reviewProduct.dataset?.status) &&
    ["PROCESSED", "PARTIAL"].includes(salesProduct.dataset?.status) &&
    (reviewProduct.dataset?.status !== "PARTIAL" || reviewProduct.dataset?.rowsAccepted > 0) &&
    (salesProduct.dataset?.status !== "PARTIAL" || salesProduct.dataset?.rowsAccepted > 0) &&
    hasMatchingProductIdentity(reviewProduct, salesProduct)
  );
}
