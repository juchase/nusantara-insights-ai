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

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parse an explicit YYYY-MM-DD date-only value as a UTC calendar date.
 * Rejects unpadded, timezone-bearing, or otherwise ambiguous input.
 * @param {unknown} value
 * @returns {Date | null}
 */
export function parseDataThroughDate(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  const match = DATE_ONLY_PATTERN.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

export function formatUtcDateOnly(value) {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.getTime !== "function" ||
    typeof value.getUTCFullYear !== "function"
  ) {
    return null;
  }
  if (!Number.isFinite(value.getTime())) return null;
  return new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate(),
  )).toISOString().slice(0, 10);
}

function toUtcDateOnly(value) {
  if (
    value &&
    typeof value === "object" &&
    typeof value.getTime === "function" &&
    typeof value.getUTCFullYear === "function"
  ) {
    if (!Number.isFinite(value.getTime())) return null;
    return new Date(Date.UTC(
      value.getUTCFullYear(),
      value.getUTCMonth(),
      value.getUTCDate(),
    ));
  }
  if (typeof value === "string") return parseDataThroughDate(value);
  return null;
}

/**
 * Validate optional dataset coverage watermark for SALES uploads.
 * Future dates require explicit historical-import authorization.
 * @param {{
 *   value?: unknown,
 *   latestTransactionDate?: Date | string | null,
 *   now?: Date,
 *   historicalAuthorized?: boolean,
 * }} params
 */
export function validateDataThroughDate({
  value,
  latestTransactionDate = null,
  now = new Date(),
  historicalAuthorized = false,
}) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return {
      ok: true,
      date: null,
      dateString: null,
      historical: false,
    };
  }

  const parsed = typeof value === "string" ? parseDataThroughDate(value) : null;
  if (!parsed) {
    return {
      ok: false,
      code: "DATA_THROUGH_DATE_INVALID",
      error: "dataThroughDate harus berupa tanggal valid dengan format YYYY-MM-DD.",
    };
  }

  const latest = toUtcDateOnly(latestTransactionDate);
  if (latest && parsed.getTime() < latest.getTime()) {
    return {
      ok: false,
      code: "DATA_THROUGH_DATE_BEFORE_LATEST_TRANSACTION",
      error: "dataThroughDate tidak boleh lebih awal dari tanggal transaksi terakhir yang valid.",
    };
  }

  const today = toUtcDateOnly(now);
  const isFuture = Boolean(today && parsed.getTime() > today.getTime());
  if (isFuture && !historicalAuthorized) {
    return {
      ok: false,
      code: "HISTORICAL_IMPORT_UNAUTHORIZED",
      error: "dataThroughDate melebihi tanggal hari ini dan memerlukan otorisasi import historis.",
      status: 403,
    };
  }

  return {
    ok: true,
    date: parsed,
    dateString: formatUtcDateOnly(parsed),
    historical: isFuture,
  };
}

/**
 * Compare persisted and requested dataset watermarks as date-only UTC values.
 * @param {unknown} existing
 * @param {unknown} requested
 * @returns {boolean}
 */
export function dataThroughDateMatches(existing, requested) {
  const normalize = (value) => {
    if (value === undefined || value === null || value === "") return null;
    const parsed = toUtcDateOnly(value);
    return parsed ? parsed.getTime() : null;
  };
  const left = normalize(existing);
  const right = normalize(requested);
  if (left === null || right === null) return left === right;
  return left === right;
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
