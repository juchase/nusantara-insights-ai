# MF04.7.3.3 — Dataset Integration Patch

## Scope

This opt-in live integration test exercises the actual Next.js SALES CSV upload route against the isolated MF04 runtime and PostgreSQL database.

It verifies:
- unauthenticated upload rejection;
- authenticated CSV upload;
- partial-import accounting (2 accepted, 1 pre-rejected invalid date);
- Dataset and DatasetUploadRun finalization;
- batch ledger reconciliation;
- Product and Sales persistence;
- durable downstream FORECAST D, FORECAST W, and INSIGHT D stage creation;
- status endpoint ownership isolation;
- same-upload idempotency;
- fixture cleanup constrained to generated fixture IDs.

No production application files, schema, migrations, or business logic are modified.

## Safety requirements

The test refuses to run unless all of these are true:
- `MF04_E2E_DATASET=1`;
- `MF04_TEST_DATABASE_URL` targets `127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01`;
- database role is `nusantara_mf04_pgtest`;
- Next.js target is loopback port 3100;
- `NEXTAUTH_SECRET` and `INTERNAL_API_SECRET` are present.

It never prints connection strings or secret values.

The test creates two temporary users, one SALES dataset, one upload run, one product, two sales rows, and three downstream stages. Cleanup removes only records rooted at the generated upload ID and generated user IDs. It does not truncate tables, drop schemas, run migrations, or touch port 5432.

## Run on Windows PowerShell

Keep the already-running isolated Next.js and FastAPI services running. Use the same PowerShell process that has `MF04_TEST_DATABASE_URL`, `INTERNAL_API_SECRET`, and `NEXTAUTH_SECRET`.

```powershell
$env:MF04_E2E_DATASET = "1"
$env:MF04_E2E_NEXT_URL = "http://127.0.0.1:3100"

node --test script/tests/mf04-7-3-3-dataset.integration.test.mjs
```

Expected result: one top-level integration test passes, with six named subtests passing. If any assertion fails, inspect the output and confirm cleanup before retrying.

## Important interpretation

The test checks that downstream forecast/insight stages are durably enqueued. It does not execute forecast or insight workers; those belong to MF04.7.3.4 and MF04.7.3.5.
