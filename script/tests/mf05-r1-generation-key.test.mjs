import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const schema = readFileSync("prisma/schema.prisma", "utf8");
const migration = readFileSync(
  "prisma/migrations/20261204123000_mf05_generation_key_expand/migration.sql",
  "utf8",
);
const canonicalWriter = readFileSync(
  "ai-service/app/services/canonical_insight_generator.py",
  "utf8",
);

test("R1 Prisma Insight generationKey is nullable and has no unique attribute", () => {
  const insightModel = schema.match(/model Insight \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(insightModel, "Insight model exists");
  assert.match(insightModel, /^\s*generationKey\s+String\?\s*$/m);
  assert.doesNotMatch(insightModel, /^\s*generationKey\b.*@unique/m);
});

test("R1 migration only adds nullable TEXT generationKey without default or index", () => {
  assert.match(
    migration.trim(),
    /^ALTER TABLE "Insight"\s+ADD COLUMN "generationKey" TEXT;$/,
  );
  assert.doesNotMatch(migration, /DEFAULT|NOT NULL|UNIQUE|CREATE\s+(?:UNIQUE\s+)?INDEX|UPDATE\s+"Insight"/i);
});

test("canonical Insight persistence explicitly supplies its generated key", () => {
  const insert = canonicalWriter.match(/INSERT INTO "Insight" \(([\s\S]*?)\) VALUES \(([\s\S]*?)\)/);
  assert.ok(insert, "canonical Insight INSERT exists");
  assert.match(insert[1], /"generationKey"/);
  assert.match(insert[2], /:generation_key/);
  assert.match(canonicalWriter, /generation_key\s*=\s*build_generation_key\(generation_snapshot\)/);
});
