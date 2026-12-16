import assert from "node:assert/strict";
import test from "node:test";
import { BoundedProcessLogs, formatNextFailure } from "../e2e/process-logs.mjs";

test("process log capture keeps only the configured tail per stream", () => {
  const logs = new BoundedProcessLogs({ maxBytes: 8 });
  logs.append("stderr", "123456");
  logs.append("stderr", "7890");
  logs.append("stdout", "abcdefghi");
  assert.equal(Buffer.byteLength(logs.get("stderr")), 8);
  assert.equal(logs.get("stderr"), "34567890");
  assert.equal(logs.get("stdout"), "bcdefghi");
});

test("process log capture redacts configured secrets and sensitive headers", () => {
  const logs = new BoundedProcessLogs({
    maxBytes: 1024,
    env: { DATABASE_URL: "postgres://user:password@127.0.0.1/db", NEXTAUTH_SECRET: "session-secret" },
  });
  logs.addSecret("fixture-cookie-value");
  logs.append("stderr", "DATABASE_URL=postgres://user:password@127.0.0.1/db\nCookie: fixture-cookie-value\nNEXTAUTH_SECRET=session-secret\n{\"cookie\":\"fixture-cookie-value\"}");
  const result = logs.get("stderr");
  assert.doesNotMatch(result, /postgres:\/\/|password|fixture-cookie-value|session-secret/);
  assert.match(result, /DATABASE_URL=\[REDACTED\]/);
  assert.match(result, /Cookie[=:]\[REDACTED\]/i);
  assert.doesNotMatch(result, /fixture-cookie-value/);
  assert.match(result, /NEXTAUTH_SECRET=\[REDACTED\]/);
});

test("redaction handles sensitive values split across output chunks", () => {
  const logs = new BoundedProcessLogs({ maxBytes: 1024, env: { INTERNAL_API_SECRET: "internal-secret-value" } });
  logs.append("stderr", "INTERNAL_API_SEC");
  logs.append("stderr", "RET=internal-secret-value");
  assert.doesNotMatch(logs.get("stderr"), /internal-secret-value/);
  assert.match(logs.get("stderr"), /INTERNAL_API_SECRET=\[REDACTED\]/);
});

test("Next.js failure formatting preserves status and bounded stream tails", () => {
  const logs = new BoundedProcessLogs();
  logs.append("stderr", "build failed");
  logs.append("stdout", "startup detail");
  const formatted = formatNextFailure({
    reason: "Next.js server exited before becoming ready",
    code: 1,
    signal: null,
    logs,
  });
  assert.match(formatted, /exit code 1/);
  assert.match(formatted, /Last stderr:\nbuild failed/);
  assert.match(formatted, /Last stdout:\nstartup detail/);
  assert.match(formatNextFailure({ reason: "server ended", code: null, signal: "SIGTERM", logs }), /signal SIGTERM/);
  assert.match(formatNextFailure({ reason: "readiness timeout", code: null, signal: null, logs }), /process still running/);
});
