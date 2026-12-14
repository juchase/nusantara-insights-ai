# MF-02 Final Pre-Execution Audit

## Verdict

**NOT READY** for immediate GitHub Actions dispatch. The implementation reviewed here is scoped to a disposable GitHub-hosted PostgreSQL service and no source-level bypass of the strict preflight was found. However, the workflow file is currently untracked in the local `develop` working tree and is not available on the GitHub default branch. GitHub documents that `workflow_dispatch` is accepted only when the workflow file exists on the default branch. The workflow must first be published through the repository’s authorized integration process; no such Git operation was performed in this audit. [GitHub `workflow_dispatch` requirements](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)

This audit does **not** claim PostgreSQL E2E verification. Database behavior, migration execution as a non-owner, ACL effects, and runtime trigger behavior remain unverified until the remote job runs.

## Repository baseline and scope

- Worktree: `C:\skripsi\nusantara_insights_ai_develop`
- Branch: `develop`
- HEAD: `2cff518f623a9c411a90230d40d91f37f7b16a4e`
- Staged paths: `10`
- The working tree contains numerous existing staged, unstaged, and untracked changes across MF-01, MF-04, MF-02, and unrelated files. This audit made no changes to them. The E2E-specific files reviewed are listed below; unrelated repository diffs were not re-audited as part of this target-specific review.
- No database connection, PostgreSQL command, provisioning, migration, fixture DML, integration suite, or credential/.env access occurred.
- No Git index or history operation was performed.

## Per-check result

| Check | Result | Evidence and limit |
|---|---|---|
| Branch, HEAD, staged count | PASS | Read-only Git inspection returned the baseline above. No Git mutation was run. |
| Workflow YAML and target JSON syntax | PASS | `js-yaml` parsed `.github/workflows/mf02-postgres-integration.yml`; `mf02-integration-target.json` parsed as JSON. |
| JavaScript syntax | PASS | `node --check` passed for the target loader, preflight module, preflight runner, and three Node PostgreSQL integration files. |
| DB-free regression gate | PASS | Explicit command below: 191 passed, 0 failed, 0 skipped. This is static/fake-adapter evidence only. |
| Manual workflow availability now | BLOCKED | `.github/workflows/mf02-postgres-integration.yml` is `??` (untracked). GitHub requires the workflow file on the default branch for `workflow_dispatch`; remote default branch/ref was not accessed. |
| Local/shared/production database isolation | PASS (source review) | Workflow defines only a `postgres:18.2` job service and fixed loopback client URLs; bootstrap/provision/final SQL execute with `docker exec` against the identified service container. No remote or local DB access was made during this audit. |
| Effective runtime privilege contract | PASS (source review) | Bootstrap revokes PUBLIC CONNECT/CREATE/TEMPORARY across its `pg_database` catalog, grants runtime CONNECT only on target, and asserts effective privileges. Existing strict preflight checks effective CREATE/TEMPORARY across all visible databases. Actual PostgreSQL outcome is BLOCKED pending CI. |
| Migrator/runtime separation | PASS (source review) | Bootstrap creates both roles as NOINHERIT, non-admin login roles with no membership, owns target DB as `postgres`, and grants migrator schema CREATE but no database CREATE. Runtime remains a distinct DML role. PostgreSQL migration success is BLOCKED pending CI. |
| Function default ACL before first migration | PASS (ordering review) | Bootstrap connects as migrator to the target and executes global `ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ... FROM PUBLIC` at `script/bootstrap-mf02-disposable-postgres.sql:69-83`; `prisma migrate deploy` follows at workflow lines 133-138. Actual catalog/effective results are BLOCKED pending CI. |
| Trigger DML without runtime EXECUTE | PASS (design), BLOCKED (runtime proof) | `mf02-trigger-dml-proof.sql` checks runtime identity/no EXECUTE, performs valid DML, expects P0001 on invalid manual retry, and ends with ROLLBACK. PostgreSQL docs say a trigger runs as the queuing role unless `SECURITY DEFINER`; the MF-02 actor-guard body validates values and raises exceptions. Only remote execution can prove the actual permission interaction. [PostgreSQL trigger behavior](https://www.postgresql.org/docs/18/trigger-definition.html) |
| Seven suites share runtime target and run serially | PASS (source review) | The runner supplies the same `MF02_RUNTIME_DATABASE_URL` and server-address identity to four Python and three Node suites, in fixed sequence; each opt-in flag is set only for its own process. |
| Final migration inventory check | PASS (static) | The repository has 46 migration directories and each contains `migration.sql`. Workflow counts directories; final verifier requires applied count and total row count to equal that count, and rejects rolled-back/unfinished rows. `prisma migrate status` also runs before runtime provisioning. Actual application is BLOCKED pending CI. |
| Legacy test files | BLOCKED, excluded | `mf02-preflight-readonly.test.cjs` exists but requires missing `mf02-preflight-readonly.cjs`. `provisioning-target-guard.test.cjs` exists but reads missing `mf02/diagnose-constraints-checksums.sql`. Neither is in the explicit workflow test list. They were left untouched; broad test discovery should remain avoided pending an owner decision. |
| Bash / PostgreSQL SQL execution validation | BLOCKED by scope/tool availability | Bash launch was denied by this Windows host’s execution policy; SQL was not sent to a PostgreSQL parser/server. The DB-free Node suite statically checks runner/workflow contracts, not Bash or PostgreSQL semantics. |

### DB-free command run

`node --test --test-reporter=spec script/tests/database-preflight-privileges.test.mjs script/tests/database-preflight-membership.test.mjs script/tests/database-preflight-entrypoint.test.mjs script/tests/database-preflight-flow.test.mjs script/tests/mf02-target-contract.test.mjs script/tests/mf02-provision-ownership-guard.test.cjs script/tests/mf02-provisioning-script.test.mjs script/tests/mf02-test-safety.test.mjs script/tests/mf02-postgres-bootstrap.test.mjs`

Result: **191 passed, 0 failed, 0 skipped**. The integration opt-in flags were unset for this run. The suite uses the preflight fake adapter and static checks; it does not establish PostgreSQL behavior.

## Actual source reviewed

- Workflow: `.github/workflows/mf02-postgres-integration.yml`
- Bootstrap: `script/bootstrap-mf02-disposable-postgres.sql`
- Runtime provisioning: `script/provision-mf02-test-role.sql`
- Trigger proof: `script/tests/mf02-trigger-dml-proof.sql`
- Final verifier: `script/verify-mf02-disposable-postgres.sql`
- Serial runner: `script/run-mf02-postgres-e2e-suites.sh`
- Target/preflight: `mf02-integration-target.json`, `lib/mf02-integration-target.mjs`, `lib/mf02-worker-database-preflight.mjs`, `script/tests/run-mf02-postgresql-preflight.mjs`, `ai-service/app/tests/mf02_test_target.py`
- PostgreSQL suite tests: `ai-service/app/tests/test_keyword_stage_write_fencing_integration.py`, `ai-service/app/tests/test_insight_outbox_producer_integration.py`, `ai-service/app/tests/test_notification_outbox_dispatcher_integration.py`, `ai-service/app/tests/test_notification_outbox_materializer_integration.py`, `script/tests/dataset-processing-stage-worker.integration.test.mjs`, `script/tests/dataset-processing-stage-retry.integration.test.mjs`, `script/tests/keyword-summary-worker-reliability.integration.test.mjs`
- Regression tests: preflight privilege/membership/entrypoint/flow, target contract, provisioning ownership/script, test safety, and `script/tests/mf02-postgres-bootstrap.test.mjs`.

## Sequence and safety findings

1. **Service:** workflow lines 21-34 starts `postgres:18.2` with health check and job-scoped service lifecycle. No persistent volume is declared. `POSTGRES_HOST_AUTH_METHOD=trust` avoids stored credentials in the one-job disposable service; the runner has no repository secrets and `permissions` is `contents: read`.
2. **Identity:** workflow lines 93-122 requires exactly one matching service container and checks `server_version_num=180002`. It sets client URLs only to `127.0.0.1:5432/nusantarainsight_ai_test`; service IP is a separate expected server identity passed to the gate.
3. **Bootstrap:** lines 124-131 invokes only the discovered container. The SQL identity gate runs before role/ACL changes. The SQL revokes PUBLIC database CONNECT/CREATE/TEMPORARY only inside this disposable cluster, then grants target-scoped privileges and checks effective rights across all `pg_database` rows, including `template0`.
4. **`template0`:** source iterates `pg_database`, so it is included even though it is not connectable. PostgreSQL documentation says `template0` should not be changed after cluster initialization and is normally `datallowconn=false`; the bootstrap changes its database ACL in this disposable cluster to satisfy the strict all-database CONNECT/CREATE/TEMPORARY contract. This is intentionally isolated and does not modify any shared instance, but remains a PostgreSQL runtime behavior to confirm in CI. [PostgreSQL template database guidance](https://www.postgresql.org/docs/18/manage-ag-templatedbs.html)
5. **Global function defaults:** the target-database global default ACL is changed as `nusantara_mf02_migrator` before migration deployment. PostgreSQL documents that global defaults apply to objects created in the database and that per-schema default revokes cannot cancel global grants; the global revoke is therefore the relevant control. [PostgreSQL `ALTER DEFAULT PRIVILEGES`](https://www.postgresql.org/docs/18/sql-alterdefaultprivileges.html)
6. **Migrations:** workflow lines 133-138 runs full `prisma migrate deploy` and `migrate status` with the migrator URL. Static migration scan found no `CREATE DATABASE`, `CREATE EXTENSION`, ownership transfer, concurrent index creation, or explicit function `SECURITY DEFINER`; the earliest MF-02 migration creates temporary tables, and migrator has TEMPORARY only on the target. This supports feasibility but cannot prove Prisma 5.22/PostgreSQL 18.2 success.
7. **Runtime role:** workflow lines 140-147 provisions after migrations. Runtime gets no CREATE, TEMPORARY, migration-history privilege, or function EXECUTE in the reviewed allowlist. `script/provision-mf02-test-role.sql` performs effective privilege assertions inside a transaction; the repeat preflight after suites checks for drift.
8. **Trigger:** workflow lines 155-175 runs the proof as `nusantara_mf02_test`, expects valid initial-attempt insert success and a specific P0001 for an invalid manual retry, and rolls back fixture DML. PostgreSQL requires EXECUTE when creating a trigger, which the migration owner has, while trigger firing uses the queued role for invoker-security functions. The proof is well-targeted, but only CI can verify the function's actual runtime behavior. [PostgreSQL `CREATE TRIGGER`](https://www.postgresql.org/docs/18/sql-createtrigger.html), [trigger execution role](https://www.postgresql.org/docs/18/trigger-definition.html)
9. **Seven suites:** runner lines 68-74 uses the same runtime URL, and CI runs that script at workflow line 179. The four Python modules derive expected identity from the shared JSON/CI-only server address; the Node suites compare the same contract and observed endpoint.
10. **Final verification:** workflow lines 187-196 computes the repository directory count (46) and passes it to the read-only verifier. The verifier checks target identity/version, owners, roles/membership, effective privileges across databases, function ACL, migration history, runtime `_prisma_migrations` isolation, and enabled application triggers. This count is not a runtime PASS until the SQL executes on PostgreSQL.

## Security and remaining risks

- No connection path points to the local/shared database, staging, production, or ports 5433/5434. All SQL calls are `docker exec` to the service container found by the workflow; a uniqueness assertion fails if there is not exactly one matching container.
- No `.env`, password, token, or credential was read or printed. The workflow uses no secrets and its connection URLs contain no password.
- The bootstrap intentionally edits PUBLIC database ACLs inside the disposable service cluster only. No other user/database ACL or ownership is changed by the scripts reviewed.
- Actions are referenced by major tags (`@v4`), not full immutable commit SHAs. With no secrets and read-only repository token, impact is bounded, but SHA pinning is a supply-chain hardening item before broadening workflow triggers.
- Python/Prisma/PostgreSQL migrations and Bash runner have not been executed in this environment. Do not treat static passes as proof that the migrations, strict preflight, trigger proof, or seven suites will pass.
- Two legacy tests remain blocked by absent dependency files and are intentionally not run. They do not appear in the explicit workflow command list.

## Remote execution prerequisite and exact steps

**Current state cannot be dispatched from GitHub:** the workflow is currently untracked locally. First, an authorized maintainer must publish the reviewed workflow and all supporting files to the repository’s default branch through the normal PR/review path. GitHub requires workflow presence on the default branch for `workflow_dispatch`; check the repository’s actual default branch rather than assuming it is `main` or `develop`. Once present:

1. Open the repository’s **Actions** tab.
2. Select **MF-02 PostgreSQL 18.2 disposable E2E**.
3. Choose **Run workflow** and select the authorized ref containing the reviewed workflow and matching migrations/scripts.
4. Start one run; review the job logs for each gated stage and download `mf02-postgres-e2e-sanitized`.
5. Accept E2E only if the complete workflow succeeds, all seven suite rows report PASS, the final catalog verifier succeeds, and the sanitized artifact contains a successful job status. A failure must be diagnosed before rerun; do not change shared ACLs or weaken preflight.

## Final status

**NOT READY** for immediate remote execution because the workflow is not yet published on GitHub’s default branch. **No source-level blocker was found for a disposable CI attempt** once the authorized publication prerequisite is met. PostgreSQL E2E remains unverified until that remote run completes.
