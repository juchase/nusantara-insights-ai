# MF04.7.3.6 — Insight generation response contract fix

## Root cause

The Next.js POST route forwards the FastAPI `result.response` object unchanged.
The canonical generator persisted an Insight row and retained its ID in
`InsightGenerationResult.insight_id`, but omitted `id` from `result.response`.
The AI Insight page correctly rejects a successful response without a persisted
row ID, so the UI showed: "Insight berhasil diproses tetapi ID hasil tersimpan
tidak tersedia."

## Change

`ai-service/app/services/canonical_insight_generator.py` now includes these
canonical fields in the response returned by the POST endpoint:

- `id`: persisted Insight row ID (`insight_id`)
- `freq`: frequency from the persisted row
- `productMappingId`: mapping ID from the validated active context, or null

No database schema, migration, SQL function, authentication, tenant filtering,
forecast generation, or persistence lifecycle behavior is changed.

Regression assertions were added to the existing canonical generator unit tests
for both SALES_ONLY and MAPPED_COMBINED responses.

## Apply

Extract the ZIP at repository root `C:\\skripsi\\worktrees\\main`, preserving
folder structure. It updates only the AI service generator and its unit test.

Run from `ai-service`:

```powershell
python -m unittest app.tests.test_canonical_insight_generator
```

Then restart FastAPI so it loads the updated module. Restart Next.js only if
its development server or proxy configuration requires it; the response change
is served by FastAPI.

After restart, generate one context and verify the POST response contains a
non-empty `id`, matching `freq`, `scope`, and `productMappingId` (null for
SALES_ONLY). The AI Insight page should then reload that exact persisted context.
