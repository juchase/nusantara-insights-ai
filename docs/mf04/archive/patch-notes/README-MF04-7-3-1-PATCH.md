# MF04.7.3.1–7.3.2 Service Connectivity & Internal Authentication

This patch adds an opt-in live HTTP integration suite. It does not modify application
routes, database schema, migrations, model defaults, forecast thresholds, or production
configuration.

## Safety properties

- Uses the existing `lib/internal-api-client.mjs`.
- Defaults to loopback services on ports 3100 and 8100.
- Rejects non-loopback HTTP targets through the existing URL resolver.
- Uses a random UUID for the Insight probe.
- The valid-secret probe reaches only the FastAPI Insight product lookup (`SELECT`)
  and expects `404 Sales Product not found`; it does not create or modify data.
- Does not print or serialize the internal API secret.
- All live tests are skipped unless explicitly opted in.

## Run on the MF04 Windows runtime

Keep the isolated Next.js and FastAPI services running. In the same PowerShell
process where `INTERNAL_API_SECRET` is present, run:

```powershell
$env:MF04_E2E_SERVICE_CONNECTIVITY = "1"
$env:MF04_E2E_NEXT_URL = "http://127.0.0.1:3100"
$env:MF04_E2E_AI_SERVICE_URL = "http://127.0.0.1:8100"

node --test script/tests/mf04-7-3-service-connectivity.integration.test.mjs
```

The suite checks:
1. Next.js `/api/health` returns the expected HTTP 200 contract.
2. Next.js protected `/api/products` rejects an unauthenticated request with 401.
3. FastAPI `/health` and `/openapi.json` are reachable.
4. The shared internal client blocks a missing secret before network access.
5. FastAPI rejects an incorrect secret with 401.
6. FastAPI accepts the configured secret and reaches the read-only product lookup (404).

The live tests require `INTERNAL_API_SECRET` in the current PowerShell process.
Do not print that variable. If the test is not explicitly opted in, it is skipped.
