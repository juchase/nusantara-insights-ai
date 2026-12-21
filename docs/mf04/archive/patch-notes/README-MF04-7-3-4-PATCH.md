# MF04.7.3.4 — Forecast Integration Patch

## What this verifies

This opt-in live test creates an isolated SALES product fixture directly in the disposable MF04 database, with 140 daily sales observations aligned to 20 complete ISO weeks. It then exercises the real application path:

Next.js authenticated forecast route -> shared internal API client -> FastAPI Forecasting V2 -> PostgreSQL Prediction and ForecastModelSelection -> Next.js predictions/selection read APIs.

Coverage:
- unauthenticated forecast request returns 401;
- unsupported frequency returns 400;
- daily forecast generates the seven-day horizon;
- weekly forecast generates the four-week horizon;
- predictions and model selections persist independently for D and W;
- predictions API returns matching actuals and frequency-specific forecast;
- selection API returns persisted model metadata;
- another user cannot trigger forecast for the fixture product;
- generated fixture rows are removed and cleanup is verified.

No production source, schema, migrations, model registry, thresholds, or forecast algorithm are modified.

## Safety guard

The test refuses to run unless:
- `MF04_E2E_FORECAST=1`;
- `MF04_TEST_DATABASE_URL` is exactly loopback port 5433, database `nusantarainsight_ai_mf04_pgtest_01`, role `nusantara_mf04_pgtest`;
- `MF04_E2E_NEXT_URL` is loopback port 3100;
- `NEXTAUTH_SECRET` and `INTERNAL_API_SECRET` are present.

It never prints secrets or connection strings. Cleanup is limited to generated user, dataset, product, sales, prediction, model-selection, and forecast-counter IDs. It does not truncate tables, run migrations, or touch port 5432.

## Run on Windows

Keep the isolated Next.js and FastAPI services running in the same PowerShell session with the required environment variables.

```powershell
$env:MF04_E2E_FORECAST = "1"
$env:MF04_E2E_NEXT_URL = "http://127.0.0.1:3100"

node --test script/tests/mf04-7-3-4-forecast.integration.test.mjs
```

The live run can take several minutes because it performs real daily and weekly adaptive model selection. Test timeout is ten minutes. Do not start multiple copies concurrently.

## Interpretation

The test exercises manual forecast generation through the application endpoint. It does not claim that queued DatasetProcessingStage workers have executed; worker lifecycle/provenance is a separate integration concern and must be tested explicitly if required by the MF04.7.3 acceptance criteria.
