import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const migrationPath = path.join(
  root,
  "prisma/migrations/20261204124000_mf04_prediction_frequency_enum/migration.sql",
);
const migration = readFileSync(migrationPath, "utf8");
const schema = readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");
const historicalFrequencyMigration = readFileSync(
  path.join(root, "prisma/migrations/20261125215604_add_prediction_frequency/migration.sql"),
  "utf8",
);

test("MF04 migration is transactional and uses a standard unique index", () => {
  assert.match(migration, /^--[\s\S]*?\nBEGIN;\s/);
  assert.match(migration, /\nCOMMIT;\s*$/);
  assert.doesNotMatch(migration, /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY/i);
  assert.match(migration, /LOCK TABLE[\s\S]*ACCESS EXCLUSIVE MODE/);
  assert.match(migration, /CREATE UNIQUE INDEX[\s\S]*Prediction_product_freq_date_key/);
  assert.match(schema, /@@unique\(\[productId, freq, predictionDate\], map: "Prediction_product_freq_date_key"\)/);
});

test("MF04 preflight fails closed for column, enum, index, values, and duplicate drift", () => {
  for (const expected of [
    "table %.Prediction is missing",
    "Prediction.% is missing",
    "Prediction.freq must be TEXT NOT NULL DEFAULT D",
    "ForecastFrequency labels/order differ from D, W",
    "historical frequency index definition drifted",
    "unexpected additional Prediction index references freq",
    "NULL or non-D/W frequency rows",
    "duplicate product/frequency/date groups",
  ]) {
    assert.ok(migration.includes(expected), `missing fail-closed preflight: ${expected}`);
  }
  assert.match(migration, /Prediction_productId_freq_predictionDate_idx/);
  assert.match(migration, /indisunique[\s\S]*indisvalid[\s\S]*indisready/);
  assert.match(migration, /old_index_columns IS DISTINCT FROM ARRAY\['productId', 'freq', 'predictionDate'\]/);
  assert.match(migration, /unnest\(i\.indkey\)[\s\S]*index_key\.position_number <= i\.indnatts[\s\S]*a\.attname = 'freq'/);
});

test("historical and final indexes validate full catalog metadata", () => {
  for (const fragment of [
    "am.amname",
    "i.indnkeyatts",
    "i.indnatts",
    "i.indisunique",
    "i.indpred IS NOT NULL",
    "i.indexprs IS NOT NULL",
    "i.indisvalid",
    "i.indisready",
    "pg_opclass",
    "opc.opcdefault",
    "i.indcollation",
    "a.attcollation",
    "i.indoption",
    "ARRAY[0, 0, 0]::SMALLINT[]",
  ]) {
    assert.ok(migration.includes(fragment), `missing index catalog contract: ${fragment}`);
  }
  assert.match(historicalFrequencyMigration, /CREATE INDEX "Prediction_productId_freq_predictionDate_idx" ON "Prediction"\("productId", "freq", "predictionDate"\)/);
  assert.match(migration, /old_index_opclasses IS DISTINCT FROM old_index_expected_opclasses/);
  assert.match(migration, /old_index_collations IS DISTINCT FROM old_index_expected_collations/);
  assert.match(migration, /target_index_opclasses IS DISTINCT FROM target_index_expected_opclasses/);
  assert.match(migration, /target_index_collations IS DISTINCT FROM target_index_expected_collations/);
});

test("MF04 conversion preserves D/W contract and verifies final enum/default/index", () => {
  assert.match(migration, /CREATE TYPE %I\.%I AS ENUM \(%L, %L\)/);
  assert.match(migration, /'D', 'W'/);
  assert.match(migration, /ALTER COLUMN %I DROP DEFAULT/);
  assert.match(migration, /TYPE %I\.%I USING %I::%I\.%I/);
  assert.match(migration, /SET DEFAULT %L::%I\.%I/);
  assert.match(migration, /ALTER COLUMN %I SET NOT NULL/);
  assert.match(migration, /MF-04 final verification failed/);
  assert.match(migration, /target_index_columns IS DISTINCT FROM ARRAY\['productId', 'freq', 'predictionDate'\]/);
  assert.match(historicalFrequencyMigration, /"freq" TEXT NOT NULL DEFAULT 'D'/);
  assert.match(historicalFrequencyMigration, /CREATE INDEX "Prediction_productId_freq_predictionDate_idx"/);
});

test("MF04 migration does not modify Prediction business rows", () => {
  assert.doesNotMatch(migration, /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\s+"Prediction"\b/i);
  assert.doesNotMatch(migration, /\b(?:UPDATE|DELETE\s+FROM|TRUNCATE)\s+"Prediction"\b/i);
});
