# MF-02 migration preparation and deployment

Status: B-01 portability and H-05 migration-history remediation is implemented for review. This documentation does not authorize a migration, `migrate resolve`, database access, or cutover.

## Approved identity and data rules

- `Product.id` is the internal identity. `Product.name` is a display label and may repeat.
- Every Product belongs to one tenant-owned Dataset. `externalProductKey` is optional and is unique only within a Dataset when non-NULL.
- Review and Sales are separate roles. `ProductMapping` is the sole REVIEW–SALES link and only a `VALIDATED` mapping can support a combined Insight.
- For a mixed legacy source, keep the old Product ID for SALES and create a deterministic REVIEW Product with the exact original name/category. Move Review and KeywordSummary before assigning the old Product to SALES.
- Products without Review or Sales remain `LEGACY_UNCLASSIFIED`; their historical Prediction, ForecastModelSelection, Insight, and other relationships are retained according to the schema.
- Historical Insights without validated mapping provenance are marked `LEGACY_UNVERIFIED`, inactive, and stale. The migration creates no ProductMapping and validates none automatically.

## Changed and related files

- `prisma/migrations/20261129153000_mf02_datasets_mappings/migration.sql`: portable, atomic schema/backfill migration with structural, relation, tenant, deterministic-ID, index-definition, and dynamic row-conservation guards.
- `script/mf02/precondition.sql`: strict reviewed-copy preflight. Its database name, server address/port, OID, and reviewed baseline checks are intentionally simulation-specific and must remain strict.
- `script/mf02/precondition.production.sql`: read-only production preflight. It validates source shape, rejects partial MF-02 state, checks orphan relations and tenant ownership, classifies current Product roles dynamically, rejects deterministic-ID conflicts, and audits the actual `Product_name_key` definition and alternate global name indexes. It has no simulation identity or fixed-count gate.
- `script/mf02/backfill.sql`: retained only as a fail-fast notice. Standalone backfill is unsupported; the Prisma migration is the sole official backfill path because it owns the temporary baseline and atomic transaction.
- `script/mf02/postcondition.sql`: strict reviewed-copy reconciliation with simulation identity and fixed reviewed-copy counts; it is not the production postcondition.
- `script/mf02/postcondition.production.sql`: read-only, dynamic post-deployment reconciliation for a production deployment.
- `script/mf02/tests/mf02-contracts.test.mjs`: portable-migration, separated-preflight, dynamic-conservation, and migration-history contract tests, while retaining prior MF-02 contracts.
- `script/mf02/prisma-disposable.mjs`: fail-closed tombstone. Disposable Prisma `status`/`deploy` are disabled pending an independently reviewed trusted bootstrap; direct invocation and imports cannot start psql or Prisma.
- `script/mf02/prisma-production-guard.mjs`: accidental-target guard for documented generic production status/deploy scripts. It requires an explicit PostgreSQL `DATABASE_URL` and rejects MF-02 disposable database/role prefixes. This is not a security boundary because operators can invoke Prisma CLI directly.
- `script/mf02/disposable-target.mjs`: legacy helper library for signed-manifest, marker, target-probe, and secret-file validation; it is not an authorization mechanism and cannot enable the disabled Prisma command.
- `script/mf02/create-disposable-key.mjs`: creates a fresh 32-byte cryptographic HMAC key in a new external file and verifies its Windows ACL without displaying key material.
- `script/mf02/validate-disposable-manifest.mjs`: offline HMAC/nonce/target validation before running a disposable command.
- `script/mf02/sign-disposable-manifest.mjs`: signs a final post-marker manifest without opening a database connection and refuses to overwrite its output.
- `script/mf02/setup-disposable-marker.sql`: creates a per-run marker only on a fresh, already verified disposable database.
- `script/mf02/tests/disposable-prisma.test.mjs`: helper unit tests; old wrapper execution tests are skipped because status/deploy are disabled.
- `package.json`: documented application deployment aliases use the target-prefix guard; no disposable Prisma package scripts exist.

## Migration portability and transaction safety

The Prisma migration contains no simulation database name, OID, host/address, port, or reviewed-copy row counts. It starts a transaction and commits only after all schema, backfill, and final reconciliation statements succeed. A failure before commit rolls back the DDL and data changes together.

Before persistent DDL it verifies required source tables/columns, absence of partial MF-02 objects, Product-to-User ownership, every source Product relation used by the migration, and deterministic REVIEW-ID collisions. If `Product_name_key` exists, its catalog definition must match the exact known global unique index; a same-name object with any other definition aborts. The known index may be absent. The migration drops only that exact index and rejects any remaining global unique index on `Product.name`.

After the structural checks, the migration takes `SHARE ROW EXCLUSIVE` locks on its source tables before checking source relations and taking the baseline snapshot. This blocks concurrent writes until transaction completion while allowing readers, so the invariant checks, snapshot, and backfill cannot observe different committed source states. Plan an appropriate maintenance window and lock-wait budget. The migration creates transaction-local `mf02_migration_baseline` and `mf02_source_products` snapshots (`ON COMMIT DROP`) with table totals and the original per-Product classification. Backfill reconciles against those snapshots instead of a fixed reviewed-copy size. It checks unchanged Review, Sales, Prediction, ForecastModelSelection, KeywordSummary, Insight, and AiLog totals; Product/Dataset/ledger totals; role counts; exact one-or-two ledger rows and expected roles/targets for every source Product; complete ledger owner/role/Dataset/target fields; and child Dataset roles. A second helper invocation is an in-transaction idempotency check. The three legacy-unclassified products are not a fixed-count assumption in production: any Product without Review or Sales receives that role and retains its other references.

The temporary baseline and per-source classification disappear at commit. The deterministic UUID helper remains because the migration and verification scripts use it. The backfill helper remains solely for the migration's two in-transaction invocations; it is not a post-migration repair command. `script/mf02/backfill.sql` now fails with SQLSTATE `0A000` and a clear message instead of calling that helper after its temporary baseline has disappeared. Both helper functions revoke `EXECUTE` from `PUBLIC`; the backfill function runs as invoker and does not elevate via `SECURITY DEFINER`.

## Preflight selection

### Disposable simulation

**DISABLED — DO NOT EXECUTE.** The earlier restore, precondition, marker, Prisma, integration SQL, and postcondition steps are withdrawn. Do not create a disposable database or marker and do not run any MF-02 SQL or Prisma command under this procedure. The runtime plan is not approved.

### Production candidate

1. Take a verified backup and prove restore into a separate disposable database before scheduling a production window.
2. Run `script/mf02/precondition.production.sql` read-only on a production-equivalent clone. Review its dynamic classifications, relation-integrity results, and actual Product name-index definition.
3. Investigate any partial MF-02 objects, orphan, ownership mismatch, deterministic-ID collision, unexpected index, or unexpected source schema. Do not bypass a failed check.
4. Compare the clone's Prisma migration history and schema against the intended pre-migration state before any deploy decision.

The production preflight reports counts; it does not accept a fixed expected business-data size. The migration repeats critical structural/data guards inside its own transaction to close the gap between preflight and deployment.

## Official Prisma Migrate procedure

**Scope clarification:** this section describes the separate application production deployment workflow only. It is not part of disposable runtime validation, does not override the **DISABLED — NOT AUTHORIZED** status in `docs/mf02-runtime-validation-plan.md`, and is not permission to run the MF-02 migration. No MF-02 runtime test, production migration, or cutover is authorized by this procedure or by `docs/mf02-target-security-policy.md`.

The commands and sequence below are reference steps only; this document does not authorize `migrate status`, preflight queries, `migrate deploy`, postcondition queries, or any other database connection. A future production action requires a separate written production deployment authorization that names the exact target, host/instance, database, port/endpoint, identities/roles, permitted operations, time window, accountable operator, verified backup/rollback plan, and stop procedure. Missing, ambiguous, stale, or unverified details mean no operation may start. Production deployment authorization is distinct from the Phase 9 disposable-runtime authorization; neither approval grants the other scope. MF-02 remains **DISABLED — NOT AUTHORIZED** for disposable runtime.

For a database that has not had MF-02 applied:

1. Confirm the deployment target independently. For backup and restore verification, restore the latest backup to a separate database and check expected tables, constraints, and representative counts. Never use the source or production target as the restore destination.
2. With the deployment environment explicitly exporting `DATABASE_URL`, invoke the guard through a verified absolute Node executable and absolute repository script path, for example: `& '<verified-absolute-node-path>' '<absolute-repository-path>\script\mf02\prisma-production-guard.mjs' status`. The guard refuses missing/malformed URLs and MF-02 disposable database/runner prefixes. Review `_prisma_migrations` using the same explicitly selected deployment target: migration name, checksum, `started_at`, `finished_at`, `rolled_back_at`, and `logs`. Investigate failed, incomplete, missing, or unexpected rows before continuing.

The guard invokes the local `prisma migrate status` or `prisma migrate deploy` operation using the Node process that launched it. `npm run db:migrate:status/deploy` are convenience aliases, not a trust boundary or an absolute executable binding. Calling Prisma CLI commands directly or using a programmatic Prisma migration path can bypass the guard.
3. Review schema drift against the checked-in Prisma schema and migration history. Inspect SQL-only objects explicitly: MF-02 functions, triggers and enabled state, CHECK constraints and validation status, partial/unique indexes and definitions, and relevant foreign keys. Prisma schema comparison alone does not cover all of these objects.
4. Run `script/mf02/precondition.production.sql` on a production-equivalent clone and review the report.
5. Only under the separate written production deployment authorization described above, apply the migration by invoking the guard's `deploy` action with the same verified absolute Node and absolute script path. Do not use `psql` to apply this migration in the official deployment path.
6. Run `script/mf02/postcondition.production.sql` read-only, then re-check the guard's `status` action and `_prisma_migrations`. Preserve command output and deployment logs.
7. Validate application compatibility and endpoint behavior separately before cutover. This remediation does not authorize deployment or cutover.

### Disposable-only Prisma commands

Disposable Prisma status/deploy are currently disabled. `prisma-disposable.mjs` rejects direct execution before any probe, credentials, or child process; its exported compatibility functions also fail closed. The launcher no longer accepts status/deploy actions. Do not treat the previous signed-manifest wrapper design as authentication: environment path descriptions and `process.execPath` prove at most path consistency, not launcher or process identity. Do not run disposable database tests until a trusted external bootstrap is separately designed, implemented, and independently reviewed.

The generic npm migration scripts remain for the documented application deployment workflow and now call `prisma-production-guard.mjs`. That guard requires an explicit `DATABASE_URL` in the process environment and rejects only database names beginning `mf02_disposable_` and roles beginning `mf02_runner_`. Those prefix checks are not an allowlist: host and port are not restricted, nor are target database and role checked against an approved deployment policy. Direct Prisma CLI or programmatic invocation bypasses the guard. The npm aliases also do not bind an absolute Node executable. Treat the guard solely as best-effort accidental-target protection, never as authorization for a migration.

The guard itself does not print `DATABASE_URL`, but forwards child stdout/stderr without redaction. It therefore cannot guarantee that every Prisma output path avoids sensitive connection details.

The legacy MF02 manifest variables describe the disabled rehearsal wrapper and must not be used to authorize migration. Offline helper actions may use external key/nonce files only under an operator-reviewed ACL; path descriptions are not authentication tokens. Do not include raw key or nonce contents in process arguments or logs.

Operator command template (replace every angle-bracket placeholder only after independent verification; do not copy a hash or signer thumbprint from repository content):

```powershell
& '<verified-absolute-powershell-path>' -NoLogo -NoProfile -NonInteractive `
  -File '<absolute-protected-launcher-copy>' -NodePath '<verified-absolute-node-path>' `
  -ExpectedNodeSignerThumbprint '<operator-verified-node-certificate-thumbprint>' `
  -Action validate-manifest -Manifest '<absolute-manifest-path>' `
  -PrivateTempDirectory '<protected-temp-path>'
```

The example is limited to offline manifest validation. Status/deploy actions are disabled. Obtain the launcher hash from an independently approved release channel, copy the artifact to an absolute protected location, establish restrictive ACLs before hash verification, and execute that same protected copy by absolute path. A read-only file attribute is not an ACL. File identity alone does not bind file contents. ACL checks and execution still have a residual TOCTOU window; without host-enforced protection against replacement, stop. Do not obtain the expected hash from this repository.

Before invoking the offline helper, use an operator-trusted Windows context and independently verify PowerShell before it runs. A valid signature alone does not establish approved publisher identity. Verify chain trust, publisher against host/operator policy, validity period, and revocation under a documented CRL/OCSP-unavailable policy; do not invent an approved thumbprint. Define certificate rollover and revoked/expired signer response outside this repository. Then verify the absolute PowerShell path, reparse status, ACL/owner, and file identity. For the launcher, verify an independently supplied release hash, establish a restrictive ACL on its absolute external copy before checking that hash, and execute that same copy. A read-only attribute and file ID do not prove unchanged content. A check-to-execution TOCTOU window remains and must be prevented by host-enforced protection or the operation stops. Apply equivalent signature-chain and host-policy checks to Node. Internal launcher checks are defense in depth; they cannot authenticate the already running PowerShell process.

The former disposable design used a separate psql probe and Prisma connection. The psql result proves only the psql connection's observed target. The configured URL, credentials, and server logs do not independently prove that Prisma reached the same PostgreSQL instance or database. No same-session Prisma identity evidence is available, and the prior binding design is not approved.

### Database with an earlier manual MF-02 application

An earlier manual migration applied by running the SQL through `psql` is not automatically a Prisma migration-history entry. Do not run `migrate deploy` against that database while the migration is still pending: Prisma may try to apply the migration again. Do not infer equivalence from matching table names or a successful manual run.

Before considering `prisma migrate resolve --applied 20261129153000_mf02_datasets_mappings`, all of the following must be verified against the exact checked-in migration and its checksum:

- every expected table, enum, column, default, FK, unique constraint, CHECK constraint, and index definition (including partial predicates);
- every MF-02 function body, trigger event/timing/function binding, and enabled state;
- deterministic Product/Dataset/ledger identities, row ownership, source/target links, conserved relationship counts, and Insight stale/provenance state;
- no extra or missing schema/data effects and no unresolved failed/incomplete `_prisma_migrations` row.

Capture a backup first and perform this comparison on a separate restored clone. Record the evidence and have it reviewed. Only after exact semantic and checksum equivalence is established may an authorized operator use `migrate resolve --applied`; it records history, it does not validate or repair schema/data. If equivalence cannot be proven, stop and plan a separate clean deployment or reviewed reconciliation; do not mark the migration applied.

The NusantaraInsights migration simulation was previously applied manually. It has not been reconciled with Prisma migration history by this code change. No `migrate resolve` has been run, and this document makes no claim that the manually migrated database is ready for `migrate deploy`.

## Verification status — runtime disabled

Static tests may be run locally. No database creation/restore, marker setup, precondition, migration, backfill, integration SQL, postcondition, or Prisma status/deploy is authorized by this document. The previous rollback, timeout, concurrency, and integration scenarios are withdrawn pending a separately reviewed runtime plan.

`script/mf02/setup-disposable-marker.sql` and the simulation-specific pre/postcondition files are retained as legacy artifacts only. Do not execute them. Standalone `script/mf02/backfill.sql` remains a fail-fast notice; the migration is the sole designed backfill path, but its execution is not authorized here.

## Archived disposable wrapper notes — DISABLED — DO NOT EXECUTE

The former launcher, marker, manifest, nonce, and ACL workflow is retained only as historical context. Do not use it to create keys, nonces, markers, databases, or migration authorization. `launch-disposable.ps1` still locates helper files relative to `$PSScriptRoot`; copying only the launcher would leave required companions absent. Any future distribution would need the entire helper bundle verified independently. No protected or verified bundle currently exists.

The former `process.execPath` comparison established path consistency only. It did not prove Node binary integrity, signer trust, process identity, or race-free binding between verification and process creation. The former psql probe used a separate connection and did not prove Prisma's backend target. Local state/nonce snapshot and replay limitations remain. PostgreSQL administrators remain trusted. Windows Authenticode, ACL, replay behavior, Prisma target binding, and migration rollback have not been validated at runtime.

## Risks and remaining work

- A read-only preflight and migration run are separate moments; the migration repeats its core checks transactionally, but deployment still needs a controlled window and appropriate database privileges.
- Production npm migration scripts use the explicit-URL prefix guard as an accidental-target check; direct Prisma CLI invocation bypasses it. Disposable status/deploy are disabled. A separate psql target check is not sufficient evidence for Prisma.
- Prisma does not model every SQL-only partial index, trigger, or function. Drift review needs catalog/definition checks in addition to Prisma status.
- The migration helper persists in the schema, but only the migration calls it officially. `PUBLIC` cannot execute it; review any explicit grants to application/operator roles.
- Integration SQL and static tests do not establish production concurrency, backup restore, or release operational readiness. Those require a fresh disposable PostgreSQL clone and an approved deployment rehearsal.
- Application compatibility and production cutover remain separate, unapproved work.
