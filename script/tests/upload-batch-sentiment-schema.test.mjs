import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const migrationsRoot = path.join(root, "prisma/migrations");
const sentimentMigrationName = "20261215120000_mf02_upload_batch_sentiment_summary";
const schema = readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");
const migrationNames = readdirSync(migrationsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

test("DatasetUploadBatch exposes the nullable sentimentSummary JSON field in Prisma", () => {
  const model = schema.match(/model DatasetUploadBatch \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(model, /^\s*sentimentSummary\s+Json\?\s*$/m);
});

test("sentimentSummary migration is ordered after MF02/MF04 and adds one JSONB column", () => {
  assert.ok(migrationNames.includes(sentimentMigrationName));
  assert.ok(
    migrationNames.indexOf(sentimentMigrationName) >
      migrationNames.indexOf("20261213060000_mf02_stage_attempt_execution_metadata"),
  );
  assert.ok(
    migrationNames.indexOf(sentimentMigrationName) >
      migrationNames.indexOf("20261207120000_mf04_forecast_generation_contract"),
  );

  const sql = readFileSync(
    path.join(migrationsRoot, sentimentMigrationName, "migration.sql"),
    "utf8",
  );
  assert.match(sql, /^\s*BEGIN;\s/m);
  assert.match(
    sql,
    /ALTER TABLE "DatasetUploadBatch"\s+ADD COLUMN "sentimentSummary" JSONB;/,
  );
  assert.match(sql, /\bCOMMIT;\s*$/);
  assert.doesNotMatch(sql, /"sentimentSummary" JSONB\s+NOT NULL/i);

  const otherAdds = migrationNames
    .filter((name) => name !== sentimentMigrationName)
    .filter((name) => {
      const migration = readFileSync(
        path.join(migrationsRoot, name, "migration.sql"),
        "utf8",
      );
      return /ADD\s+COLUMN(?:\s+IF\s+NOT\s+EXISTS)?\s+"sentimentSummary"/i.test(
        migration.replace(/--[^\n\r]*/g, ""),
      );
    });
  assert.deepEqual(otherAdds, []);
});

test("upload persistence and route use the same sentimentSummary field contract", () => {
  const persistence = readFileSync(
    path.join(root, "lib/upload-batch-persistence.mjs"),
    "utf8",
  );
  const route = readFileSync(
    path.join(root, "app/api/upload-dataset/route.ts"),
    "utf8",
  );

  assert.match(persistence, /checkpointData\.sentimentSummary\s*=\s*validateBatchSentimentSummary\(/);
  assert.match(route, /sentimentSummary:\s*true/);
  assert.match(route, /sentimentSummary:\s*persistedSentimentSummary/);
});
