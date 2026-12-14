import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cleanupCli = fileURLToPath(new URL("./cleanup-dataset-processing-stage-worker-fixtures.mjs", import.meta.url));
const integrationTest = fileURLToPath(new URL("./dataset-processing-stage-worker.integration.test.mjs", import.meta.url));
const retryIntegrationTest = fileURLToPath(new URL("./dataset-processing-stage-retry.integration.test.mjs", import.meta.url));
const cleanupCliUrl = new URL("./cleanup-dataset-processing-stage-worker-fixtures.mjs", import.meta.url).href;

function envWithout(...names) {
  const env = { ...process.env };
  for (const name of names) delete env[name];
  return env;
}

test("cleanup CLI import does not execute the CLI or read the target", () => {
  const env = envWithout("MF02_WORKER_STAGE_PG");
  env.DATABASE_URL = "postgresql://sentinel:sentinel@127.0.0.1:5434/not_the_target";
  env.IMPORT_TARGET = cleanupCliUrl;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(process.env.IMPORT_TARGET)"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, "", "import must not print usage or cleanup output");
  assert.equal(result.stderr, "", "import must not print errors");
});

test("cleanup CLI keeps a direct-execution guard", () => {
  const source = readFileSync(cleanupCli, "utf8");
  assert.match(source, /pathToFileURL\(process\.argv\[1\]\)/);
  assert.match(source, /if \(isMainModule\) \{/);
});

test("integration test discovery is skipped by default without database access", () => {
  const env = envWithout("MF02_WORKER_STAGE_PG", "DATABASE_URL", "NODE_TEST_CONTEXT", "NODE_TEST_RUNNER");
  const result = spawnSync(process.execPath, ["--test", integrationTest], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(output, /# skipped 1/);
  assert.match(output, /# fail 0/);
  assert.match(output, /PostgreSQL MF02 stage worker integration # SKIP/);
});

test("integration test resolves the authorized target lazily inside the test callback", () => {
  const source = readFileSync(integrationTest, "utf8");
  assert.match(source, /const optedIn = process\.env\.MF02_WORKER_STAGE_PG === "1"/);
  assert.match(source, /function requireAuthorizedTarget\(\)/);
  assert.match(source, /test\("PostgreSQL MF02 stage worker integration", \{ skip: !optedIn \}/);
  assert.doesNotMatch(source, /^const expected = getAuthorizedWorkerIntegrationTarget\(\);/m);
  const testStart = source.indexOf('test("PostgreSQL MF02 stage worker integration"');
  const targetRead = source.indexOf("const databaseUrl = requireAuthorizedTarget();");
  assert.ok(testStart >= 0, "integration test declaration is missing");
  assert.ok(targetRead > testStart, "authorized target must be read inside the test callback");
  const preflight = source.indexOf("verifyWorkerClientPreflights([a, b], expected)");
  const firstWrite = source.indexOf("await a.user.create");
  assert.ok(preflight >= 0 && firstWrite > preflight, "preflight must still precede the first fixture write");
});

test("retry integration discovery is skipped by default without database access", () => {
  const env = envWithout("MF02_WORKER_STAGE_RETRY_PG", "DATABASE_URL", "NODE_TEST_CONTEXT", "NODE_TEST_RUNNER");
  const result = spawnSync(process.execPath, ["--test", retryIntegrationTest], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(output, /# skipped [1-9][0-9]*/);
  assert.match(output, /# fail 0/);
  assert.match(output, /# SKIP/);
});

test("retry integration resolves the authorized target lazily and fails closed on opt-in", () => {
  const source = readFileSync(retryIntegrationTest, "utf8");
  assert.match(source, /const optedIn = process\.env\.MF02_WORKER_STAGE_RETRY_PG === "1"/);
  assert.match(source, /getAuthorizedWorkerIntegrationTarget\(\)/);
  assert.match(source, /skip: !optedIn/);
  assert.doesNotMatch(source, /127\.0\.0\.1:5433|port: 5433|ROOT_REPLAY|nusantarainsight_ai_mf04/);
  const beforeIndex = source.indexOf("before(async () => {");
  const guardIndex = source.indexOf("if (!optedIn) return;");
  const targetIndex = source.indexOf("expectedTarget = getAuthorizedWorkerIntegrationTarget();");
  const urlIndex = source.indexOf("databaseUrl = process.env.DATABASE_URL");
  assert.ok(beforeIndex >= 0, "before hook is missing");
  assert.ok(guardIndex > beforeIndex, "before hook must short-circuit when opt-in is off");
  assert.ok(targetIndex > guardIndex, "authorized target must be resolved after the opt-in guard");
  assert.ok(urlIndex > beforeIndex, "DATABASE_URL must be read inside the before hook");
});

test("retry integration opt-in fails closed before connection when DATABASE_URL is missing", () => {
  const env = envWithout("DATABASE_URL", "NODE_TEST_CONTEXT", "NODE_TEST_RUNNER");
  env.MF02_WORKER_STAGE_RETRY_PG = "1";
  const result = spawnSync(process.execPath, ["--test", retryIntegrationTest], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /DATABASE_URL_REQUIRED_FOR_MF02_RETRY_INTEGRATION/);
  assert.doesNotMatch(output, /postgresql:\/\/[^\s]*:[^\s]*@/i);
});
