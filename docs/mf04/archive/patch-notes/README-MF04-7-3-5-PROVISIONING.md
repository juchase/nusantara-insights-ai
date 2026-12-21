# MF04.7.3.5 — Disposable Insight Persistence Provisioning

## Finding

The MF04.7.3.5 integration run reaches FastAPI and successfully prepares both daily and weekly forecasts, but Insight persistence fails because the disposable MF04 database is missing the three reviewed PostgreSQL helpers used by `ai-service/app/services/canonical_insight_generator.py`:

- `public.mf02_lock_insight_inputs(jsonb)`
- `public.mf02_lock_insight_generation(text)`
- `public.mf02_apply_insight_lifecycle(text,jsonb)`

The function bodies in the SQL file are copied verbatim from the repository's reviewed `mf02-functions-install.sql`. The patch does not change application code, Prisma schema, Prisma migrations, or production database configuration.

## Scope and safety

- The SQL is guarded to **only** `127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01` on PostgreSQL `18.2`.
- It requires a `postgres` superuser session and checks the database owner against the local allowlist (`postgres`, `juchase`, or the explicitly constrained disposable runtime role `nusantara_mf04_pgtest`). The runtime role is separately verified to be non-superuser, non-privileged, and without role memberships.
- It requires the existing `nusantara_mf04_pgtest` runtime role with restricted role attributes.
- It creates a dedicated `NOLOGIN`, `NOINHERIT`, non-superuser function-owner role: `nusantara_mf04_lock_owner`.
- It grants that owner only the reviewed column-level privileges required by the three `SECURITY DEFINER` functions.
- It temporarily grants `CREATE` on `public` to the function owner within the transaction, creates the functions as that owner, revokes `CREATE`, revokes `PUBLIC` execution, and grants execution only to `nusantara_mf04_pgtest`.
- It performs post-install ownership, `SECURITY DEFINER`, fixed `search_path`, execute privilege, and PUBLIC ACL assertions. The ACL assertion explicitly scopes `pg_proc` inside its `EXISTS` query.
- It does not create tables, alter columns/types, run migrations, or touch port `5432`.

## Note about the previous provisioning attempt

The previous run created the helper functions inside a transaction but failed in the final PUBLIC ACL assertion because its `pg_proc` alias was out of scope. With `ON_ERROR_STOP=1`, PostgreSQL rolled that transaction back. This V3 patch fixes the assertion without weakening it. The runtime role's `NOINHERIT` setting is a prerequisite and should already have been applied to the disposable role.

## Apply

Run from the repository root in PowerShell. This command prompts for the local PostgreSQL administrator password; it does not put a password in command history:

```powershell
psql -h 127.0.0.1 -p 5433 -U postgres -d nusantarainsight_ai_mf04_pgtest_01 -X -v ON_ERROR_STOP=1 -f script/tests/provision-mf04-insight-functions.local.sql
```

Do not change the host, port, database, runtime role, or allowlist. The reviewed disposable database may be owned by `nusantara_mf04_pgtest`; this exact role is allowed only on the guarded database and is separately checked for restricted attributes. Any other owner is rejected. Do not broaden this allowlist.

## Verify

Reconnect using the existing `MF04_TEST_DATABASE_URL` and run:

```powershell
psql "$env:MF04_TEST_DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "
SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
       pg_get_userbyid(p.proowner) AS function_owner, p.prosecdef,
       has_function_privilege(current_user, p.oid, 'EXECUTE') AS can_execute
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND p.proname IN (
  'mf02_lock_insight_inputs','mf02_lock_insight_generation','mf02_apply_insight_lifecycle'
)
ORDER BY p.proname;
"
```

Expected: exactly three rows, all owned by `nusantara_mf04_lock_owner`, `prosecdef = true`, and `can_execute = true`.

Then rerun the MF04.7.3.5 integration test with the isolated runtime running:

```powershell
$env:MF04_E2E_INSIGHT = "1"
$env:MF04_E2E_NEXT_URL = "http://127.0.0.1:3100"
node --test script/tests/mf04-7-3-5-insight.integration.test.mjs
```

The test remains restricted to the disposable MF04 database. The provisioning SQL is repeatable for its own approved helper objects; it fails closed if those function signatures already exist under an unexpected owner.
