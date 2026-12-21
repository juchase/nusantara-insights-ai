# MF04.7.2.6 — Startup observability and readiness patch

## Files

Copy the two files in this patch to the matching repository paths:

- `tests/start-mf04-isolated-runtime.ps1` → `script/tests/start-mf04-isolated-runtime.ps1`
- `tests/mf04-7-2-runtime-startup.test.mjs` → `script/tests/mf04-7-2-runtime-startup.test.mjs`

This patch does not change application code, database schema, migrations, seeds, production configuration, or model/forecast behavior.

## What changes

- Next.js stdout/stderr are written to `logs/next.stdout.log` and `logs/next.stderr.log` under the isolated runtime directory.
- FastAPI stdout/stderr are written to `logs/fastapi.stdout.log` and `logs/fastapi.stderr.log` under the isolated runtime directory.
- Child processes receive only their already-defined isolated environment allowlist. The launcher temporarily swaps its process environment while `Start-Process` creates each child, then restores the original environment in a `finally` block.
- Startup polls `http://127.0.0.1:3100/api/health` for Next and `http://127.0.0.1:8100/openapi.json` for FastAPI. Only HTTP 2xx is accepted.
- Startup checks child process liveness and fails on early exit or bounded readiness timeout.
- On failure, only process trees created by this invocation are rolled back. Logs and the isolated runtime directory are preserved.
- The process ownership manifest and `MF04_RUNTIME_START:OK` are emitted only after every requested service is ready.
- Known sensitive environment values are redacted from captured startup logs after readiness or rollback.
- Existing loopback binding, exact MF04 DB identity validation, and explicit `-AllowDisposableOutboxWrites` requirement remain in place.

## Focused tests

From the repository root:

```powershell
node --test script/tests/mf04-7-2-runtime-prep.test.mjs script/tests/mf04-7-2-runtime-startup.test.mjs
```

The new test file includes static contract checks and a Windows-only PowerShell parser check. On non-Windows systems, the parser check is skipped by design.

## Important execution boundary

The patch was tested in this build environment with the Node tests. The PowerShell runtime was not executed here because this environment does not provide Windows PowerShell. Do not restart MF04 services until the focused tests and Windows PowerShell parser check pass on the target machine.

After applying, inspect logs before attempting another E2E start. The startup command still requires the same explicit disposable-DB Outbox approval previously granted:

```powershell
-AllowDisposableOutboxWrites
```

This approval is intended only for the dedicated disposable MF04 database on `127.0.0.1:5433`; do not redirect it to port `5432`.
