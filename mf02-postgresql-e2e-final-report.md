# MF-02 PostgreSQL 18.2 E2E — Final Readiness Report

## Executive result

**IMPLEMENTED — AWAITING AUTHORIZED REMOTE EXECUTION.** The manual GitHub Actions workflow and disposable-cluster bootstrap are present in the working tree, and the DB-free regression gate passes. PostgreSQL 18.2 migration, provisioning, trigger, preflight, and seven-suite behavior have **not** been executed or verified. The workflow must be available on the authorized GitHub ref before GitHub can run it; no commit or push was performed.

## Target and safety contract

The client-side authorized target remains `127.0.0.1:5432/nusantarainsight_ai_test`, schema `public`, runtime role `nusantara_mf02_test`, PostgreSQL `server_version_num=180002`. In the Actions service topology, `127.0.0.1:5432` is the runner's mapped endpoint, while PostgreSQL reports its container interface address. The workflow discovers that address from the sole `postgres:18.2` service container and passes it as a separate expected server identity. The URL target itself is not retargeted.

`lib/mf02-integration-target.mjs` and `ai-service/app/tests/mf02_test_target.py` allow that server-address override only when `GITHUB_ACTIONS=true`, and validate it as IPv4. The strict target, owner, effective privilege, function ACL, membership, object inventory, and `_prisma_migrations` checks remain enabled.

## Work prepared

- `.github/workflows/mf02-postgres-integration.yml`: `workflow_dispatch` only, `ubuntu-latest`, `contents: read`, disposable `postgres:18.2` service with health check, no repository secrets, no production endpoint, and no deployment step.
- `script/bootstrap-mf02-disposable-postgres.sql`: refuses a non-matching service identity or non-empty target/roles; creates isolated migrator/runtime roles and target DB; revokes PUBLIC database CONNECT/CREATE/TEMPORARY inside this disposable cluster; grants only target-scoped connection rights; establishes migrator global default function ACL before migrations; asserts effective privileges and role attributes across visible databases.
- `script/provision-mf02-test-role.sql`: existing runtime DML allowlist provisioning, with mandatory expected server-address identity gate.
- `script/tests/run-mf02-postgres-e2e-suites.sh`: seven opt-in suites run sequentially and fail-fast, with sanitized counts only.
- `script/tests/mf02-trigger-dml-proof.sql`: intended runtime-role proof for valid trigger DML and rejected manual-retry DML, inside a rolled-back transaction and without runtime function EXECUTE.
- `script/verify-mf02-disposable-postgres.sql`: read-only post-run checks for identity/version, owner and role boundaries, all-database effective privileges, function ACL, migration history, disabled triggers, and runtime isolation from Prisma migration history. It now also requires the total migration-history row count to equal the repository migration directory count and rejects any rolled-back or unfinished row.
- `script/tests/mf02-postgres-bootstrap.test.mjs`: DB-free regressions for workflow/bootstrap contract, target-address separation, trigger proof structure, serial suite flags, and final verifier.
- Target-contract plumbing was updated in `mf02-integration-target.json`, `lib/mf02-integration-target.mjs`, `lib/mf02-worker-database-preflight.mjs`, `script/tests/run-mf02-postgresql-preflight.mjs`, `ai-service/app/tests/mf02_test_target.py`, and the four Python plus three Node integration suites so observed server identity is checked consistently.

No existing Git changes were staged, discarded, or overwritten intentionally. The working tree contains many pre-existing MF-01/MF-04 and unrelated changes; this task left them in place.

## Bootstrap and execution order in Actions

1. Start exactly one ephemeral PostgreSQL `18.2` service and verify the service reports `180002`.
2. Install locked Node packages and Python requirements; execute the selected DB-free regressions/unit tests.
3. Discover the service container IPv4 address and verify the server identity from inside that container.
4. Run only the disposable bootstrap as administrator. It revokes PUBLIC database privileges only inside the job's disposable cluster. No shared/local database is used.
5. Apply the complete checked-in Prisma migration chain using `nusantara_mf02_migrator`; run `prisma migrate status`.
6. Provision the runtime role using the approved SQL script and expected server address.
7. Run strict two-client preflight, then runtime trigger DML proof.
8. Run the seven PostgreSQL integration suites serially.
9. Repeat strict runtime preflight and run read-only catalog/migration verification.
10. Upload only the sanitized summary artifact, with seven-day retention. The service container is job-scoped and is discarded with the hosted job.

## Seven PostgreSQL suites

The runner invokes these exact modules/files in sequence. No suite has run against PostgreSQL in this task.

| Order | Suite | Opt-in | Invocation |
|---:|---|---|---|
| 1 | Keyword stage write fencing | `MF02_RUN_POSTGRES_INTEGRATION=1` | `cd ai-service && PYTHON_DOTENV_DISABLED=1 PYTHONPATH=. DATABASE_URL=$MF02_RUNTIME_DATABASE_URL python -B -m unittest -v app.tests.test_keyword_stage_write_fencing_integration` |
| 2 | Insight outbox producer | `MF02_RUN_OUTBOX_INTEGRATION=1` | `cd ai-service && PYTHON_DOTENV_DISABLED=1 PYTHONPATH=. DATABASE_URL=$MF02_RUNTIME_DATABASE_URL python -B -m unittest -v app.tests.test_insight_outbox_producer_integration` |
| 3 | Notification outbox dispatcher | `MF02_RUN_OUTBOX_DISPATCHER_INTEGRATION=1` | `cd ai-service && PYTHON_DOTENV_DISABLED=1 PYTHONPATH=. DATABASE_URL=$MF02_RUNTIME_DATABASE_URL python -B -m unittest -v app.tests.test_notification_outbox_dispatcher_integration` |
| 4 | Notification outbox materializer | `MF02_RUN_OUTBOX_MATERIALIZER_INTEGRATION=1` | `cd ai-service && PYTHON_DOTENV_DISABLED=1 PYTHONPATH=. DATABASE_URL=$MF02_RUNTIME_DATABASE_URL python -B -m unittest -v app.tests.test_notification_outbox_materializer_integration` |
| 5 | Dataset processing stage worker | `MF02_WORKER_STAGE_PG=1` | `DATABASE_URL=$MF02_RUNTIME_DATABASE_URL node --test --test-reporter=tap script/tests/dataset-processing-stage-worker.integration.test.mjs` |
| 6 | Dataset processing stage retry | `MF02_WORKER_STAGE_RETRY_PG=1` | `DATABASE_URL=$MF02_RUNTIME_DATABASE_URL node --test --test-reporter=tap script/tests/dataset-processing-stage-retry.integration.test.mjs` |
| 7 | Keyword summary worker reliability | `MF02_WORKER_RELIABILITY_PG=1` | `DATABASE_URL=$MF02_RUNTIME_DATABASE_URL node --test --test-reporter=tap script/tests/keyword-summary-worker-reliability.integration.test.mjs` |

## Validation performed here

- Explicit DB-free Node regression command covering preflight privilege, membership, entrypoint, flow, target contract, ownership/provisioning, safety, and bootstrap:
  `node --test --test-reporter=spec script/tests/database-preflight-privileges.test.mjs script/tests/database-preflight-membership.test.mjs script/tests/database-preflight-entrypoint.test.mjs script/tests/database-preflight-flow.test.mjs script/tests/mf02-target-contract.test.mjs script/tests/mf02-provision-ownership-guard.test.cjs script/tests/mf02-provisioning-script.test.mjs script/tests/mf02-test-safety.test.mjs script/tests/mf02-postgres-bootstrap.test.mjs`
  **191 passed, 0 failed, 0 skipped.**
- Workflow YAML parsed with the locally available `js-yaml` package: **PASS**.
- No PostgreSQL client, database, service, migration, provisioning, DML fixture, or integration suite was run.
- Python tests were not run locally because a usable project Python interpreter/environment was not available in this Windows session. The workflow installs the declared project requirements and includes the selected DB-free Python tests.
- `bash -n` could not be run locally: launching Bash was denied by the host execution policy. The serial runner is exercised structurally by the Node DB-free regression; actual Bash execution remains for hosted CI.

## Remaining limits and blockers

1. **No PostgreSQL E2E evidence yet.** PostgreSQL behavior of the ACL changes, Prisma migration chain under the non-owner migrator, trigger execution under the runtime role, and all seven suites can only be established by executing the workflow on GitHub-hosted Ubuntu.
2. **Remote workflow execution is pending.** It requires the workflow and supporting files to be available on the authorized GitHub ref. No push/commit authorization was given or used here.
3. **Two legacy checks remain excluded from this explicit gate.** `script/tests/mf02-preflight-readonly.test.cjs` references the unavailable `mf02-preflight-readonly.cjs`; `script/tests/provisioning-target-guard.test.cjs` references the unavailable legacy diagnostic SQL. They were not restored or run. The modern explicit preflight/bootstrap regressions are the current selected gate; whether to retire or replace the legacy checks remains a repository-owner decision.
4. **Scope boundary:** this validates only the seven MF-02 integration suites. It does not establish runtime compatibility of unrelated MF-04 forecast triggers or grant extra runtime privileges for them.
5. **Workflow dependencies are externally hosted actions pinned to major tags (`@v4`), not immutable commit SHAs.** The job has no secrets and only read repository permission, but pinning actions to reviewed SHAs is a separate hardening choice before broadening trigger policy.

## Git and environment integrity

- Branch: `develop`.
- HEAD: `2cff518f623a9c411a90230d40d91f37f7b16a4e`.
- Staged paths: `10` at final inspection.
- No staging, commit, push, merge, checkout, reset, clean, stash, or rebase was performed.
- No local/shared PostgreSQL connection or credential/.env access occurred.
- The staged path count and branch/HEAD were checked at the end. A pre-task staged-content fingerprint was not captured in this continuation, so byte-for-byte equality to an earlier fingerprint is not asserted.

## Recommendation

The implementation and DB-free gate are ready for **authorized GitHub-hosted disposable validation**, but MF-02 is not PostgreSQL-integration-verified or fully verified. Make the workflow available on the approved ref, then run it manually and review the sanitized artifact plus job status. Do not treat local DB-free PASS as E2E PASS.
