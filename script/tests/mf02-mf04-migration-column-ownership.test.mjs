import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const migrationsRoot = path.join(root, "prisma/migrations");
const mf04MigrationName = "20261207120000_mf04_forecast_generation_contract";
const mf02MigrationName = "20261213060000_mf02_stage_attempt_execution_metadata";
const columns = [
  "actualModelUsed",
  "fallbackOccurred",
  "fallbackReasonCode",
  "actualEffectiveParameters",
];

function readMigration(name) {
  return readFileSync(path.join(migrationsRoot, name, "migration.sql"), "utf8");
}

function stripSqlComments(sql) {
  return sql.replace(/--[^\n\r]*/g, "");
}

function stageAttemptColumnAdds(sql) {
  const adds = [];
  for (const statement of stripSqlComments(sql).split(";")) {
    if (!/ALTER\s+TABLE\s+"DatasetProcessingStageAttempt"/i.test(statement)) {
      continue;
    }
    for (const match of statement.matchAll(
      /ADD\s+COLUMN\s+(IF\s+NOT\s+EXISTS\s+)?"([A-Za-z0-9_]+)"/gi,
    )) {
      adds.push({ column: match[2], ifNotExists: Boolean(match[1]) });
    }
  }
  return adds;
}

test("MF04 runs before MF02 and both stage-attempt migrations are transactional", () => {
  const migrationNames = readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.ok(migrationNames.indexOf(mf04MigrationName) >= 0);
  assert.ok(migrationNames.indexOf(mf02MigrationName) > migrationNames.indexOf(mf04MigrationName));

  for (const name of [mf04MigrationName, mf02MigrationName]) {
    const sql = readMigration(name);
    assert.match(sql, /^\s*--[\s\S]*?\bBEGIN;\s/m);
    assert.match(sql, /\bCOMMIT;\s*$/);
  }
});

test("migration chain never adds the stage-attempt execution metadata columns twice unconditionally", () => {
  const seen = new Map();
  for (const migrationName of readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()) {
    const adds = stageAttemptColumnAdds(readMigration(migrationName));
    for (const { column, ifNotExists } of adds) {
      if (!columns.includes(column)) continue;
      if (seen.has(column)) {
        assert.equal(
          ifNotExists,
          true,
          `${migrationName} must not add "${column}" unconditionally after ${seen.get(column)}`,
        );
      } else {
        seen.set(column, migrationName);
      }
    }
  }

  for (const column of columns) {
    assert.equal(seen.get(column), mf04MigrationName, `${column} must be owned by MF04`);
  }
});

test("MF04 remains the owner of the four columns and their outcome check constraint", () => {
  const mf04 = stripSqlComments(readMigration(mf04MigrationName));
  const mf02 = stripSqlComments(readMigration(mf02MigrationName));

  const mf04Adds = stageAttemptColumnAdds(mf04);
  const mf02Adds = stageAttemptColumnAdds(mf02);
  assert.deepEqual(mf04Adds.map(({ column }) => column), columns);
  assert.deepEqual(mf02Adds.map(({ column }) => column), columns);
  assert.ok(mf04Adds.every(({ ifNotExists }) => ifNotExists));
  assert.ok(mf02Adds.every(({ ifNotExists }) => ifNotExists));

  assert.match(
    mf04,
    /ADD\s+CONSTRAINT\s+"DatasetProcessingStageAttempt_outcome_ck"\s+CHECK\s*\(/i,
  );
  assert.match(mf04, /"fallbackOccurred"\s*=\s*TRUE\s+AND\s+"fallbackReasonCode"\s+IS\s+NOT\s+NULL/);
  assert.match(mf04, /"fallbackOccurred"\s*=\s*FALSE\s+AND\s+"fallbackReasonCode"\s+IS\s+NULL/);
  assert.match(mf04, /jsonb_typeof\("actualEffectiveParameters"\)\s*=\s*'object'/);
  assert.doesNotMatch(mf02, /DatasetProcessingStageAttempt_outcome_ck/i);
  assert.doesNotMatch(
    `${mf04}\n${mf02}`,
    /(?:DROP|ALTER)\s+CONSTRAINT\s+"DatasetProcessingStageAttempt_outcome_ck"/i,
  );
});

test("Prisma schema keeps the optional execution metadata fields nullable", () => {
  const schema = readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");
  const modelMatch = schema.match(/model DatasetProcessingStageAttempt \{([\s\S]*?)\n\}/);
  assert.ok(modelMatch);
  const model = modelMatch[1];

  assert.match(model, /^\s*actualModelUsed\s+String\?\s+@db\.VarChar\(100\)\s*$/m);
  assert.match(model, /^\s*fallbackOccurred\s+Boolean\?\s*$/m);
  assert.match(model, /^\s*fallbackReasonCode\s+String\?\s+@db\.VarChar\(100\)\s*$/m);
  assert.match(model, /^\s*actualEffectiveParameters\s+Json\?\s*$/m);
});
