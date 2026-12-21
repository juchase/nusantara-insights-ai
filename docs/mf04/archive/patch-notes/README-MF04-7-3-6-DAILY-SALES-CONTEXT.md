# MF04.7.3.6 — Daily SALES_ONLY context availability fix

## Root cause

The Products API previously synthesized a missing weekly `SALES_ONLY` generation option for eligible SALES products, but did not synthesize the equivalent daily option. Consequently, products with only a persisted daily `MAPPED_COMBINED` context did not offer daily `SALES_ONLY`; products with no persisted daily context could show only weekly `SALES_ONLY`.

The Dashboard also lazily generated only synthetic weekly contexts. Adding a daily option alone would therefore have exposed a choice that could not be generated.

## Changes

- Rename the context helper to `addSalesInsightGenerationOptions` because it now handles both frequencies.
- For an eligible SALES product with sales rows, expose missing daily and weekly `SALES_ONLY` generation options.
- Preserve persisted contexts; do not duplicate an existing context.
- Continue deriving `MAPPED_COMBINED` options only from validated daily mapping provenance. No mapping is invented.
- Dashboard lazily generates the explicitly selected synthetic frequency (`D` or `W`) and scope, then reloads Products so the new persisted context replaces the placeholder.
- Error text identifies whether daily or weekly Insight generation failed.

No database schema, migration, forecast service, authentication, or tenant-isolation logic is changed.

## Apply

Extract this ZIP into the repository root and overwrite the listed files.

## Tests

Run:

```powershell
node --test `
  script/tests/mf04-7-3-6-dashboard-contract.test.mjs `
  script/tests/dashboard-insight-context.test.mjs `
  script/tests/dashboard-metric-consistency.test.mjs `
  script/tests/product-insight-contexts.test.mjs `
  script/tests/product-page-insight-context.test.mjs `
  script/tests/weekly-insight-generation.test.mjs

npx tsc --noEmit
```

The patch was validated against the six targeted test files: 47/47 PASS. TypeScript checking was not run in the snapshot environment because `node_modules` was not included; run it in the local repository.

## Expected Dashboard choices

- SALES-only product: Daily · Penjualan saja; Weekly · Penjualan saja.
- Product with a validated mapping: Daily · Penjualan saja; Daily · Penjualan + ulasan; Weekly · Penjualan saja; Weekly · Penjualan + ulasan.
- Product without sales rows: no synthetic SALES_ONLY generation options.
- MAPPED_COMBINED is never exposed without validated mapping provenance.
