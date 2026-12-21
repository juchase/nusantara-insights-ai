import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const startScript = fileURLToPath(new URL("./start-mf04-isolated-runtime.ps1", import.meta.url));
const source = readFileSync(startScript, "utf8");

test("startup redirects both service streams to persistent per-service logs", () => {
  assert.match(source, /-RedirectStandardOutput \$stdoutPath/);
  assert.match(source, /-RedirectStandardError \$stderrPath/);
  assert.match(source, /Start-Process -FilePath/);
  assert.match(source, /\.stdout\.log/);
  assert.match(source, /\.stderr\.log/);
  assert.match(source, /function Redact-IsolatedServiceLogs/);
  assert.match(source, /WriteAllText\(\$path, \$content/);
  assert.match(source, /\[REDACTED\]/);
});

test("readiness checks require a live process and a successful 2xx HTTP response", () => {
  assert.match(source, /function Wait-IsolatedServiceReady/);
  assert.match(source, /\$Entry\.Process\.HasExited/);
  assert.match(source, /Invoke-WebRequest -Uri \$Url/);
  assert.match(source, /StatusCode -ge 200 -and \[int\]\$response\.StatusCode -lt 300/);
  assert.match(source, /\$ServiceName\.ToUpperInvariant\(\) \+ '_PROCESS_EXITED_BEFORE_READY'/);
  assert.match(source, /\$ServiceName\.ToUpperInvariant\(\) \+ '_READINESS_TIMEOUT'/);
  assert.match(source, /api\/health/);
  assert.match(source, /openapi\.json/);
});

test("ownership manifest and success marker are written only after requested services are ready", () => {
  const readiness = source.indexOf("Wait-IsolatedServiceReady -Entry");
  const manifest = source.indexOf("Write-ProcessOwnershipManifest -Directory $prepared");
  const success = source.indexOf("MF04_RUNTIME_START:OK");
  assert.ok(readiness > 0);
  assert.ok(manifest > readiness);
  assert.ok(success > manifest);
  assert.match(source, /PROCESS_READY:PID=/);
  assert.doesNotMatch(source, /PROCESS_STARTED:PID=/);
});

test("startup failure rolls back only invocation-owned process trees and retains diagnostics", () => {
  assert.match(source, /Stop-InvocationOwnedProcessTree -Process \$startedProcesses\[\$index\]\.Process/);
  assert.match(source, /Redact-IsolatedServiceLogs -Entry \$startedProcesses\[\$index\]\.Logs/);
  assert.match(source, /\$logDirectory = Join-Path \$prepared 'logs'/);
  assert.doesNotMatch(source, /Remove-Item[^\n]*\$logDirectory/);
  assert.match(source, /taskkill\.exe/);
});

test("PowerShell startup script parses on Windows", () => {
  if (process.platform !== "win32") return;
  const result = spawnSync("powershell.exe", [
    "-NoProfile", "-Command",
    `$tokens=$null; $errors=$null; [System.Management.Automation.Language.Parser]::ParseFile('${startScript.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors) | Out-Null; if ($errors.Count) { $errors | ForEach-Object { $_.ToString() }; exit 1 }`,
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test("isolated Next startup opts out of Turbopack because node_modules is an external junction", () => {
  assert.match(source, /'dev', '--webpack', '--hostname', '127\.0\.0\.1'/);
  assert.doesNotMatch(source, /'--turbo(?:pack)?'/);
});


test("startup does not rewrite redirected logs while services are running", () => {
  const activeRedaction = source.indexOf("foreach ($entry in $startedProcesses) { Redact-IsolatedServiceLogs");
  const manifestWrite = source.indexOf("Write-ProcessOwnershipManifest -Directory $prepared");
  assert.equal(activeRedaction, -1);
  assert.ok(manifestWrite > 0);
  assert.match(source, /Do not rewrite redirected log files while child processes still hold their/);
});

test("startup failure emits sanitized stage and exception diagnostics", () => {
  assert.match(source, /MF04_RUNTIME_DIAGNOSTIC:stage=\$failureStage;exception=\$exceptionType;errorId=\$errorId;line=\$lineNumber;command=\$commandName/);
  assert.match(source, /OWNERSHIP_RECORD_CREATION/);
  assert.match(source, /OWNERSHIP_MANIFEST_WRITE/);
  assert.match(source, /SUCCESS_REPORTING/);
});
