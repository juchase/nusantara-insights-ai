import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runMf02PostgresqlPreflight } from "./run-mf02-postgresql-preflight.mjs";
import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";
import {
  WORKER_INTEGRATION_TARGET,
  getAuthorizedWorkerIntegrationTarget,
} from "./dataset-processing-stage-worker-fixture-manifest.mjs";

const target = MF02_INTEGRATION_TARGET;
const url = `postgresql://${target.role}:do-not-print@${target.host}:${target.port}/${target.database}?schema=${target.schema}`;
const secretPattern = /postgres(?:ql)?:\/\/|do-not-print|password|secret/i;

function makeClient(log, label = "") {
  return {
    async $queryRawUnsafe(sql) { log.push(sql); return [{ ok: 1 }]; },
    async $disconnect() { log.push(`DISCONNECT${label}`); },
  };
}

test("single approved target resolves and a missing URL fails before creating a client", async () => {
  assert.deepEqual(WORKER_INTEGRATION_TARGET, target);
  assert.deepEqual(getAuthorizedWorkerIntegrationTarget(), target);
  let created = false;
  const output = [];
  const result = await runMf02PostgresqlPreflight({
    getTarget: getAuthorizedWorkerIntegrationTarget,
    databaseUrl: undefined,
    createClient: () => { created = true; },
    write: (line) => output.push(line),
  });
  assert.equal(result.status, "NO-GO");
  assert.equal(result.exitCode, 1);
  assert.equal(created, false);
  assert.equal(output.length, 1);
  assert.match(output[0], /DATABASE_URL is required/);
  assert.doesNotMatch(output.join("\n"), secretPattern);
});

test("DATABASE_URL must match every authorized target identity field before connecting", async (t) => {
  const variants = {
    "wrong database": url.replace("nusantarainsight_ai_test", "other_db"),
    "wrong role": url.replace("nusantara_mf02_test", "other_role"),
    "wrong host": url.replace("127.0.0.1", "10.0.0.1"),
    "wrong port": url.replace("5432", "5433"),
    "wrong schema": url.replace("schema=public", "schema=other"),
    "wrong protocol": url.replace("postgresql:", "mysql:"),
    "missing URL": "",
    "malformed URL": "not a url",
    "override host": `${url}&host=10.0.0.1`,
    "override port": `${url}&port=5432`,
    "override database": `${url}&dbname=other_db`,
    "override user": `${url}&user=other_role`,
    "override password": `${url}&password=override-secret`,
  };
  for (const [name, databaseUrl] of Object.entries(variants)) {
    await t.test(name, async () => {
      let created = false;
      const output = [];
      const result = await runMf02PostgresqlPreflight({
        getTarget: () => target,
        databaseUrl,
        createClient: () => { created = true; },
        write: (line) => output.push(line),
      });
      assert.equal(result.exitCode, 1);
      assert.equal(result.status, "NO-GO");
      assert.equal(created, false);
      assert.equal(output.length, 1);
      assert.match(output[0], /NO-GO/);
      assert.doesNotMatch(output.join("\n"), secretPattern);
    });
  }
});

test("invalid authorized target contract fails before any connection", async (t) => {
  const variants = {
    "missing target": null,
    "wrong exact database": { ...target, database: "another_db" },
    "wrong exact port": { ...target, port: 5433 },
    "wrong runtime role": { ...target, role: "postgres" },
    "wrong server version": { ...target, serverVersionNum: 170000 },
    "missing database owner allowlist": { ...target, allowedDatabaseOwners: [] },
    "migration role in database owner allowlist": { ...target, allowedDatabaseOwners: [target.migrationRole] },
    "runtime role in database owner allowlist": { ...target, allowedDatabaseOwners: ["juchase", target.role] },
    "missing object owner allowlist": { ...target, allowedObjectOwners: [] },
    "runtime role listed as object owner": { ...target, allowedObjectOwners: ["juchase", target.role] },
    "migration role missing from object owners": { ...target, allowedObjectOwners: ["juchase", "postgres"] },
    "migration role equals runtime role": { ...target, migrationRole: target.role },
    "wrong approved lock function": { ...target, lockFunction: "public.other(jsonb)" },
    "lock owner added to general object allowlist": { ...target, allowedObjectOwners: [...target.allowedObjectOwners, target.lockFunctionOwner] },
    "non-loopback host": { ...target, host: "10.0.0.1" },
    "non-public schema": { ...target, schema: "private" },
    "non-integer port": { ...target, port: "5432" },
    "non-integer server version": { ...target, serverVersionNum: "180002" },
  };
  for (const [name, configured] of Object.entries(variants)) {
    await t.test(name, async () => {
      let created = false;
      const output = [];
      const result = await runMf02PostgresqlPreflight({
        getTarget: () => configured,
        databaseUrl: url,
        createClient: () => { created = true; },
        write: (line) => output.push(line),
      });
      assert.equal(result.exitCode, 1);
      assert.equal(created, false);
      assert.doesNotMatch(output.join("\n"), secretPattern);
    });
  }
});

test("missing client factory fails closed without connecting", async () => {
  const output = [];
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 1);
  assert.match(output[0], /factory is unavailable/);
});

test("success path verifies both clients read-only, reports safe identity, and disconnects both", async () => {
  const calls = [];
  const output = [];
  const clients = [makeClient(calls, "1"), makeClient(calls, "2")];
  let created = 0;
  const verifiedTargets = [];
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    createClient: () => clients[created++],
    verify: async (adapter, expected) => {
      verifiedTargets.push(expected);
      await adapter.query("identity", "SELECT current_database()");
      return { status: "PASS", identity: { database_name: expected.database } };
    },
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, "PASS");
  assert.equal(result.results.length, 2);
  assert.equal(created, 2);
  assert.deepEqual(verifiedTargets, [target, target]);
  assert.deepEqual(calls, ["SELECT current_database()", "SELECT current_database()", "DISCONNECT1", "DISCONNECT2"]);
  assert.ok(calls.filter((call) => call !== "DISCONNECT1" && call !== "DISCONNECT2").every((sql) => /^SELECT/.test(sql)));
  assert.match(output.join("\n"), /PASS/);
  assert.match(output.join("\n"), /database=nusantarainsight_ai_test/);
  assert.match(output.join("\n"), /role=nusantara_mf02_test/);
  assert.match(output.join("\n"), /127\.0\.0\.1:5432/);
  assert.match(output.join("\n"), /schema=public/);
  assert.match(output.join("\n"), /read-only/);
  assert.doesNotMatch(output.join("\n"), secretPattern);
});

test("safe catalog validation diagnostics are surfaced without exposing driver details", async () => {
  const calls = [];
  const output = [];
  const clients = [
    {
      async $queryRawUnsafe() {
        throw new Error("postgresql://hidden:do-not-print@127.0.0.1:5432/nusantarainsight_ai_test");
      },
      async $disconnect() { calls.push("DISCONNECT1"); },
    },
    makeClient(calls, "2"),
  ];
  let created = 0;
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    createClient: () => clients[created++],
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 1);
  assert.match(output[0], /catalog query failed: identity/);
  assert.doesNotMatch(output.join("\n"), secretPattern);
  assert.deepEqual(calls, ["DISCONNECT1", "DISCONNECT2"]);
});

test("known preflight validation failures report their safe reason", async () => {
  const output = [];
  const clients = [makeClient([], "1"), makeClient([], "2")];
  let created = 0;
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    createClient: () => clients[created++],
    verify: async () => {
      throw new Error("MF02_DATABASE_PREFLIGHT_NO_GO:unexpected effective type USAGE: _prisma_migrations");
    },
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 1);
  assert.match(output[0], /unexpected effective type USAGE: _prisma_migrations/);
  assert.doesNotMatch(output.join("\n"), secretPattern);
});

test("preflight failure returns nonzero, disconnects both clients, and performs no DML", async () => {
  const calls = [];
  const output = [];
  const clients = [makeClient(calls, "1"), makeClient(calls, "2")];
  let created = 0;
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    createClient: () => clients[created++],
    verify: async (adapter) => {
      await adapter.query("identity", "SELECT 1");
      throw new Error("postgresql://hidden:do-not-print@127.0.0.1:5432/nusantarainsight_ai_test");
    },
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "NO-GO");
  assert.deepEqual(calls, ["SELECT 1", "DISCONNECT1", "DISCONNECT2"]);
  assert.match(output[0], /NO-GO/);
  assert.doesNotMatch(output.join("\n"), secretPattern);
});

test("a verifier result other than PASS is treated as NO-GO", async () => {
  const calls = [];
  const output = [];
  const clients = [makeClient(calls, "1"), makeClient(calls, "2")];
  let created = 0;
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    createClient: () => clients[created++],
    verify: async () => ({ status: "FAIL" }),
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "NO-GO");
  assert.match(output[0], /did not report PASS/);
  assert.deepEqual(calls, ["DISCONNECT1", "DISCONNECT2"]);
});

test("client factory failure disconnects any client already opened", async () => {
  const calls = [];
  const output = [];
  let created = 0;
  const first = makeClient(calls, "1");
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    createClient: () => {
      created += 1;
      if (created === 2) throw new Error("postgresql://hidden:do-not-print@127.0.0.1:5432/nusantarainsight_ai_test");
      return first;
    },
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(created, 2);
  assert.deepEqual(calls, ["DISCONNECT1"]);
  assert.doesNotMatch(output.join("\n"), secretPattern);
});

test("disconnect failures are contained and never expose driver text", async () => {
  const calls = [];
  const output = [];
  const clients = [
    {
      async $queryRawUnsafe(sql) { calls.push(sql); return []; },
      async $disconnect() { calls.push("DISCONNECT1"); throw new Error("postgresql://secret@host/db password"); },
    },
    makeClient(calls, "2"),
  ];
  let created = 0;
  const result = await runMf02PostgresqlPreflight({
    getTarget: () => target,
    databaseUrl: url,
    createClient: () => clients[created++],
    verify: async () => ({ status: "PASS" }),
    write: (line) => output.push(line),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(calls, ["DISCONNECT1", "DISCONNECT2"]);
  assert.doesNotMatch(output.join("\n"), secretPattern);
});

test("entrypoint uses the existing verifier and has no fixture, worker, cleanup, migration, seed, reset, or DML pathway", () => {
  const source = readFileSync(new URL("./run-mf02-postgresql-preflight.mjs", import.meta.url), "utf8");
  assert.match(source, /verifyWorkerDatabasePreflight/);
  assert.match(source, /createPrismaPreflightAdapter/);
  assert.match(source, /getAuthorizedWorkerIntegrationTarget/);
  assert.match(source, /const PREFLIGHT_CLIENT_COUNT = 2/);
  assert.match(source, /const target = getTarget\(\);[\s\S]*?validateDatabaseUrl\(resolvedDatabaseUrl, target\);[\s\S]*?await createClient/);
  assert.match(source, /process\.exitCode = outcome\.exitCode/);
  assert.match(source, /pathToFileURL\(process\.argv\[1\]\)/);
  assert.doesNotMatch(source, /WORKER_INTEGRATION_TARGET\s*=/);
  assert.doesNotMatch(source, /createWorkerFixtureManifest|cleanupWorkerFixtureRows|appendWorkerFixture|registerWorkerFixture|runWorker|migrate\s*\(|seed\s*\(|\.create\s*\(|\.update\s*\(|\.delete\s*\(|\.executeRaw|TRUNCATE|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM/i);
});
