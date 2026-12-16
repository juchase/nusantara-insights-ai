const EXTERNAL_PRODUCT_KEY_FIELDS = [
  "externalproductkey",
  "external_product_key",
  "external product key",
  "sku",
  "product_id",
  "product id",
  "productid",
];

const PRODUCT_NAME_FIELDS = [
  "product",
  "productname",
  "product_name",
  "product name",
];

export const DEFAULT_PRODUCT_NAME = "Produk tanpa nama";

// PostgreSQL INTEGER / Prisma Int use a signed 32-bit range.
export const MAX_CSV_RECORDS = 10000;
export const MAX_DATABASE_INT = 2147483647;

export function isValidSalesQuantity(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return false;
  const quantity = Number(text);
  return Number.isSafeInteger(quantity) && quantity >= 0 && quantity <= MAX_DATABASE_INT;
}

export function readExternalProductKey(normalizedRow) {
  for (const field of EXTERNAL_PRODUCT_KEY_FIELDS) {
    const value = normalizedRow?.[field];
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return String(value).trim();
    }
  }
  return null;
}

export function readProductName(normalizedRow) {
  for (const field of PRODUCT_NAME_FIELDS) {
    const value = normalizedRow?.[field];
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return String(value).trim();
    }
  }
  return DEFAULT_PRODUCT_NAME;
}

/**
 * Returns indexes for every row participating in a duplicate Product/date key.
 * productKey must be the exact identity used by the caller for Product creation.
 */
export function findDuplicateSalesRowIndexes(rows) {
  const indexesByKey = new Map();
  rows.forEach(({ productKey, dateKey }, index) => {
    const key = `${productKey}\u0000${dateKey}`;
    const indexes = indexesByKey.get(key) ?? [];
    indexes.push(index);
    indexesByKey.set(key, indexes);
  });

  const duplicates = new Set();
  for (const indexes of indexesByKey.values()) {
    if (indexes.length > 1) indexes.forEach((index) => duplicates.add(index));
  }
  return duplicates;
}
