# MF04.7.3.5 — Insight Generation Integration Test Patch

## Scope

Adds one opt-in live integration test:

`script/tests/mf04-7-3-5-insight.integration.test.mjs`

It exercises the existing Next.js `POST /api/insights/[productId]` and `GET /api/insights/[productId]` routes against the isolated Next.js/FastAPI runtime and disposable PostgreSQL database.

Coverage:
- unauthenticated generation rejection;
- request validation for frequency, scope, and required mapping context;
- tenant isolation for generation and reading;
- daily SALES_ONLY generation using a saved daily Forecasting V2 snapshot;
- weekly SALES_ONLY generation, including the route's weekly-forecast preparation path;
- persisted Insight rows, distinct D/W contexts, generation keys, and notification outbox lifecycle events;
- canonical reuse for a repeated unchanged daily generation request;
- explicit D/W Insight reader API responses.

## Safety boundaries

- Test target is hard-guarded to `127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_01` with role `nusantara_mf04_pgtest`.
- Next.js target is hard-guarded to loopback port `3100`.
- Creates only uniquely named temporary users, one SALES dataset, one product, and fixture sales rows.
- Cleanup is scoped to the generated fixture IDs and its Insight notification outbox records.
- No migrations, schema changes, seeds, truncation, Git operations, production source edits, or port 5432 access.
- The test uses `SALES_ONLY`; it does not claim to validate a real validated ProductMapping / MAPPED_COMBINED lifecycle. That requires a separate mapping fixture with the project's mapping-validation audit context.
- The test does not inject an upstream outage. Weekly dependency is verified on the successful route; deterministic failure mapping remains covered by route-contract/unit tests unless a dedicated fault-injection seam is introduced.

## Apply

Extract this ZIP at the repository root, preserving the `script/tests/...` path.

## Run

Keep the MF04.7.2 isolated runtime running. In the same PowerShell session where the MF04 test database URL, `NEXTAUTH_SECRET`, and `INTERNAL_API_SECRET` are configured:

```powershell
$env:MF04_E2E_INSIGHT = "1"
$env:MF04_E2E_NEXT_URL = "http://127.0.0.1:3100"
node --test script/tests/mf04-7-3-5-insight.integration.test.mjs
```

Do not use `.env`, port `5432`, or another database as the test target. The test intentionally skips unless `MF04_E2E_INSIGHT=1`.

## Expected evidence

The top-level test contains 9 nested checks (10 TAP tests including the parent). Share the complete TAP output, including any failure stack, so the next step can be diagnosed precisely.
