# MF04.7.2 Runtime Safety Patch

This patch contains replacement files for `script/tests/` plus a new controlled shutdown script.

## Included changes

- Fail-closed temporary runtime cleanup when the `node_modules` junction cannot be removed.
- Runtime manifest path and exact database-target checks before cleanup/startup.
- Cleanup refuses to remove a runtime while a process ownership manifest exists.
- Next.js binds explicitly to `127.0.0.1`.
- All required service prerequisites are checked before the first service process starts.
- Startup failure attempts to stop only process trees created by the current invocation.
- Successful startup records PID, executable path, and process start time in a non-secret ownership manifest.
- New `stop-mf04-isolated-runtime.ps1` validates process identity before stopping owned process trees.
- FastAPI child environment sets `PYTHONDONTWRITEBYTECODE=1`.
- FastAPI startup requires explicit `-AllowDisposableOutboxWrites` because its Outbox dispatcher can write to the disposable database.
- Python database URL validator requires exactly one database path segment.
- Focused tests extended from 10 to 15 cases.

## Apply

Extract the ZIP at the repository root, allowing the files under `script/tests/` to replace the corresponding files. The new stop script will be added.

Do not apply this patch while a runtime created by the old scripts is running. No existing runtime directory is cleaned automatically.

## Validation performed

`node --test script/tests/mf04-7-2-runtime-prep.test.mjs`

Result in the patch-authoring environment: 15 passed, 0 failed.

PowerShell parser/runtime checks were not executable in the patch-authoring environment. Run the PowerShell parser checks on the Windows worktree before full preparation or service startup.

## Start/stop behavior

- Starting Next only: `start-mf04-isolated-runtime.ps1 -RuntimeDirectory <runtime-dir> -Service Next`
- Starting FastAPI requires explicit approval of disposable Outbox writes: `start-mf04-isolated-runtime.ps1 -RuntimeDirectory <runtime-dir> -Service FastApi -AllowDisposableOutboxWrites`
- Starting both requires the same explicit approval: `-Service All -AllowDisposableOutboxWrites`
- Stop only recorded processes: `stop-mf04-isolated-runtime.ps1 -RuntimeDirectory <runtime-dir>`
- Runtime cleanup must happen only after the process ownership manifest has been removed by the stop script.

All database operations remain limited by the exact MF04 target guard. This patch does not run migrations, seeds, or database writes.
