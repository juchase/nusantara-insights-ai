import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { aggregateWeeklySales, weekStartingMonday } from "../../lib/weekly-sales.mjs";

const fixture = JSON.parse(await readFile(new URL("./fixtures/iso-week-sales.json", import.meta.url), "utf8"));

test("labels Sunday and Monday sales with the ISO week Monday", () => {
  assert.equal(weekStartingMonday("2024-12-29"), "2024-12-23");
  assert.equal(weekStartingMonday("2024-12-30"), "2024-12-30");
  assert.equal(weekStartingMonday("2025-01-05"), "2024-12-30");
  assert.equal(weekStartingMonday("2025-01-06"), "2025-01-06");
});

test("dashboard weekly actuals use Monday-start ISO periods across gaps", () => {
  assert.deepEqual(aggregateWeeklySales(fixture.sales), fixture.weekly);
});
