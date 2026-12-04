"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  migrationFunctionBody,
  migrationFunctionBodies,
  constraintSignatureMatches,
  migrationChecksum,
  migrationChecksumCandidates,
  migrationChecksumMatches,
  normalizeMigrationLineEndings,
  CORE_UNIQUE_CONSTRAINT_EXPECTATIONS,
} = require("../../mf02-preflight-readonly.cjs");

const root = path.resolve(__dirname, "..", "..");
const migrationPath = path.join(
  root,
  "prisma",
  "migrations",
  "20261129153000_mf02_datasets_mappings",
  "migration.sql",
);
const migration = fs.readFileSync(migrationPath, "utf8");
const preflightSource = fs.readFileSync(
  require.resolve("../../mf02-preflight-readonly.cjs"),
  "utf8",
);

test("migration function extraction uses migration source then function name", () => {
  const body = migrationFunctionBody(
    migration,
    "mf02_validate_product_child_dataset_type",
  );
  assert.equal(typeof body, "string");
  assert.match(body, /Dataset/);
  const bodies = migrationFunctionBodies(
    migration,
    "",
    "mf02_validate_product_child_dataset_type",
  );
  assert.equal(bodies.core, body);
  assert.equal(bodies.drift, null);
});

test("constraint semantic comparison accepts equivalent JSON text and array representations", () => {
  const expected = {
    table: "Product",
    type: "u",
    columns: ["id", "datasetId", "userId"],
    referencedTable: null,
    referencedColumns: [],
    updateAction: null,
    deleteAction: null,
  };
  assert.equal(
    constraintSignatureMatches(
      {
        table_name: "Product",
        contype: "u",
        columns_json: '["id","datasetId","userId"]',
        referenced_table: null,
        referenced_columns_json: "[]",
        update_action: null,
        delete_action: null,
      },
      expected,
    ),
    true,
  );
  assert.equal(
    constraintSignatureMatches(
      {
        table_name: "Product",
        contype: "u",
        columns_json: ["id", "datasetId", "userId"],
        referenced_table: null,
        referenced_columns_json: [],
        update_action: null,
        delete_action: null,
      },
      expected,
    ),
    true,
  );
});

test("constraint comparison rejects order, type, references, actions, or malformed catalog representation changes", () => {
  const expected = {
    table: "Product",
    type: "u",
    columns: ["id", "datasetId", "userId"],
    referencedTable: null,
    referencedColumns: [],
    updateAction: null,
    deleteAction: null,
  };
  const base = {
    table_name: "Product",
    contype: "u",
    columns_json: '["id","datasetId","userId"]',
    referenced_table: null,
    referenced_columns_json: "[]",
    update_action: null,
    delete_action: null,
  };
  for (const changed of [
    { columns_json: '["id","userId","datasetId"]' },
    { contype: "p" },
    { referenced_table: "Dataset" },
    { referenced_columns_json: '["id"]' },
    { update_action: "c" },
    { delete_action: "r" },
    { columns_json: "not-json" },
  ])
    assert.equal(
      constraintSignatureMatches({ ...base, ...changed }, expected),
      false,
    );
});

test("all six MF-02 unique constraints match their independently enumerated catalog signatures", () => {
  const expected = [
    ["Dataset_id_owner_key", "Dataset", ["id", "ownerUserId"]],
    ["Product_id_user_key", "Product", ["id", "userId"]],
    ["Product_id_dataset_user_key", "Product", ["id", "datasetId", "userId"]],
    ["ProductMapping_id_owner_key", "ProductMapping", ["id", "ownerUserId"]],
    [
      "MappingEvent_version_key",
      "ProductMappingStatusEvent",
      ["productMappingId", "mappingVersion"],
    ],
    [
      "LegacyProductMigration_source_role_key",
      "LegacyProductMigration",
      ["sourceProductId", "role"],
    ],
  ];
  assert.deepEqual(
    Object.keys(CORE_UNIQUE_CONSTRAINT_EXPECTATIONS).sort(),
    expected.map(([name]) => name).sort(),
  );
  for (const [name, table, columns] of expected) {
    const signature = CORE_UNIQUE_CONSTRAINT_EXPECTATIONS[name];
    assert.deepEqual(
      signature,
      {
        table,
        type: "u",
        columns,
        referencedTable: null,
        referencedColumns: [],
        updateAction: null,
        deleteAction: null,
        validated: true,
        deferrable: false,
        initiallyDeferred: false,
        nullsNotDistinct: false,
      },
      `${name} expected signature`,
    );
    const actual = {
      table_name: table,
      contype: "u",
      columns_json: JSON.stringify(columns),
      referenced_table: null,
      referenced_columns_json: "[]",
      update_action: null,
      delete_action: null,
      convalidated: true,
      condeferrable: false,
      condeferred: false,
      nulls_not_distinct: false,
    };
    assert.equal(
      constraintSignatureMatches(actual, signature),
      true,
      `${name} should match`,
    );
    assert.equal(
      constraintSignatureMatches({ ...actual, convalidated: false }, signature),
      false,
      `${name} must be validated`,
    );
    assert.equal(
      constraintSignatureMatches(
        { ...actual, nulls_not_distinct: true },
        signature,
      ),
      false,
      `${name} NULL semantics must match`,
    );
  }
});

test("preflight catalog query reads NULLS NOT DISTINCT from the backing pg_index row", () => {
  assert.match(
    preflightSource,
    /LEFT JOIN pg_index i ON i\.indexrelid=con\.conindid/,
  );
  assert.match(
    preflightSource,
    /CASE\s+WHEN\s+con\.contype\s*=\s*'u'\s+AND\s+i\.indexrelid\s+IS\s+NOT\s+NULL\s+THEN\s+i\.indnullsnotdistinct\s+ELSE\s+NULL\s+END\s+AS\s+nulls_not_distinct/i,
  );
  assert.match(preflightSource, /CORE_UNIQUE_CONSTRAINT_EXPECTATIONS\[name\]/);
});

test("Prisma-compatible checksum matching accepts original, LF, and CRLF variants", () => {
  const lfScript = "SELECT 1;\nSELECT 2;\n";
  const crlfScript = lfScript.replace(/\n/g, "\r\n");

  const lfHash = migrationChecksum(lfScript);
  const crlfHash = migrationChecksum(crlfScript);

  assert.equal(migrationChecksumMatches(lfScript, lfHash), true);
  assert.equal(migrationChecksumMatches(lfScript, crlfHash), true);

  assert.equal(migrationChecksumMatches(crlfScript, crlfHash), true);
  assert.equal(migrationChecksumMatches(crlfScript, lfHash), true);
});

test("checksum matching rejects actual SQL content changes", () => {
  const original = "CREATE TABLE example (id TEXT);\n";
  const changed = "CREATE TABLE example (id UUID);\n";

  assert.equal(
    migrationChecksumMatches(original, migrationChecksum(changed)),
    false,
  );
});

test("checksum matching preserves final newline differences", () => {
  const withNewline = "SELECT 1;\n";
  const withoutNewline = "SELECT 1;";

  assert.equal(
    migrationChecksumMatches(withNewline, migrationChecksum(withoutNewline)),
    false,
  );
});

test("historical migration checksums accept recorded LF hashes without changing migration files", () => {
  const expected = [
    [
      "20260717024204_add_nextauth_tables",
      "ff0de3032e184cc1824c07359dc48758dda84b20564dfd780c965bfbcf1967d6",
    ],
    [
      "20260717031226_add_timestamps_to_user",
      "920b665364975b9ee9e263bfcd052fc511d13c4f361035029991dff30109b161",
    ],
  ];

  for (const [name, hash] of expected) {
    const file = path.join(root, "prisma", "migrations", name, "migration.sql");
    const content = fs.readFileSync(file, "utf8");

    assert.equal(
      migrationChecksumMatches(content, hash),
      true,
      `${name} should match the recorded LF checksum`,
    );
  }
});
