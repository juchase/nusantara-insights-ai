import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const runnerSource = readFileSync(new URL("../e2e/http-runner.mjs", import.meta.url), "utf8");

test("Next.js preload argument is converted from a platform path to a file URL", () => {
  assert.match(
    runnerSource,
    /"--import", pathToFileURL\(path\.join\(REPO_ROOT, "script", "e2e", "fault-preload\.mjs"\)\)\.href/,
  );
  assert.doesNotMatch(
    runnerSource,
    /"--import", path\.join\(REPO_ROOT, "script", "e2e", "fault-preload\.mjs"\)/,
  );

  const preloadPath = path.join(path.resolve("repo-root"), "script", "e2e", "fault-preload.mjs");
  const preloadUrl = pathToFileURL(preloadPath);
  assert.equal(preloadUrl.protocol, "file:");
  assert.equal(fileURLToPath(preloadUrl), preloadPath);
  if (process.platform === "win32") assert.match(preloadUrl.href, /^file:\/\/\/[A-Za-z]:\//);
  else assert.match(preloadUrl.href, /^file:\/\//);
});

test("Node import arguments contain no other raw absolute Windows module path", () => {
  const imports = [...runnerSource.matchAll(/"--(?:import|require|loader)"\s*,\s*([^,\n]+)/g)];
  assert.equal(imports.length, 1);
  assert.match(imports[0][1], /pathToFileURL\(/);
});

test("HTTP E2E Next.js server uses webpack and does not force Turbopack", () => {
  assert.match(runnerSource, /NEXT_CLI, "dev", "--webpack", "--hostname", "127\.0\.0\.1", "--port", String\(appPort\)/);
  assert.doesNotMatch(runnerSource, /NEXT_CLI, "dev", "--turbo"/);
});
