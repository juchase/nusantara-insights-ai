# MF05 R1.1 — Legacy generation key backfill

This runner fills only `Insight.generationKey IS NULL` with
`mf05-legacy-v1:<Insight.id>`. It does not reconstruct a canonical fingerprint
and does not update timestamps, sentiment, scope, mapping provenance, or
active/stale state.

## Prerequisites

- R1 expand is applied and `Insight.generationKey` is nullable `TEXT`.
- Confirm **all processes that can INSERT, UPDATE, or change Insight lifecycle**
  are paused for the full backfill: FastAPI Insight generation, the canonical
  lifecycle writer, rebuild scripts, CLI/manual jobs, workers, and any other
  Insight-writing jobs. This is not limited to older writers that omit
  `generationKey`.
- Pause every process that can mutate ProductMapping status or validity for
  the full duration of the backfill. This includes revoke, invalidation,
  validation/status changes, and any other mapping mutation. The CLI flag keeps
  its compatibility name `--confirm-mapping-revokes-paused`, but confirmation
  means **all** such mutations are stopped. The Insight update trigger
  revalidates mapped rows; concurrent mapping changes can contend or deadlock.
- Run exactly one backfill worker.
- Obtain the target connection through the approved deployment secret
  mechanism. Do not put the URL in shell history or print it.
- Do not run this operation against a production target until target identity,
  backup, and operational approvals have been independently verified.

## Dry-run / inspection

The CLI reads the URL only from the explicitly named process environment
variable; it does not import the application database module or load `.env`.
Inject the value securely, then run:

```powershell
python .\ai-service\scripts\mf05_generation_key_backfill.py --dry-run
```

To use another environment variable name, pass `--database-url-env NAME`.
Dry-run performs read-only preflight and reports counts plus only the target
database name, PostgreSQL server host, and port. It never prints a connection
URL, username, password, query parameter, or credential. Compare those three
values with the independently approved target before any write. The runner
does not impose a project-specific database-name allowlist; the operator must
verify the target identity against deployment configuration through the
approved process. If PostgreSQL reports a null host or port, the report shows
JSON `null`; the corresponding write confirmation must use the literal
`null`.

## Write mode

Only after all operational prerequisites are true, run:

```powershell
python .\ai-service\scripts\mf05_generation_key_backfill.py `
  --write `
  --batch-size 250 `
  --confirm-writers-drained `
  --confirm-mapping-revokes-paused `
  --confirm-single-worker `
  --confirm-target-database <database-name> `
  --confirm-target-host <host-or-null> `
  --confirm-target-port <port-or-null>
```

Replace the target placeholders with the exact values reported by the dry-run
after independently confirming that they identify the approved disposable or
development target. The runner rechecks the identity during preflight, each
batch transaction, and final verification; any mismatch stops the run.

Each batch is a separate transaction. The runner locks candidate Insight rows
with `FOR UPDATE`, without `SKIP LOCKED`: the approved operation is single
worker and mapping changes are paused, so skipped-lock coordination would add
complexity without benefit. On any batch error, that batch rolls back and the
runner stops. Earlier committed batches remain complete.

## Resume and STOP conditions

Rerunning after interruption is safe: only rows whose key remains NULL are
selected. Do not manually mark rows complete. The runner stops before updates
if the column is missing/wrong type, duplicate keys or future legacy-key
collisions exist, or mapped provenance is inconsistent. A failed batch or
failed final verification also requires investigation before another write run.

## Verification

The report includes initial candidates by scope, processed, skipped, committed
batches, remaining NULL rows, duplicate groups, collisions, failures, and
duration. A completed run requires zero remaining NULL, zero duplicate groups,
zero collisions, and valid mapped candidates. If any check fails, do not
proceed to R2.
