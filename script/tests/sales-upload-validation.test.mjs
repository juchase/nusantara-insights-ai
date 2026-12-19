import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PRODUCT_NAME,
  dataThroughDateMatches,
  isValidSalesQuantity,
  MAX_CSV_RECORDS,
  MAX_DATABASE_INT,
  findDuplicateSalesRowIndexes,
  parseDataThroughDate,
  readExternalProductKey,
  readProductName,
  validateDataThroughDate,
} from "../../lib/sales-upload-validation.mjs";

const uploadRouteSource = readFileSync(
  fileURLToPath(
    new URL("../../app/api/upload-dataset/route.ts", import.meta.url),
  ),
  "utf8",
);

function classifySalesRows(rows) {
  const duplicateIndexes = findDuplicateSalesRowIndexes(rows.map((row, index) => ({
    productKey: row.productKey === null ? `row:${index}` : `external:${row.productKey}`,
    dateKey: row.dateValid ? row.dateKey : `invalid:${index}`,
  })));
  const accepted = rows.filter((row, index) =>
    row.dateValid && !duplicateIndexes.has(index) && isValidSalesQuantity(row.quantity),
  );
  return {
    accepted,
    duplicateIndexes,
    rejectedCount: rows.length - accepted.length,
  };
}

test("all rows with the same external Product key and date are rejected", () => {
  const duplicates = findDuplicateSalesRowIndexes([
    { productKey: "sku-1", dateKey: "2026-11-30" },
    { productKey: "sku-1", dateKey: "2026-11-30" },
    { productKey: "sku-1", dateKey: "2026-12-01" },
  ]);
  assert.deepEqual([...duplicates], [0, 1]);
});

test("duplicate SALES rows are detected before quantity validity filtering", () => {
  const cases = [
    {
      name: "both quantities valid",
      rows: [
        { productKey: "sku-1", dateKey: "2026-11-30", dateValid: true, quantity: "4" },
        { productKey: "sku-1", dateKey: "2026-11-30", dateValid: true, quantity: "8" },
      ],
      accepted: 0,
      rejected: 2,
      duplicateRows: [0, 1],
    },
    {
      name: "one quantity invalid",
      rows: [
        { productKey: "sku-1", dateKey: "2026-11-30", dateValid: true, quantity: "4" },
        { productKey: "sku-1", dateKey: "2026-11-30", dateValid: true, quantity: "invalid" },
      ],
      accepted: 0,
      rejected: 2,
      duplicateRows: [0, 1],
    },
  ];
  for (const scenario of cases) {
    const result = classifySalesRows(scenario.rows);
    assert.equal(result.accepted.length, scenario.accepted, scenario.name);
    assert.equal(result.rejectedCount, scenario.rejected, scenario.name);
    assert.deepEqual([...result.duplicateIndexes], scenario.duplicateRows, scenario.name);
    assert.equal(result.accepted.length + result.rejectedCount, scenario.rows.length, scenario.name);
  }
});

test("different Product keys or dates remain distinct, and keyless rows keep row identity", () => {
  const rows = [
    { productKey: "sku-1", dateKey: "2026-11-30", dateValid: true, quantity: "2" },
    { productKey: "sku-2", dateKey: "2026-11-30", dateValid: true, quantity: "3" },
    { productKey: "sku-1", dateKey: "2026-12-01", dateValid: true, quantity: "4" },
    { productKey: null, dateKey: "2026-11-30", dateValid: true, quantity: "5" },
    { productKey: null, dateKey: "2026-11-30", dateValid: true, quantity: "6" },
  ];
  const result = classifySalesRows(rows);
  assert.equal(result.duplicateIndexes.size, 0);
  assert.equal(result.accepted.length, 5);
  assert.equal(result.rejectedCount, 0);
  assert.equal(result.accepted.length + result.rejectedCount, rows.length);
});

test("invalid dates are not treated as valid duplicate identities", () => {
  const rows = [
    { productKey: "sku-1", dateKey: null, dateValid: false, quantity: "2" },
    { productKey: "sku-1", dateKey: null, dateValid: false, quantity: "3" },
  ];
  const result = classifySalesRows(rows);
  assert.equal(result.duplicateIndexes.size, 0);
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejectedCount, 2);
});

test("upload route detects SALES duplicates from parsedRows before filtering valid rows", () => {
  const duplicateDetection = uploadRouteSource.indexOf("findDuplicateSalesRowIndexes(");
  const duplicateSourceRows = uploadRouteSource.indexOf("parsedRows.map((item, index)", duplicateDetection);
  const filtering = uploadRouteSource.indexOf("const data = parsedRows.flatMap");
  assert.notEqual(duplicateDetection, -1);
  assert.notEqual(duplicateSourceRows, -1);
  assert.notEqual(filtering, -1);
  assert.ok(duplicateDetection < duplicateSourceRows && duplicateSourceRows < filtering,
    "duplicate detection must use all parsedRows before date/quantity filters");
  assert.match(uploadRouteSource, /if \(duplicateSalesRowIndexes\.has\(index\)\) return \[\];/);
  assert.match(uploadRouteSource, /duplicateSalesRows = \[\.\.\.duplicateSalesRowIndexes\][\s\S]*?map\(\(index\) => index \+ 2\)/);
  assert.match(uploadRouteSource, /const initiallyRejected = parsedRows\.length - data\.length/);
  assert.match(uploadRouteSource, /const preRejectedCount = parsedRows\.length - data\.length/);
});

test("different Product identities or dates do not conflict", () => {
  const duplicates = findDuplicateSalesRowIndexes([
    { productKey: "sku-1", dateKey: "2026-11-30" },
    { productKey: "sku-2", dateKey: "2026-11-30" },
    { productKey: "sku-1", dateKey: "2026-12-01" },
  ]);
  assert.equal(duplicates.size, 0);
});

test("a row without an external key has a caller-provided row identity", () => {
  const normalized = { sku: "  SKU-9 " };
  assert.equal(readExternalProductKey(normalized), "SKU-9");
  assert.equal(readExternalProductKey({}), null);
});

test("REVIEW CSV contract maps product and productId without changing SALES parsing", () => {
  const normalized = {
    product: "  Kopi Arabika  ",
    productid: "  SKU-123  ",
    date: "2026-12-01",
    reviewtext: "Enak",
    rating: "5",
  };
  assert.equal(readProductName(normalized), "Kopi Arabika");
  assert.equal(readExternalProductKey(normalized), "SKU-123");
  assert.equal(readProductName({ productname: "Teh Herbal" }), "Teh Herbal");
  assert.equal(readProductName({ product_name: "Madu Hutan" }), "Madu Hutan");
  assert.equal(readProductName({}), DEFAULT_PRODUCT_NAME);
  assert.equal(DEFAULT_PRODUCT_NAME, "Produk tanpa nama");

  const salesRow = {
    product: "Kopi Arabika",
    productid: "SKU-123",
    date: "2026-12-01",
    quantity: "12",
  };
  assert.equal(readProductName(salesRow), "Kopi Arabika");
  assert.equal(readExternalProductKey(salesRow), "SKU-123");
  assert.equal(isValidSalesQuantity(salesRow.quantity), true);
  assert.match(uploadRouteSource, /readProductName\(normalized\)/);
  assert.match(uploadRouteSource, /readExternalProductKey\(normalized\)/);
});

test("dataThroughDate is optional, strict YYYY-MM-DD, and compared as UTC date-only", () => {
  const now = new Date("2026-12-19T23:00:00.000+07:00");
  assert.deepEqual(
    validateDataThroughDate({ value: null, now }),
    { ok: true, date: null, dateString: null, historical: false },
  );
  assert.deepEqual(
    validateDataThroughDate({ value: "", now }),
    { ok: true, date: null, dateString: null, historical: false },
  );
  for (const invalid of ["2026-12-1", "19/12/2026", "2026-02-30", "2026-12-19T00:00:00Z"]) {
    const result = validateDataThroughDate({ value: invalid, now });
    assert.equal(result.ok, false, invalid);
    assert.equal(result.code, "DATA_THROUGH_DATE_INVALID", invalid);
    assert.equal(parseDataThroughDate(invalid), null, invalid);
  }
  const valid = validateDataThroughDate({
    value: "2026-12-18",
    latestTransactionDate: new Date("2026-12-18T00:00:00.000Z"),
    now,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.dateString, "2026-12-18");
  assert.equal(valid.historical, false);
  const todayOperational = validateDataThroughDate({
    value: "2026-12-19",
    latestTransactionDate: new Date("2026-12-18T00:00:00.000Z"),
    now,
    historicalAuthorized: false,
  });
  assert.equal(todayOperational.ok, true);
  assert.equal(todayOperational.historical, false);
  const beforeLatest = validateDataThroughDate({
    value: "2026-12-17",
    latestTransactionDate: new Date("2026-12-18T00:00:00.000Z"),
    now,
  });
  assert.equal(beforeLatest.ok, false);
  assert.equal(beforeLatest.code, "DATA_THROUGH_DATE_BEFORE_LATEST_TRANSACTION");
});

test("future dataThroughDate requires explicit historical authorization", () => {
  const now = new Date("2026-12-19T00:00:00.000Z");
  const unauthorized = validateDataThroughDate({
    value: "2026-12-20",
    latestTransactionDate: new Date("2026-12-18T00:00:00.000Z"),
    now,
    historicalAuthorized: false,
  });
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.code, "HISTORICAL_IMPORT_UNAUTHORIZED");
  assert.equal(unauthorized.status, 403);
  const authorized = validateDataThroughDate({
    value: "2026-12-20",
    latestTransactionDate: new Date("2026-12-18T00:00:00.000Z"),
    now,
    historicalAuthorized: true,
  });
  assert.equal(authorized.ok, true);
  assert.equal(authorized.historical, true);
  assert.equal(authorized.dateString, "2026-12-20");
});

test("retry watermark comparison treats NULL and non-NULL as different and same dates as equal", () => {
  assert.equal(dataThroughDateMatches(null, null), true);
  assert.equal(dataThroughDateMatches(undefined, null), true);
  assert.equal(dataThroughDateMatches("2026-12-18", null), false);
  assert.equal(dataThroughDateMatches(new Date("2026-12-18T00:00:00.000Z"), "2026-12-18"), true);
  assert.equal(dataThroughDateMatches("2026-12-18", "2026-12-19"), false);
});

test("sales quantities fit the signed database integer range and CSV row cap is explicit", () => {
  assert.equal(isValidSalesQuantity("0"), true);
  assert.equal(isValidSalesQuantity(String(MAX_DATABASE_INT)), true);
  assert.equal(isValidSalesQuantity(String(MAX_DATABASE_INT + 1)), false);
  assert.equal(isValidSalesQuantity("-1"), false);
  assert.equal(isValidSalesQuantity("1.5"), false);
  assert.equal(isValidSalesQuantity("1e2"), false);
  assert.equal(isValidSalesQuantity(""), false);
  assert.equal(MAX_CSV_RECORDS, 10000);
  assert.match(uploadRouteSource, /parsedRows\.length\s*>\s*MAX_CSV_RECORDS/);
  const filteringStart = uploadRouteSource.indexOf("const data = parsedRows.flatMap");
  const filteringEnd = uploadRouteSource.indexOf("const initiallyRejected", filteringStart);
  assert.notEqual(filteringStart, -1);
  assert.notEqual(filteringEnd, -1);
  const filteringBlock = uploadRouteSource.slice(filteringStart, filteringEnd);
  assert.match(
    filteringBlock,
    /const sales = row\.sales \?\? row\.quantity;\s*if \(!isValidSalesQuantity\(sales\)\) return \[\];/,
  );
  assert.match(
    filteringBlock,
    /if \(duplicateSalesRowIndexes\.has\(index\)\) return \[\];[\s\S]*?isValidSalesQuantity\(sales\)/,
  );
});
