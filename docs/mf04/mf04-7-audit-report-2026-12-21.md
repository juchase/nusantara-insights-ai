# MF04.7 Audit Report — 2026-12-21

## Snapshot and change boundary

- Input snapshot: `main(20261221-144143).zip`.
- The original uploaded ZIP was not modified.
- Work was performed in an extracted local working copy only.
- No GitHub repository, branch, commit, pull request, or remote was changed.
- The archive contains `ai-service.zip`; it was expanded only inside the temporary audit working copy so the AI service source and tests could be inspected.
- This report and the accompanying patch are based on this uploaded snapshot, not on a newer remote state.

## Executive result

The source-level and local Node contract audit is clean after the patch: **166 tests passed, 0 failed**. Python source compilation also passed.

This is not yet a full MF04.7 end-to-end closure. Live Windows process lifecycle, PostgreSQL-backed upload/forecast/Insight integration, and browser-level dashboard verification could not be executed in this environment. Those checks are explicitly marked blocked rather than passed.

## MF04.7.2 — Isolated runtime

### Source review

Reviewed:
- `script/tests/prepare-mf04-isolated-runtime.ps1`
- `script/tests/start-mf04-isolated-runtime.ps1`
- `script/tests/stop-mf04-isolated-runtime.ps1`
- `script/tests/mf04-7-2-runtime-guard.mjs`
- `script/tests/mf04-7-2-db-identity-check.py`

The scripts implement an exact disposable PostgreSQL target guard, service-scoped environment allowlists, loopback-only Next.js/FastAPI binding, HTTP 2xx readiness plus process-liveness checks, invocation-owned rollback, PID/executable/start-time validation for shutdown, and persistent per-service logs. Preparation cleanup is fail-closed around the `node_modules` junction.

### Tests

Command:
```sh
node --test script/tests/mf04-7-2-runtime-prep.test.mjs script/tests/mf04-7-2-runtime-startup.test.mjs
```

Result: **24 passed, 0 failed**.

### Remaining verification

- PowerShell parser/runtime checks are Windows-only and were skipped on this Linux audit host.
- Actual service startup, readiness, induced-failure rollback, and controlled shutdown were not run against the target Windows workstation.
- Therefore MF04.7.2 source contract is verified; live Windows lifecycle is **blocked / not yet verified**.

## MF04.7.3 — Upload, Forecast, Insight, persistence, tenant isolation

Reviewed the opt-in integration suites:
- `script/tests/mf04-7-3-3-dataset.integration.test.mjs`
- `script/tests/mf04-7-3-4-forecast.integration.test.mjs`
- `script/tests/mf04-7-3-5-insight.integration.test.mjs`
- `script/tests/mf04-7-3-service-connectivity.integration.test.mjs`

The tests are guarded to the disposable local database on loopback port 5433 and isolated Next.js/FastAPI ports. The Insight E2E covers daily and weekly SALES_ONLY generation, weekly forecast dependency, persisted D/W contexts, idempotent generation reuse, owner reads, and cross-tenant denial. It does not claim to cover a validated MAPPED_COMBINED lifecycle.

### Local test execution limits

The E2E files could not execute because this audit environment did not have a complete Node dependency installation; `@prisma/client` was unavailable. The attempted dependency installation did not complete. The connectivity suite remained skipped because the opt-in live-runtime flag was not enabled and no local services were running.

Python tests requiring the project runtime also could not collect because required project dependencies such as `Sastrawi` and `psycopg2` were absent, and no `AI_DATABASE_URL` was configured. No database was contacted or modified.

`python -m compileall` over `ai-service/app` passed, confirming Python syntax compilation only; it does not replace runtime tests.

### Confirmed diagnostic gap and patch

FastAPI's `ai-service/app/routes/insight.py` creates a UUID `error_id` and logs a correlated traceback for unexpected Insight generation failures. The Next.js POST route previously collapsed that response to a generic `upstream_http_error`, losing the correlation ID.

The patch now:
- accepts only `code = INSIGHT_INTERNAL_ERROR` plus a syntactically valid UUID;
- logs the safe UUID in the Next.js server log;
- returns `{ diagnostic: { code, errorId } }` to the caller;
- does not forward exception messages, SQL, parameters, credentials, or stack traces.

This is diagnostic propagation only. It does not change persistence, forecast selection, tenant filtering, schema, or successful response shape.

## MF04.7.3.6 — Dashboard and Generate Insight

Reviewed:
- `app/dashboard/page.tsx`
- `app/dashboard/insight/page.tsx`
- `app/api/insights/[productId]/route.ts`
- `lib/dashboard-insight-context.mjs`
- `lib/product-insight-contexts.mjs`
- `lib/insight-reader-context.mjs`
- associated dashboard/context tests.

The current source has two distinct interaction patterns:
- Dashboard overview lazily generates a selected synthetic context (`generationId: null`) and refreshes product contexts.
- The dedicated AI Insight page owns the explicit Generate Insight / Generate Ulang button state.

The reader route scopes the Product to the authenticated tenant, applies explicit frequency/scope/mapping filters, and validates mapping provenance. Dataset mapping eligibility includes PROCESSED datasets and PARTIAL datasets only when accepted rows exist.

Two existing test assertions had become stale relative to this source behavior. They were updated to assert the current lazy-generation split and the accepted PARTIAL dataset rule. No application behavior was changed for those two findings.

### Tests

The combined focused Node contract/unit command covering runtime, upload watermark, forecast contracts, Insight reader/provisioning, dashboard contexts, sentiment availability, mapping provenance, and the new diagnostic contract returned:

**166 passed, 0 failed.**

Browser-level generation, refresh, and route-navigation verification was not possible without the running local app and database.

## Patch contents

The patch contains:
- `app/api/insights/[productId]/route.ts` — safely preserve the FastAPI internal diagnostic code/UUID.
- `script/tests/insight-upstream-diagnostic.test.mjs` — regression assertions for safe diagnostic forwarding.
- `script/tests/insight-generation-request.test.mjs` — align Dashboard tests with overview lazy-generation vs dedicated Insight button behavior.
- `script/tests/insight-reader-context.test.mjs` — assert current PROCESSED/PARTIAL accepted-row mapping rule.

No schema or migration changes are included.

## Final status

| Area | Result |
|---|---|
| MF04.7.2 source and Node contract tests | PASS — 24/24 |
| MF04.7.3 source/unit contract coverage | PASS where covered by the 166-test run |
| MF04.7.3 live PostgreSQL/API integration | BLOCKED — missing Prisma install, disposable DB, and running services |
| MF04.7.3.6 Dashboard source/contract tests | PASS within the 166-test run |
| Dashboard browser acceptance | BLOCKED — no running app/browser session |
| Python syntax compilation | PASS |
| Python runtime tests | BLOCKED — missing project dependencies and DB configuration |
| GitHub writes | NONE |
| Original uploaded ZIP | UNCHANGED |

The patch was applied to a clean verification worktree with `git apply`, then the same focused command was rerun there: **166 passed, 0 failed**. `git apply --check` also passed before application. The patch is therefore syntactically applicable to this snapshot.

The patch is ready for review and local application. Full MF04.7 closure still requires the blocked Windows and disposable-PostgreSQL live checks; this report does not label those checks as passed.
