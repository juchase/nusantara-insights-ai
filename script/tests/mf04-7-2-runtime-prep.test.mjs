import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  EXPECTED_DATABASE,
  FASTAPI_ENV_VARIABLE_NAMES,
  NEXT_ENV_VARIABLE_NAMES,
  RuntimeValidationError,
  buildIsolatedServiceEnvironments,
  validateMf04DatabaseUrl,
  validateOperatorEnvironment,
} from "./mf04-7-2-runtime-guard.mjs";

const guardScript = fileURLToPath(new URL("./mf04-7-2-runtime-guard.mjs", import.meta.url));
const prepareScript = fileURLToPath(new URL("./prepare-mf04-isolated-runtime.ps1", import.meta.url));
const startScript = fileURLToPath(new URL("./start-mf04-isolated-runtime.ps1", import.meta.url));
const stopScript = fileURLToPath(new URL("./stop-mf04-isolated-runtime.ps1", import.meta.url));
const dbIdentityScript = fileURLToPath(new URL("./mf04-7-2-db-identity-check.py", import.meta.url));
const venvPython = fileURLToPath(new URL("../../ai-service/.venv/Scripts/python.exe", import.meta.url));

const DB_PASSWORD = "RuntimeDbPass-sentinel-7419";
const INTERNAL_SECRET = "InternalApiSecret-sentinel-8520";
const NEXTAUTH_SECRET = "NextAuthSecret-sentinel-9631";
const DEV_DATABASE_URL = "postgresql://dev:DevPass-sentinel@127.0.0.1:5432/nusantarainsight_ai";
const VALID_URL = `postgresql://nusantara_mf04_pgtest:${DB_PASSWORD}@127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01`;

function validEnv(overrides = {}) {
  return {
    MF04_TEST_DATABASE_URL: VALID_URL,
    INTERNAL_API_SECRET: INTERNAL_SECRET,
    NEXTAUTH_SECRET,
    ...overrides,
  };
}

function minimalProcessEnv(extra = {}) {
  const env = {};
  for (const name of ["PATH", "SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    if (typeof process.env[name] === "string") env[name] = process.env[name];
  }
  return { ...env, ...extra };
}

function assertNoSecretsInText(text, values = [DB_PASSWORD, INTERNAL_SECRET, NEXTAUTH_SECRET, VALID_URL, DEV_DATABASE_URL]) {
  for (let index = 0; index < values.length; index += 1) {
    assert.equal(
      String(text).includes(values[index]),
      false,
      `sensitive value leaked into output (sentinel ${index + 1})`,
    );
  }
  assert.equal(String(text).toLowerCase().includes("postgresql://"), false, "raw database URL leaked into output");
}

test("correct exact MF04 target is accepted with safe metadata", () => {
  const result = validateOperatorEnvironment(validEnv());
  assert.equal(result.ok, true);
  assert.deepEqual(result.target, {
    host: "127.0.0.1",
    port: 5433,
    database: "nusantarainsight_ai_mf04_pgtest_01",
    role: "nusantara_mf04_pgtest",
  });
  assert.equal(result.runtime.nextPort, 3100);
  assert.equal(result.runtime.fastapiPort, 8100);
  assert.equal(result.runtime.nextUrl, "http://127.0.0.1:3100");
  assert.equal(result.runtime.fastApiUrl, "http://127.0.0.1:8100");
  assertNoSecretsInText(JSON.stringify(result));
});

test("port 5432 is rejected before any connection", () => {
  const url = VALID_URL.replace(":5433/", ":5432/");
  assert.throws(
    () => validateMf04DatabaseUrl(url),
    (error) => error instanceof RuntimeValidationError && error.code === "MF04_DATABASE_PORT_INVALID",
  );
});

test("wrong database, host, and role are rejected", () => {
  const cases = [
    [VALID_URL.replace("nusantarainsight_ai_mf04_pgtest_01", "nusantarainsight_ai"), "MF04_DATABASE_NAME_INVALID"],
    [VALID_URL.replace("nusantarainsight_ai_mf04_pgtest_01", "nusantarainsight_ai_mf04_pgtest_02"), "MF04_DATABASE_NAME_INVALID"],
    [VALID_URL.replace("127.0.0.1", "localhost"), "MF04_DATABASE_HOST_INVALID"],
    [VALID_URL.replace("127.0.0.1", "127.0.0.2"), "MF04_DATABASE_HOST_INVALID"],
    [VALID_URL.replace("127.0.0.1", "0.0.0.0"), "MF04_DATABASE_HOST_INVALID"],
    [VALID_URL.replace("nusantara_mf04_pgtest", "nusantara_mf05_pgtest"), "MF04_DATABASE_ROLE_INVALID"],
  ];
  for (const [url, expectedCode] of cases) {
    assert.throws(
      () => validateMf04DatabaseUrl(url),
      (error) => error instanceof RuntimeValidationError && error.code === expectedCode,
    );
  }
});

test("missing secrets and missing database password are rejected", () => {
  for (const name of ["MF04_TEST_DATABASE_URL", "INTERNAL_API_SECRET", "NEXTAUTH_SECRET"]) {
    const env = validEnv();
    delete env[name];
    assert.throws(
      () => validateOperatorEnvironment(env),
      (error) => error instanceof RuntimeValidationError && error.code === "MISSING_REQUIRED_ENV" && error.message.includes(name),
    );
  }
  assert.throws(
    () => validateOperatorEnvironment(validEnv({ INTERNAL_API_SECRET: "   " })),
    (error) => error instanceof RuntimeValidationError && error.code === "MISSING_REQUIRED_ENV",
  );
  const noPassword = "postgresql://nusantara_mf04_pgtest@127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01";
  assert.throws(
    () => validateMf04DatabaseUrl(noPassword),
    (error) => error instanceof RuntimeValidationError && error.code === "MF04_DATABASE_PASSWORD_MISSING",
  );
});

test("CLI output never contains secrets or connection strings", () => {
  const valid = spawnSync(process.execPath, [guardScript, "validate"], {
    env: minimalProcessEnv(validEnv({ DATABASE_URL: DEV_DATABASE_URL })),
    encoding: "utf8",
  });
  assert.equal(valid.status, 0);
  assert.equal(valid.stderr, "");
  assertNoSecretsInText(valid.stdout);
  const parsed = JSON.parse(valid.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.target, EXPECTED_DATABASE);

  const invalid = spawnSync(process.execPath, [guardScript, "validate"], {
    env: minimalProcessEnv(validEnv({
      MF04_TEST_DATABASE_URL: VALID_URL.replace(":5433/", ":5432/"),
    })),
    encoding: "utf8",
  });
  assert.notEqual(invalid.status, 0);
  assertNoSecretsInText(invalid.stdout + invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).error.code, "MF04_DATABASE_PORT_INVALID");
});

test("development DATABASE_URL/AI_DATABASE_URL cannot be inherited or used as fallback", () => {
  const sourceEnv = validEnv({
    DATABASE_URL: DEV_DATABASE_URL,
    AI_DATABASE_URL: DEV_DATABASE_URL,
    DEV_ONLY_SECRET: "dev-only-sentinel",
  });
  const environments = buildIsolatedServiceEnvironments(sourceEnv, {
    PATH: "C:\\Windows\\System32",
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Temp",
    DEV_ONLY_SECRET: "dev-only-sentinel",
    DATABASE_URL: DEV_DATABASE_URL,
    AI_DATABASE_URL: DEV_DATABASE_URL,
    INTERNAL_API_SECRET: "DevInternalSecret-sentinel",
    NEXTAUTH_SECRET: "DevNextAuthSecret-sentinel",
    AI_SERVICE_URL: "http://127.0.0.1:8000",
    NEXTAUTH_URL: "http://localhost:3000",
    GOOGLE_CLIENT_ID: "dev-google-client-id-sentinel",
    GOOGLE_CLIENT_SECRET: "dev-google-client-secret-sentinel",
  });
  assert.equal(environments.fastapi.AI_DATABASE_URL, VALID_URL);
  assert.equal(environments.fastapi.DATABASE_URL, VALID_URL);
  assert.equal(environments.next.DATABASE_URL, VALID_URL);
  assert.equal(environments.fastapi.INTERNAL_API_SECRET, INTERNAL_SECRET);
  assert.equal(environments.next.INTERNAL_API_SECRET, INTERNAL_SECRET);
  assert.equal(environments.next.NEXTAUTH_SECRET, NEXTAUTH_SECRET);
  assert.equal(environments.next.AI_SERVICE_URL, "http://127.0.0.1:8100");
  assert.equal(environments.next.NEXTAUTH_URL, "http://127.0.0.1:3100");
  assert.equal(environments.fastapi.DATABASE_URL.includes("DevPass-sentinel"), false);
  assert.equal(environments.next.DATABASE_URL.includes("DevPass-sentinel"), false);
  assert.equal(environments.fastapi.INTERNAL_API_SECRET.includes("DevInternalSecret-sentinel"), false);
  assert.equal(environments.next.INTERNAL_API_SECRET.includes("DevInternalSecret-sentinel"), false);
  assert.equal(environments.next.NEXTAUTH_SECRET.includes("DevNextAuthSecret-sentinel"), false);
  assert.notEqual(environments.next.AI_SERVICE_URL, "http://127.0.0.1:8000");
  assert.notEqual(environments.next.NEXTAUTH_URL, "http://localhost:3000");
  assert.notEqual(environments.next.GOOGLE_CLIENT_ID, "dev-google-client-id-sentinel");
  assert.notEqual(environments.next.GOOGLE_CLIENT_SECRET, "dev-google-client-secret-sentinel");
  assert.equal("DEV_ONLY_SECRET" in environments.fastapi, false);
  assert.equal("DEV_ONLY_SECRET" in environments.next, false);
  assert.equal("NEXTAUTH_SECRET" in environments.fastapi, false);
  assert.equal("AI_SERVICE_URL" in environments.fastapi, false);
  assert.equal("AI_DATABASE_URL" in environments.next, false);
  assert.equal(environments.fastapi.PYTHONDONTWRITEBYTECODE, "1");
  assert.equal("MF04_TEST_DATABASE_URL" in environments.fastapi, false);
  assert.equal("MF04_TEST_DATABASE_URL" in environments.next, false);
  for (const name of Object.keys(environments.fastapi)) {
    assert.equal(FASTAPI_ENV_VARIABLE_NAMES.includes(name), true, `unexpected FastAPI env: ${name}`);
  }
  for (const name of Object.keys(environments.next)) {
    assert.equal(NEXT_ENV_VARIABLE_NAMES.includes(name), true, `unexpected Next env: ${name}`);
  }
  for (const name of ["PATH", "SystemRoot", "TEMP"]) {
    assert.equal(environments.fastapi[name], environments.next[name]);
  }
  assert.equal(FASTAPI_ENV_VARIABLE_NAMES.includes("NEXTAUTH_SECRET"), false);
  assert.equal(NEXT_ENV_VARIABLE_NAMES.includes("AI_DATABASE_URL"), false);
  assert.equal(FASTAPI_ENV_VARIABLE_NAMES.includes("AI_DATABASE_URL"), true);
  assert.equal(NEXT_ENV_VARIABLE_NAMES.includes("NEXTAUTH_SECRET"), true);

  const noMf04Url = { INTERNAL_API_SECRET: INTERNAL_SECRET, NEXTAUTH_SECRET, DATABASE_URL: VALID_URL, AI_DATABASE_URL: VALID_URL };
  assert.throws(
    () => validateOperatorEnvironment(noMf04Url),
    (error) => error instanceof RuntimeValidationError && error.code === "MISSING_REQUIRED_ENV",
  );
});

test("PowerShell prepare validation accepts exact target without printing secrets", () => {
  if (process.platform !== "win32") return;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", prepareScript, "-ValidateOnly"],
    {
      env: minimalProcessEnv(validEnv({ DATABASE_URL: DEV_DATABASE_URL, AI_DATABASE_URL: DEV_DATABASE_URL })),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assertNoSecretsInText(result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.target.database, "nusantarainsight_ai_mf04_pgtest_01");
  assert.equal(parsed.runtime.nextPort, 3100);
  assert.equal(parsed.runtime.fastapiPort, 8100);
});

test("PowerShell prepare validation rejects port 5432, missing MF04 URL, and never leaks secrets", () => {
  if (process.platform !== "win32") return;
  const invalidTarget = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", prepareScript, "-ValidateOnly"],
    {
      env: minimalProcessEnv(validEnv({
        MF04_TEST_DATABASE_URL: VALID_URL.replace(":5433/", ":5432/"),
      })),
      encoding: "utf8",
    },
  );
  assert.notEqual(invalidTarget.status, 0);
  assertNoSecretsInText(invalidTarget.stdout + invalidTarget.stderr);
  assert.match(invalidTarget.stderr, /MF04_RUNTIME_ERROR:MF04_DATABASE_PORT_INVALID/);

  const missingMf04 = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", prepareScript, "-ValidateOnly"],
    {
      env: minimalProcessEnv({
        INTERNAL_API_SECRET: INTERNAL_SECRET,
        NEXTAUTH_SECRET,
        DATABASE_URL: VALID_URL,
        AI_DATABASE_URL: VALID_URL,
      }),
      encoding: "utf8",
    },
  );
  assert.notEqual(missingMf04.status, 0);
  assertNoSecretsInText(missingMf04.stdout + missingMf04.stderr);
  assert.match(missingMf04.stderr, /MF04_RUNTIME_ERROR:MISSING_REQUIRED_ENV/);
});

test("Python identity preflight rejects invalid targets before any connection and never leaks secrets", () => {
  if (process.platform !== "win32" || !existsSync(venvPython)) return;
  const invalidPort = spawnSync(venvPython, [dbIdentityScript], {
    env: minimalProcessEnv(validEnv({
      MF04_TEST_DATABASE_URL: VALID_URL.replace(":5433/", ":5432/"),
    })),
    encoding: "utf8",
  });
  assert.notEqual(invalidPort.status, 0);
  assertNoSecretsInText(invalidPort.stdout + invalidPort.stderr);
  assert.equal(JSON.parse(invalidPort.stdout.trim()).error.code, "MF04_DATABASE_PORT_INVALID");

  const wrongDatabase = spawnSync(venvPython, [dbIdentityScript], {
    env: minimalProcessEnv(validEnv({
      MF04_TEST_DATABASE_URL: VALID_URL.replace("nusantarainsight_ai_mf04_pgtest_01", "nusantarainsight_ai_mf04_pgtest_02"),
    })),
    encoding: "utf8",
  });
  assert.notEqual(wrongDatabase.status, 0);
  assertNoSecretsInText(wrongDatabase.stdout + wrongDatabase.stderr);
  assert.equal(JSON.parse(wrongDatabase.stdout.trim()).error.code, "MF04_DATABASE_NAME_INVALID");

  const missingUrl = spawnSync(venvPython, [dbIdentityScript], {
    env: minimalProcessEnv({
      INTERNAL_API_SECRET: INTERNAL_SECRET,
      NEXTAUTH_SECRET,
      DATABASE_URL: DEV_DATABASE_URL,
    }),
    encoding: "utf8",
  });
  assert.notEqual(missingUrl.status, 0);
  assertNoSecretsInText(missingUrl.stdout + missingUrl.stderr);
  assert.equal(JSON.parse(missingUrl.stdout.trim()).error.code, "MF04_TEST_DATABASE_URL_MISSING");
});

test("PowerShell start validation exposes only service-scoped environment names", () => {
  if (process.platform !== "win32") return;
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      startScript,
      "-RuntimeDirectory",
      "C:\\Temp\\unused-runtime",
      "-ValidateOnly",
    ],
    {
      env: minimalProcessEnv(validEnv({ DATABASE_URL: DEV_DATABASE_URL })),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assertNoSecretsInText(result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.fastapiEnvironmentNames.includes("AI_DATABASE_URL"), true);
  assert.equal(parsed.fastapiEnvironmentNames.includes("DATABASE_URL"), true);
  assert.equal(parsed.fastapiEnvironmentNames.includes("INTERNAL_API_SECRET"), true);
  assert.equal(parsed.fastapiEnvironmentNames.includes("NEXTAUTH_SECRET"), false);
  assert.equal(parsed.fastapiEnvironmentNames.includes("AI_SERVICE_URL"), false);
  assert.equal(parsed.nextEnvironmentNames.includes("DATABASE_URL"), true);
  assert.equal(parsed.nextEnvironmentNames.includes("AI_SERVICE_URL"), true);
  assert.equal(parsed.nextEnvironmentNames.includes("NEXTAUTH_SECRET"), true);
  assert.equal(parsed.nextEnvironmentNames.includes("NEXTAUTH_URL"), true);
  assert.equal(parsed.nextEnvironmentNames.includes("AI_DATABASE_URL"), false);
  assert.equal(parsed.nextEnvironmentNames.includes("MF04_TEST_DATABASE_URL"), false);
});


test("PowerShell preparation cleanup is fail-closed around the node_modules junction", () => {
  const source = readFileSync(prepareScript, "utf8");
  assert.match(source, /CLEANUP_JUNCTION_REMOVAL_FAILED_RUNTIME_PRESERVED/);
  assert.match(source, /CLEANUP_JUNCTION_STILL_PRESENT_RUNTIME_PRESERVED/);
  assert.match(source, /if \(Test-Path -LiteralPath \$junction\)\s*\{\s*Fail-Mf04 'CLEANUP_JUNCTION_STILL_PRESENT'/);
  assert.match(source, /CLEANUP_MANIFEST_PATH_MISMATCH/);
  assert.match(source, /RUNTIME_PROCESSES_STILL_REGISTERED/);
  assert.doesNotMatch(source, /catch \{ \}\s*\}\s*if \(Test-Path -LiteralPath \$runtimeDir\)\s*\{\s*try \{ Remove-Item -LiteralPath \$runtimeDir -Recurse/);
});

test("isolated service startup validates prerequisites before launch and binds Next to loopback", () => {
  const source = readFileSync(startScript, "utf8");
  const firstLaunch = source.indexOf("Start-IsolatedProcess -FilePath");
  const pythonCheck = source.indexOf("PYTHON_VENV_MISSING");
  const nextCliCheck = source.indexOf("NEXT_CLI_MISSING");
  const identityCheck = source.indexOf("Invoke-DbIdentityCheck");
  assert.ok(firstLaunch > 0);
  assert.ok(pythonCheck > 0 && pythonCheck < firstLaunch);
  assert.ok(nextCliCheck > 0 && nextCliCheck < firstLaunch);
  assert.ok(identityCheck > 0 && identityCheck < firstLaunch);
  assert.match(source, /'--hostname', '127\.0\.0\.1'/);
  assert.match(source, /OUTBOX_WRITE_APPROVAL_REQUIRED/);
  assert.match(source, /AllowDisposableOutboxWrites/);
  assert.match(source, /Stop-InvocationOwnedProcessTree/);
  assert.match(source, /Write-ProcessOwnershipManifest/);
});

test("FastAPI isolated environment disables Python bytecode writes to the worktree", () => {
  const environments = buildIsolatedServiceEnvironments(validEnv(), {
    PATH: "C:\\Windows\\System32",
    SystemRoot: "C:\\Windows",
  });
  assert.equal(environments.fastapi.PYTHONDONTWRITEBYTECODE, "1");
  assert.equal("PYTHONDONTWRITEBYTECODE" in environments.next, false);
  assert.equal(FASTAPI_ENV_VARIABLE_NAMES.includes("PYTHONDONTWRITEBYTECODE"), true);
});


test("controlled shutdown validates PID, executable, and process start time", () => {
  const source = readFileSync(stopScript, "utf8");
  assert.match(source, /PROCESS_OWNERSHIP_MANIFEST_MISSING/);
  assert.match(source, /PROCESS_EXECUTABLE_MISMATCH/);
  assert.match(source, /PROCESS_START_TIME_MISMATCH/);
  assert.match(source, /taskkill\.exe/);
  assert.match(source, /\/T \/F/);
  assert.match(source, /PROCESS_OWNERSHIP_MANIFEST_INVALID/);
});


test("Python database URL validator requires one exact database path segment", () => {
  const result = spawnSync("python", ["-c", `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("mf04_identity", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
cases = [
    "postgresql://nusantara_mf04_pgtest:pass@127.0.0.1:5433//nusantarainsight_ai_mf04_pgtest_01",
    "postgresql://nusantara_mf04_pgtest:pass@127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01/extra",
]
for value in cases:
    try:
        module.validate_target(value)
    except SystemExit:
        continue
    raise SystemExit("invalid database path accepted")
`, dbIdentityScript], { encoding: "utf8" });
  if (result.error && result.error.code === "ENOENT") return;
  assert.equal(result.status, 0, result.stderr);
});

test("PowerShell preparation failure diagnostics are structured and sanitized", () => {
  const source = readFileSync(prepareScript, "utf8");
  assert.match(source, /MF04_RUNTIME_DIAGNOSTIC:stage=\{0\};exception=\{1\};errorId=\{2\};line=\{3\};command=\{4\};runtimeCreated=\{5\};junctionCreated=\{6\};cleanup=\{7\}/);
  assert.match(source, /\$bad = @\(Test-ExcludedRuntimePaths -Path \$runtimeDir\)/, "empty validation results must remain an array under StrictMode");
  assert.match(source, /Mf04FailureStage/);
  assert.match(source, /Mf04RuntimeDirectoryCreated/);
  assert.match(source, /Mf04JunctionCreated/);
  assert.match(source, /Mf04CleanupStatus/);
  assert.match(source, /CLEANUP_JUNCTION_REMOVAL_FAILED_RUNTIME_PRESERVED/);
  assert.match(source, /CLEANUP_JUNCTION_STILL_PRESENT_RUNTIME_PRESERVED/);
  assert.match(source, /if \(\$message -notmatch '\^\[A-Z0-9_\]\+\$'\) \{ \$message = 'PREPARATION_FAILED' \}/);
  assert.doesNotMatch(source, /WriteLine\([^\n]*Exception\.ToString\(\)/);
  assert.doesNotMatch(source, /WriteLine\([^\n]*InvocationInfo\.Line/);
});
