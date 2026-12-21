# MF04.7.3.5 — Insight upstream diagnostic patch

## Purpose

This is a **diagnostic-only patch**, not the final MF04.7.3.5 fix.

The current integration output collapses every unexpected FastAPI 500 into:
`{"error":"Gagal membuat Insight","category":"upstream_http_error"}`.

This patch gives each unexpected FastAPI generation exception an opaque `error_id`, logs the correlated traceback on the AI Service, and passes only the safe error code/ID through the Next.js 502 response. It does not expose exception messages, SQL, parameters, credentials, or stack traces to the browser.

## Files

- `ai-service/app/routes/insight.py`
- `web/app/api/insights/[productId]/route.ts`

Apply each file to its corresponding repository root:
- `ai-service/` = Python FastAPI repository
- `web/` = Next.js repository

If both services are in one monorepo, copy the file contents to the matching existing paths rather than creating nested `ai-service` / `web` directories.

## Expected next diagnostic

1. Restart FastAPI and Next.js using the same isolated MF04 test environment.
2. Re-run:
   `node --test script/tests/mf04-7-3-5-insight.integration.test.mjs`
3. The failed assertion response should now include `upstream_code: "INSIGHT_INTERNAL_ERROR"` and `upstream_error_id`.
4. Find the matching `insight_generation_unexpected_failure` traceback in the FastAPI console using that error ID.
5. Send the complete traceback (redact credentials/connection strings if present), plus the updated TAP output.

## Safety

- No schema or migration changes.
- No database operations.
- No changes to forecast generation or selection.
- No change to successful Insight response shape.
- No change to HTTP status mapping.
- No exception text or stack trace is returned to clients.
