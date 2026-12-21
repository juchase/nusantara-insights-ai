# MF04.7.3.6 — Dashboard Integration Patch

## Basis

Created against the uploaded repository snapshot `main(20261220-143000).zip`.

## Audit result

The snapshot already contains the core Dashboard integration:

- `/api/products` supplies owner-scoped active Insight contexts.
- Dashboard reads Insight with explicit frequency, scope, and mapping context.
- Dashboard uses the selected Insight frequency when requesting saved forecast data.
- Synthetic weekly contexts are generated lazily when the user selects a weekly context without a persisted generation ID.
- Insight response context matching and abortable requests are already present.

The patch does not rebuild these features. It closes a presentation race: React can render once with the previous product/context's state before the corresponding `useEffect` starts and clears that state.

## Changes

- Gate all Insight cards and sentiment/risk visualizations behind the loaded selected-context key.
- Gate forecast chart data, summary, confidence, validation, and model metadata behind a key containing product ID, frequency, and refresh generation.
- Gate complaint results behind the currently selected mapped Review product ID.
- Keep existing API contracts, context selection, weekly generation behavior, and database schema unchanged.
- Add Dashboard contract regression tests and update the existing sentiment-source assertion to use the context-gated Insight value.

## Files

- `app/dashboard/page.tsx`
- `script/tests/dashboard-metric-consistency.test.mjs`
- `script/tests/mf04-7-3-6-dashboard-contract.test.mjs`

## Apply

Extract this ZIP into the repository root and overwrite the included files.

## Verify

Run:

```powershell
node --test script/tests/mf04-7-3-6-dashboard-contract.test.mjs script/tests/dashboard-insight-context.test.mjs script/tests/dashboard-metric-consistency.test.mjs script/tests/product-insight-contexts.test.mjs script/tests/product-page-insight-context.test.mjs
```

Expected: 42 tests pass.

The supplied snapshot does not include `node_modules` and omits some `script/e2e` files. A full `node --test script/tests/*.test.mjs` run therefore cannot be treated as a clean full-regression result in this environment. Install the repository dependencies and run the complete suite in the local worktree before merging.

No Prisma schema, migration, database data, or production configuration is changed.
