'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const file = path.resolve(__dirname, '..', 'mf02', 'diagnose-constraints-checksums.sql');
const source = fs.readFileSync(file, 'utf8');

test('diagnostic is bound to the explicitly approved target before catalog queries', () => {
  assert.match(source, /current_database\(\)='nusantarainsight_ai_migration_test'/);
  assert.match(source, /host\(inet_server_addr\(\)\)='::1'/);
  assert.match(source, /inet_server_port\(\)=5432/);
  assert.match(source, /current_user='postgres'/);
  assert.match(source, /\)='87073'/);
  assert.match(source, /version\(\) LIKE 'PostgreSQL 18\.2%'/);
  assert.match(source, /\\if :mf02_target_match[\s\S]*?\\quit 3[\s\S]*?\\endif/);
  assert.match(source, /\\gset mf02_/);
});

test('diagnostic contains all six ordered constraint expectations and PostgreSQL signatures', () => {
  for (const name of [
    'Dataset_id_owner_key', 'Product_id_user_key', 'Product_id_dataset_user_key',
    'ProductMapping_id_owner_key', 'MappingEvent_version_key', 'LegacyProductMigration_source_role_key',
  ]) assert.ok(source.includes(name), `missing constraint ${name}`);
  for (const col of ['ownerUserId', 'datasetId', 'mappingVersion', 'sourceProductId', 'role']) assert.ok(source.includes(col));
  assert.match(source, /pg_get_constraintdef\(c\.oid,true\)/);
  assert.match(source, /c\.convalidated AS validated/);
  assert.match(source, /c\.condeferrable AS deferrable/);
  assert.match(source, /i\.indnullsnotdistinct AS nulls_not_distinct/);
  assert.match(source, /actual_columns_in_order/);
  assert.match(source, /on_update/);
  assert.match(source, /on_delete/);
  assert.match(source, /matches_expected_unique_signature/);
});

test('constraint query binds index alias i to the constraint backing index exactly once', () => {
  const start = source.indexOf('WITH wanted(name, expected_table');
  const end = source.indexOf('WITH wanted(migration_name)', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const query = source.slice(start, end);
  assert.match(query, /LEFT JOIN pg_constraint c\b/);
  assert.match(query, /LEFT JOIN pg_index i ON i\.indexrelid=c\.conindid/);
  assert.match(query, /i\.indnullsnotdistinct/);
  assert.doesNotMatch(query, /\bc\.connullsnotdistinct\b/);
  assert.equal((query.match(/\bAS nulls_not_distinct\b/g) || []).length, 1);
});

test('diagnostic reads the two requested migration-history checksums', () => {
  assert.match(source, /LEFT JOIN public\."_prisma_migrations"/);
  assert.match(source, /20260717024204_add_nextauth_tables/);
  assert.match(source, /20260717031226_add_timestamps_to_user/);
  assert.match(source, /m\.checksum AS database_checksum/);
});

test('diagnostic SQL statements are read-only SELECT queries', () => {
  const sqlLines = source.split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith('--') && !line.trim().startsWith('\\'));
  const first = sqlLines[0];
  assert.match(first, /^SELECT\b/i);
  const topLevel = sqlLines.filter((line) => /^(SELECT|WITH)\b/i.test(line));
  assert.equal(topLevel.length, 5);
  assert.doesNotMatch(source, /^\s*(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE)\b/gim);
});
