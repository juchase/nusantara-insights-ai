"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const provisioningRoot = path.join(root, "e2e", "provisioning");
const targetSqlFiles = [
  "01-create-target.sql",
  "02-prepare-schema.sql",
  "03-grant-runtime.sql",
  "04-create-fixture-user.sql",
  "05-cleanup-fixture-user.sql",
];
const legacyDatabase = "nusantarainsight_ai_http_e2e_test";

function readSql(file) {
  return fs.readFileSync(path.join(provisioningRoot, file), "utf8");
}

function activeSql(file) {
  return readSql(file).replace(/^\s*--.*$/gm, "");
}

test("target scripts actively require and validate explicit disposable target_db", () => {
  for (const file of targetSqlFiles) {
    const sql = activeSql(file);
    assert.match(sql, /\\if :\{\?target_db\}/, `${file} requires target_db`);
    assert.match(sql, /:'target_db' ~ '\^nusantarainsight_ai_http_e2e_\[a-z0-9\]\[a-z0-9_\]\{0,30\}\[a-z0-9\]\$'/, `${file} validates prefix and suffix`);
    assert.match(sql, new RegExp(`AND :'target_db' <> '${legacyDatabase}'`), `${file} rejects legacy target`);
    assert.match(sql, /set_config\('mf02\.http_e2e_target_db', :'target_db', false\)/, `${file} carries the validated name into the guard`);
    assert.match(
      sql,
      file === "01-create-target.sql" ? /current_database\(\) <> 'postgres'/ : /current_database\(\) <> target_db/,
      `${file} checks the live database identity`,
    );
    assert.match(sql, /inet_server_port\(\) IS DISTINCT FROM 5433/);
    assert.match(sql, /COALESCE\(host\(inet_server_addr\(\)\), ''\) <> '127\.0\.0\.1'/);
    assert.doesNotMatch(sql, /inet_server_addr\(\)::text|5432/);
    if (file !== "01-create-target.sql") {
      assert.match(sql, /current_user <> 'nusantara_http_e2e_migrator'/);
    }
  }
  const create = activeSql("01-create-target.sql");
  assert.match(create, /CREATE DATABASE :"target_db"/);
  assert.doesNotMatch(create, /CREATE DATABASE[^;]*\bIF NOT EXISTS\b/i);
  assert.doesNotMatch(create, /target_db\s*:=\s*'[^']+'/i);
});

test("bootstrap validates approved superuser identity, existing role policy, and interactive password handling", () => {
  const sql = activeSql("00-bootstrap-roles.sql");
  assert.match(sql, /\\if :\{\?approved_provisioner\}/);
  assert.match(sql, /current_user\s*=\s*:'approved_provisioner'/);
  assert.match(sql, /rolname\s*=\s*current_user\s+AND\s+rolsuper/);
  assert.match(sql, /pg_auth_members/);
  assert.match(sql, /rolcanlogin/);
  for (const unsafe of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls", "rolinherit"]) {
    assert.match(sql, new RegExp(`role_row\\.${unsafe}`));
  }
  assert.match(sql, /rolconnlimit\s*<>\s*-1/);
  assert.match(sql, /rolvaliduntil\s+IS\s+NOT\s+NULL/);
  assert.match(sql, /rolconfig\s+IS\s+NOT\s+NULL/);
  assert.match(sql, /COALESCE\(rolpassword, ''\) = ''/);
  assert.match(sql, /\\password nusantara_http_e2e_migrator/);
  assert.match(sql, /\\password nusantara_http_e2e/);
  assert.doesNotMatch(sql, /ALTER ROLE|PASSWORD\s+'[^']+'/i);
  assert.match(sql, /CONNECTION LIMIT -1/);
  assert.doesNotMatch(sql, /^\s*(?:GRANT|REVOKE)\s+.+\s+(?:TO|FROM)\s+(?:nusantara_http_e2e_migrator|nusantara_http_e2e)\s*;/im);
  assert.deepEqual([...sql.matchAll(/CREATE ROLE\s+(\w+)/g)].map((match) => match[1]), [
    "nusantara_http_e2e_migrator",
    "nusantara_http_e2e",
  ]);
});

test("SQL 01 requires the declared provisioner and holds a session lock across target creation", () => {
  const sql = activeSql("01-create-target.sql");
  assert.match(sql, /\\if :\{\?approved_provisioner\}/);
  assert.match(sql, /current_user\s*=\s*:'approved_provisioner'/);
  assert.match(sql, /rolname\s*=\s*current_user\s+AND\s+rolsuper/);
  assert.match(sql, /pg_try_advisory_lock\(5422287062902919784::bigint\)/);
  assert.doesNotMatch(sql, /pg_advisory_xact_lock|pg_try_advisory_xact_lock/);
  const lock = sql.indexOf("pg_try_advisory_lock");
  const allowlist = sql.indexOf("datname NOT IN");
  const create = sql.indexOf('CREATE DATABASE :"target_db"');
  const enable = sql.indexOf('ALTER DATABASE :"target_db" ALLOW_CONNECTIONS true');
  const finalCheck = sql.indexOf("Post-creation target identity/ACL verification failed");
  const unlock = sql.indexOf("pg_advisory_unlock");
  assert.ok(lock >= 0 && lock < allowlist && allowlist < create && create < enable && enable < finalCheck && finalCheck < unlock);
  assert.match(sql, /pg_advisory_unlock\(5422287062902919784::bigint\)/);
  assert.doesNotMatch(sql, /^\s*(?:START TRANSACTION\b|BEGIN\s*;)|^\\set\s+AUTOCOMMIT\s+off/im);
  assert.match(sql, /d\.datdba = \(SELECT oid FROM pg_roles WHERE rolname = 'nusantara_http_e2e_migrator'\)/);
  assert.match(sql, /AND d\.datallowconn/);
});

test("target ACLs and runtime grants remain least-privilege and scoped", () => {
  const create = activeSql("01-create-target.sql");
  assert.match(create, /REVOKE ALL PRIVILEGES ON DATABASE :"target_db" FROM PUBLIC/);
  assert.match(create, /GRANT CONNECT ON DATABASE :"target_db"/);
  assert.doesNotMatch(create, /CREATE ROLE|ALTER ROLE|DROP DATABASE|TRUNCATE TABLE|DELETE FROM/i);

  const schema = activeSql("02-prepare-schema.sql");
  assert.match(schema, /REVOKE ALL PRIVILEGES ON DATABASE :"target_db" FROM PUBLIC/);
  assert.match(schema, /REVOKE ALL PRIVILEGES ON DATABASE :"target_db" FROM nusantara_http_e2e/);
  assert.match(schema, /REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC/);
  assert.match(schema, /GRANT USAGE, CREATE ON SCHEMA public TO nusantara_http_e2e_migrator/);
  assert.match(schema, /GRANT USAGE ON SCHEMA public TO nusantara_http_e2e/);

  const grants = activeSql("03-grant-runtime.sql");
  assert.match(grants, /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC, nusantara_http_e2e/);
  assert.match(grants, /REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, nusantara_http_e2e/);
  assert.match(grants, /REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, nusantara_http_e2e/);
  assert.match(grants, /'REVOKE USAGE ON TYPE %I\.%I FROM PUBLIC, %I'/);
  assert.doesNotMatch(grants, /(?:GRANT|REVOKE)[\s\S]{0,100}ON DATABASE/i);
  assert.doesNotMatch(grants, /GRANT ALL PRIVILEGES/i);
  const updateGrants = [...grants.matchAll(/GRANT\s+UPDATE\b([^;]*);/gi)].map((match) => match[1]);
  assert.ok(updateGrants.length > 0 && updateGrants.every((grant) => /^\s*\(/.test(grant)));
});

test("SQL 03 actively validates migrator/runtime safety and ownership before grants", () => {
  const sql = activeSql("03-grant-runtime.sql");
  assert.match(sql, /WHERE rolname = 'nusantara_http_e2e_migrator'[\s\S]*?rolcanlogin[\s\S]*?NOT rolsuper[\s\S]*?NOT rolcreatedb[\s\S]*?NOT rolcreaterole[\s\S]*?rolconfig IS NULL/);
  assert.match(sql, /WHERE member IN \(runtime_oid, migrator_oid\) OR roleid IN \(runtime_oid, migrator_oid\)/);
  assert.match(sql, /pg_get_userbyid\(\(SELECT datdba FROM pg_database WHERE datname = current_database\(\)\)\)\s*<> 'nusantara_http_e2e_migrator'/);
  assert.ok(sql.indexOf("migrator_oid IS NULL") < sql.indexOf("REVOKE ALL PRIVILEGES ON ALL TABLES"));

  const doBlocks = [...sql.matchAll(/\bDO\s+\$\$([\s\S]*?)\$\$;/gi)].map((match) => match[1]);
  const postGrantAudit = doBlocks.find((block) => block.includes("Runtime role has an unnecessary table-level privilege"));
  assert.ok(postGrantAudit, "post-grant audit DO block exists");
  assert.match(postGrantAudit, /DECLARE\s+runtime_oid oid;\s+migrator_oid oid;/);
  assert.match(postGrantAudit, /SELECT oid INTO runtime_oid FROM pg_roles WHERE rolname = 'nusantara_http_e2e'/);
  assert.match(postGrantAudit, /SELECT oid INTO migrator_oid FROM pg_roles WHERE rolname = 'nusantara_http_e2e_migrator'/);
  assert.match(postGrantAudit, /IF runtime_oid IS NULL OR migrator_oid IS NULL THEN/);
});

test("fixture SQL is exact and cleanup is not an automatic provisioning action", () => {
  const create = activeSql("04-create-fixture-user.sql");
  assert.match(create, /:'fixture_user_id'/);
  assert.match(create, /:'fixture_email'/);
  assert.match(create, /email = 'mf02-http-e2e-' \|\| lower\(id\) \|\| '@example\.invalid'/);
  assert.match(create, /\\quit 3/);
  assert.doesNotMatch(create, /ON CONFLICT|DO UPDATE/i);

  const cleanup = activeSql("05-cleanup-fixture-user.sql");
  assert.match(cleanup, /u\."id" = :'fixture_user_id'/);
  assert.match(cleanup, /u\."email" = :'fixture_email'/);
  assert.match(cleanup, /NOT EXISTS/);
  assert.match(cleanup, /DELETE FROM public\."User"/);
  assert.match(cleanup, /\\quit 4/);
  assert.doesNotMatch(cleanup, /^\s*(?:DROP\b|TRUNCATE\s+TABLE\b)/im);
});

test("README documents identity, lock lifecycle, one-shot psql use, and actual preflight test path", () => {
  const readme = fs.readFileSync(path.join(root, "e2e", "README.md"), "utf8");
  for (const text of [
    "approved_provisioner",
    "owner-approved",
    "standalone `psql -f` process",
    "pg_try_advisory_lock",
    "database-local",
    "database-preflight-privileges.test.mjs",
    "05-cleanup-fixture-user.sql",
  ]) assert.ok(readme.includes(text), `README mentions ${text}`);
  assert.doesNotMatch(readme, /database-preflight-privileges\.test\.cjs/);
  assert.doesNotMatch(readme, /postgresql:\/\/[^:\s]+:(?!\$\{encodedPassword\})[^@\s]+@/i);
});

test("provisioning tests inspect diagnostic source but never execute it", () => {
  const diagnostic = fs.readFileSync(path.join(root, "mf02", "diagnose-constraints-checksums.sql"), "utf8");
  assert.match(diagnostic, /inet_server_port\(\)=5432/);
  assert.doesNotMatch(diagnostic, /nusantarainsight_ai_http_e2e_/);
  for (const file of ["00-bootstrap-roles.sql", ...targetSqlFiles]) {
    assert.doesNotMatch(activeSql(file), /^\s*DROP\s+DATABASE\b/im, file);
  }
});
