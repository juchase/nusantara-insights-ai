# MF04.7.2.7 — Startup finalization diagnostics patch

## Files

- `tests/start-mf04-isolated-runtime.ps1`
- `tests/mf04-7-2-runtime-startup.test.mjs`

## Changes

1. Removes the success-path attempt to rewrite stdout/stderr log files while Next.js and FastAPI still hold redirected file handles open. On Windows, rewriting an actively redirected file can fail with a sharing violation after both services have already passed HTTP readiness.
2. Keeps log redaction on failure, after invocation-owned process trees have been stopped. Redaction failure is best-effort and cannot mask the primary startup diagnostic.
3. Adds explicit startup stage tracking for environment validation, runtime validation, DB identity, process launch, readiness, ownership-record creation, manifest write, and success reporting.
4. Emits a sanitized `MF04_RUNTIME_DIAGNOSTIC` line containing stage, exception type, safe error ID, line number, and command name. It does not print exception messages, environment values, URLs, or secrets.
5. Adds regression tests for no active-log rewrite and sanitized stage diagnostics.

## Scope and safety

- No application/business logic, schema, migration, production configuration, or database changes.
- Does not start services or connect to a database.
- Does not perform Git operations.
- Existing rollback remains limited to process objects created by the current startup invocation.

## Apply

Extract the two files into the repository root, preserving the `tests/` directory path under `script/tests` if that is where the current MF04 scripts reside. In this project the uploaded archive stores these scripts under `tests/`; place them at:

- `script/tests/start-mf04-isolated-runtime.ps1`
- `script/tests/mf04-7-2-runtime-startup.test.mjs`

Then run the focused tests from the repository root:

```powershell
node --test script/tests/mf04-7-2-runtime-prep.test.mjs script/tests/mf04-7-2-runtime-startup.test.mjs
```
