# MF04.7.3.6 — Dynamic Insight Generation Button Fix

## Root cause

The visible AI Insight route is `app/dashboard/insight/page.tsx`. The earlier patch only added the dynamic label to `app/dashboard/page.tsx`, so the visible route still always rendered `Generate Ulang`.

Also, `/api/products` exposes synthetic generation options with `generationId: null`. Matching only product/frequency/scope/mapping incorrectly treated these options as already-persisted Insight rows.

## Changes

- Add `hasPersistedInsightContext` to `lib/dashboard-insight-context.mjs` and its declaration file. It returns true only when the exact context key has a non-empty persisted `generationId`.
- Apply the dynamic button label to both Dashboard entry points:
  - `Generate Insight` when no persisted row exists for the selected product/frequency/scope/mapping.
  - `Generate Ulang` when a persisted row exists for that exact context.
  - `Memproses...` while generation is running.
- After successful generation, require the persisted response `id`, then update/replace any synthetic context entry with the persisted `generationId`. This makes the label change immediately without requiring a full page reload.
- Update the stale context test to assert the current `selectedReaderContext` implementation.
- Add regression tests for synthetic-vs-persisted context detection and both visible entry points.

## Apply

Extract this ZIP into the repository root and overwrite the listed files.

## Validate

```powershell
node --test `
  script/tests/insight-generation-request.test.mjs `
  script/tests/dashboard-insight-context.test.mjs
```

Expected: 18 tests pass.

Then run in the full local repository:

```powershell
npx tsc --noEmit
```

The uploaded snapshot did not include `node_modules`, so TypeScript could not be validated from the snapshot environment.
