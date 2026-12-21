# MF04.7 — Live Integration Test Closeout

**Date:** 2026-12-22
**Scope:** MF04.7.3.3, MF04.7.3.4, MF04.7.3.5 live integration suites and MF04.7.2 isolated runtime shutdown.

## Result

All three live integration suites completed successfully against the disposable PostgreSQL target. The user-provided test output reported zero failures, cancellations, skips, or todos in each suite.

| Suite | Focus | Reported tests | Passed | Failed | Exit code |
|---|---|---:|---:|---:|---:|
| MF04.7.3.3 | SALES dataset upload, persistence, status, idempotency, tenant isolation | 7 | 7 | 0 | 0 |
| MF04.7.3.4 | Daily/weekly forecast generation, persistence, selection, reader API, tenant isolation | 9 | 9 | 0 | 0 |
| MF04.7.3.5 | Insight generation, weekly forecast dependency, persistence, reader contract, tenant isolation | 10 | 10 | 0 | 0 |
| **Total** | | **26** | **26** | **0** | **0** |

## Environment verified during execution

- Database host: `127.0.0.1`
- Database port: `5433`
- Disposable database: `nusantarainsight_ai_mf04_pgtest_01`
- Runtime role: `nusantara_mf04_pgtest`
- PostgreSQL `server_version_num`: `180002` (PostgreSQL 18.2)
- Next.js isolated runtime port: `3100`
- FastAPI isolated runtime port: `8100`
- Runtime directory: `%LOCALAPPDATA%\Temp\mf04-7-2-runtime-c16fcabe690c43e6af056ce3ded00f3a`

The runtime preparation preflight reported the exact disposable database target and confirmed both application ports were available before startup. Runtime startup reported `MF04_RUNTIME_START:OK`, with Next.js and FastAPI process readiness. The test output then showed all three suites passing.

## Provisioning prerequisite

The local Insight provisioning script initially refused the runtime role because `rolinherit` was `true`. The role was changed to `NOINHERIT`; the other checked privileged attributes were already disabled, `rolconfig` was empty, and no role memberships were present. The provisioning script subsequently completed through `COMMIT`.

The three functions were verified with owner `nusantara_mf04_lock_owner` and `prosecdef = true`:

- `mf02_lock_insight_inputs(jsonb)`
- `mf02_lock_insight_generation(text)`
- `mf02_apply_insight_lifecycle(text,jsonb)`

## Runtime shutdown

After all three suites completed, the official isolated-runtime stop script reported `MF04_RUNTIME_STOP:OK`. A subsequent listener check reported:

- Port `3100`: available
- Port `8100`: available

The disposable database was intentionally retained for further testing. This closeout does not claim that the disposable database itself was dropped or that a separate post-run SQL inventory of all fixture rows was performed.

## Acceptance summary

- [x] Isolated runtime preflight passed against the expected disposable database.
- [x] Runtime startup succeeded for Next.js and FastAPI.
- [x] MF04.7.3.3 passed: 7/7.
- [x] MF04.7.3.4 passed: 9/9.
- [x] MF04.7.3.5 passed: 10/10.
- [x] Official runtime shutdown succeeded.
- [x] Ports 3100 and 8100 were confirmed available after shutdown.
- [x] Disposable database retained; no production database was targeted by this test run.

**Overall result: MF04.7.3 live integration suites passed (26/26); isolated runtime shutdown verified.**

## Evidence boundary and remaining work

This report records the live output supplied from the Windows execution environment. It does not independently attest to browser-based dashboard acceptance, a full post-run database fixture inventory, TypeScript production build, or regression suites outside the three named integration files. Those should remain separate acceptance items if required by the MF04 release checklist.
