# MF04.7 — Integration and Dashboard Documentation

> Consolidated from the 16 uploaded MF04.7 patch notes. This document is a documentation consolidation, not an independent source-code audit. Test counts and implementation claims below are reported by the supplied patch notes and must be checked against the current `main` worktree before being treated as current release evidence.

## Scope and status

MF04.7 covers isolated runtime preparation/startup, service connectivity and internal authentication, dataset upload integration, forecast integration, Insight generation/persistence/reading, and Dashboard context handling.

The uploaded notes describe implementation and test contracts for MF04.7.2.4–7.2.7 and MF04.7.3.1–7.3.6. They do not include the actual PowerShell/JavaScript/Python source files, final TAP outputs, or current Git diff. Therefore this document records the documented contract and known limitations; it does not assert that every patch is currently present in `origin/main`.

## MF04.7.2 — Isolated runtime safety and observability

### Preparation

The preparation workflow is fail-closed:
- Runtime cleanup must preserve the runtime directory if junction removal fails.
- The runtime manifest and exact database target are checked before cleanup/startup.
- A runtime with a process ownership manifest must not be cleaned.
- Preparation diagnostics are sanitized and must not expose environment values, URLs, passwords, secrets, exception messages, or filesystem paths.
- Empty results from excluded-path validation must remain an empty array under PowerShell strict mode. The documented fix is to wrap the result in an array subexpression: `@(Test-ExcludedRuntimePaths -Path $runtimeDir)`.

The preparation diagnostic patch describes a read-only database identity preflight and no service startup, migration, seed, or database write.

### Startup and readiness

The startup workflow:
- Binds Next.js to loopback and checks `http://127.0.0.1:3100/api/health`.
- Checks FastAPI at `http://127.0.0.1:8100/openapi.json`.
- Accepts only HTTP 2xx, checks child-process liveness, and uses bounded readiness polling.
- Captures service stdout/stderr in the isolated runtime logs.
- Records process ownership only after all requested services are ready.
- Rolls back only process trees created by the current invocation on startup failure.
- Preserves logs and the runtime directory on failure.
- Requires explicit `-AllowDisposableOutboxWrites` when FastAPI's Outbox dispatcher may write to the disposable database.
- Uses exact disposable database identity validation; the documented target is `127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01`, never port 5432.

The 7.2.7 follow-up specifically removes success-path rewriting of stdout/stderr files while the child processes still hold redirected handles. Failure-path redaction is best-effort after owned process trees stop. It adds sanitized stage diagnostics without exception messages, environment values, URLs, or secrets.

### Controlled shutdown

Shutdown must validate process identity using the recorded ownership manifest before stopping owned process trees. Runtime cleanup is permitted only after the stop workflow removes the ownership manifest. Do not manually kill processes or delete runtime directories as a substitute.

### Focused validation described by notes

- `node --test script/tests/mf04-7-2-runtime-prep.test.mjs`
- `node --test script/tests/mf04-7-2-runtime-prep.test.mjs script/tests/mf04-7-2-runtime-startup.test.mjs`
- Run the Windows PowerShell parser checks on the target Windows worktree. The patch-authoring environment did not execute Windows PowerShell, so those checks are not proven by the uploaded notes.

## MF04.7.3.1–7.3.2 — Service connectivity and internal authentication

The opt-in live suite targets loopback Next.js/FastAPI services on ports 3100/8100. It checks:
1. Next.js health contract.
2. Protected products API rejects unauthenticated access.
3. FastAPI health and OpenAPI availability.
4. Shared internal client blocks missing secret before network access.
5. FastAPI rejects an incorrect secret.
6. A valid internal secret reaches a read-only product lookup, expected to return 404 for a random probe product.

The live test is skipped unless explicitly enabled. It must not print or serialize `INTERNAL_API_SECRET`.

## MF04.7.3.3 — Dataset upload integration

The opt-in live test exercises the actual Next.js SALES CSV upload route against the disposable MF04 database. The documented coverage includes unauthenticated rejection, authenticated upload, partial-import accounting, Dataset and DatasetUploadRun finalization, batch ledger reconciliation, Product/Sales persistence, durable downstream D/W forecast and D Insight stage creation, status ownership isolation, idempotency, and cleanup scoped to generated fixture IDs.

The test's documented target is exactly `127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01`, role `nusantara_mf04_pgtest`, with Next.js on loopback port 3100. It creates temporary fixture records and does not truncate tables, drop schemas, run migrations, or touch port 5432.

Important boundary: this test proves downstream stages are enqueued; it does not prove forecast or Insight workers execute them.

## MF04.7.3.4 — Forecast integration

The opt-in live test exercises the authenticated application path from Next.js forecast route through FastAPI Forecasting V2 and PostgreSQL persistence/read APIs. The documented fixture has 140 daily observations aligned to 20 ISO weeks.

Coverage includes authentication, invalid frequency rejection, daily seven-step and weekly four-step forecasts, independent D/W prediction and selection persistence, read API consistency, tenant isolation, and fixture cleanup.

Important boundary: the note explicitly says this manual forecast endpoint test does not prove queued `DatasetProcessingStage` workers execute. Worker lifecycle/provenance must be evidenced separately.

## MF04.7.3.5 — Insight integration and persistence

The final integration-test note describes opt-in `POST` generation and `GET` reader tests covering:
- authentication and request validation for frequency, scope, and mapping context;
- tenant isolation;
- daily and weekly `SALES_ONLY` generation using saved Forecasting V2 contexts;
- weekly forecast preparation dependency;
- persisted Insight rows, distinct D/W contexts, generation keys, and notification outbox lifecycle events;
- canonical reuse for an unchanged daily request;
- explicit D/W reader responses.

The test is guarded to the disposable database and loopback Next.js service. It uses generated fixtures and scoped cleanup. It does not claim to validate a real `MAPPED_COMBINED` lifecycle with validated ProductMapping provenance, nor does it inject an upstream outage.

### Disposable PostgreSQL helper provisioning

The provisioning note documents three reviewed helper functions:
- `public.mf02_lock_insight_inputs(jsonb)`
- `public.mf02_lock_insight_generation(text)`
- `public.mf02_apply_insight_lifecycle(text,jsonb)`

The SQL is restricted to the disposable database on `127.0.0.1:5433`, PostgreSQL 18.2, with a restricted runtime role and a dedicated non-login function-owner role. It checks ownership, `SECURITY DEFINER`, fixed `search_path`, execution privileges, and absence of PUBLIC execution.

Do not execute this SQL against production or port 5432. The note describes a prior transaction rollback caused by a failed ACL assertion; it says the later provisioning revision fixes the assertion. Current database state must be checked before any rerun.

### Diagnostic-only patch distinction

The uploaded `MF04.7.3.5-DIAGNOSTIC` note is explicitly diagnostic-only and is not the final fix. It describes safe opaque error IDs and correlated server-side tracebacks. Do not treat it as a final patch instruction or assume it is the currently deployed error contract.

## MF04.7.3.6 — Dashboard Insight contexts

The supplied notes describe these changes:

### Context availability
- Eligible SALES products expose missing daily and weekly `SALES_ONLY` generation options when sales rows exist.
- Persisted contexts are preserved and not duplicated.
- `MAPPED_COMBINED` is offered only when validated daily mapping provenance exists; no mapping is invented.
- Dashboard lazily generates the explicitly selected frequency/scope and reloads product contexts.

### Dashboard stale-render protection
Insight cards and sentiment/risk visualizations are gated by the loaded selected-context key. Forecast values and metadata are gated by product/frequency/refresh identity. Complaint results are gated by the selected mapped Review product. The note reports 42 expected tests for its listed dashboard/context suite, but also says TypeScript checking was not run in the snapshot environment.

### Generate button behavior
The earlier dynamic-label note is superseded by the later generation-button fix. The later note says the visible AI Insight page is `app/dashboard/insight/page.tsx`, not only `app/dashboard/page.tsx`.

The intended behavior is:
- `Generate Insight` when the exact product/frequency/scope/mapping context has no persisted generation ID.
- `Generate Ulang` when that exact context has a persisted generation ID.
- `Memproses...` while generation is in progress.

Synthetic options with `generationId: null` must not be treated as persisted Insight rows. After successful generation, the persisted response ID replaces the synthetic context entry.

### Insight response contract
The canonical generator response must include:
- `id`: persisted Insight row ID;
- `freq`: frequency from the persisted row;
- `productMappingId`: validated mapping ID or null for `SALES_ONLY`.

The note reports unit assertions for both `SALES_ONLY` and `MAPPED_COMBINED`; it prescribes a unit test and a live verification of a non-empty persisted ID.

## Known evidence gaps and limitations

1. The uploaded materials are patch README files, not the actual changed source files. They cannot prove the current `main` tree contains every described implementation.
2. Test counts in patch notes are expected or patch-authoring-environment results, not a substitute for final local test logs.
3. Windows PowerShell parser/runtime validation was not performed in the patch-authoring environment for the 7.2.6/7.2.7 startup patches.
4. Dataset upload integration proves stage creation, not worker execution.
5. Forecast integration proves manual forecast generation, not queued worker execution.
6. Insight integration is `SALES_ONLY`; it does not validate a full mapped-combined lifecycle.
7. Dashboard patch notes state TypeScript checking was not run in the snapshot environment.
8. The disposable helper SQL must remain restricted to its exact local test database.

## Recommended repository organization

Use one maintained document for the final contract and retain the patch README files only as historical provenance if their details are still useful. Prefer moving patch-specific instructions to an archive directory (for example `docs/archive/mf04/patch-notes/`) rather than leaving many root-level README files. Do not delete them until their source patches, corresponding commits, and final test evidence have been reconciled.

## Pre-closure checklist

- [ ] Compare every described file against current `main` and the pushed commits.
- [ ] Confirm the runtime preparation/startup/stop scripts exist at the documented paths.
- [ ] Run Node focused tests and PowerShell parser checks on Windows.
- [ ] Confirm isolated DB guard and process ownership behavior from current scripts.
- [ ] Verify dataset integration and forecast integration logs, retaining the worker-execution boundary.
- [ ] Verify MF04.7.3.5 integration output and disposable helper-function ACLs.
- [ ] Run `npx tsc --noEmit` and the focused MF04.7.3.6 tests in the local worktree.
- [ ] Verify the later generation-button fix and response contract are present in both UI entry points and FastAPI.
- [ ] Record final test logs and commit references.
- [ ] Keep all secrets, production database targets, and customer data out of the archive.
