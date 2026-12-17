# MF-02 final patch audit — 18 December 2026

## Input and scope

This patch bundle was derived from the uploaded `main(9).zip`. The archive contained a nested `ai-service.zip`; its source tree has been expanded into `ai-service/` so the delivered repository has the requested layout.

The original archive also contained `.git/`. Git metadata is deliberately excluded from the delivery archive. Environment files, dependency caches, build output, and nested archives are also excluded.

## Confirmed source-level finding and patch

The mapping history trigger `mf02_mapping_event_stale()` originally inserted the immutable mapping status event and directly updated `Insight`. The runtime role is intentionally denied `UPDATE` on `Insight`, so a `VALIDATED -> REVOKED` transition could fail at the trigger.

The provisioning patch now recreates that trigger function as a `SECURITY DEFINER` function owned by the existing `NOLOGIN` role `nusantara_mf02_lock_owner`, with a fixed search path. The owner receives only:
- the exact `INSERT` columns needed for `ProductMappingStatusEvent`;
- `USAGE` on `MappingActorType`;
- the already allowlisted lifecycle columns on `Insight`.

The trigger only stales combined insights when the transition is `VALIDATED -> REVOKED`. Runtime `Insight` privileges remain read-only. `PUBLIC` execute is revoked from the trigger function. The target owner allowlist and provisioning ownership checks explicitly account for this function.

A focused static regression test was added to `mf02-provisioning-script.test.mjs`; the shared target contract test was updated for the new trigger-function owner.

## Validation performed in this environment

Passed:
- Focused static batch: 35/35 tests passed across provisioning, target contract, bootstrap, mapping policy, and mapping route contracts.
- `mf02-test-safety.test.mjs` was attempted separately but could not complete because this extracted working directory intentionally has no `node_modules` / `@prisma/client`. This is an environment/dependency limitation, not a claimed pass.

Not performed:
- PostgreSQL migration/provisioning execution.
- Runtime `VALIDATED -> REVOKED` trigger execution.
- Re-running the previously reported provisioning, trigger DML proof, Product Mapping E2E, Worker PostgreSQL integration, or regression suites.

## Remaining release gate

The SECURITY DEFINER trigger patch is source-reviewed and has static coverage, but must still be exercised against the disposable PostgreSQL target before it is called runtime-verified. The five requested audit areas (tenant isolation, mapping lifecycle, insight staleness/versioning, idempotency/concurrency, cleanup/data integrity) remain subject to the complete final review and runtime test gate; this document does not mark them all closed.
