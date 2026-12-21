# MF04.6 — Read-only Data Extraction Audit & Manifest Report

- Generated (UTC): `2026-12-19T20:00:19.420052+00:00`
- Experiment ID: `MF04.6_zero_fill_policy`
- Manifest schema version: `1.0`
- Output directory: `C:\skripsi\worktrees\main\ai-service\backtesting_results\mf04_6_zero_fill_policy_v1`
- Policy A/B benchmark executed: **NO**

## 1. Source CSV Verification

- Path: `C:\skripsi\worktrees\main\ai-service\data\olist_dataset_final.csv`
- Size: `536517` bytes
- SHA-256: `85ed0610bcf841909efa0b8ba8be6699c9a8c6110f5ea5f0950cee55eb7401ef`
- CSV data rows: `7221`
- Non-null Sales records: `4394`
- Distinct products: `40`
- Total raw quantity: `7455.0`
- First transaction: `2017-01-15`
- Last transaction: `2018-08-27`
- Null dates: `0`; invalid dates: `0`
- Null Sales cells: `2827`; invalid quantity cells: `0`; negative quantity cells: `0`; non-integer quantity cells: `0`
- Exact duplicate rows: `0`; duplicate product/date among Sales rows: `0`
- CSV verification status: **PASS**

## 2. Database Verification

- Status: **NOT_RUN**
- Reason: MF04_AUDIT_DATABASE_URL is not set; no database connection attempted.
- No database writes or production queries were performed.

## 3. Daily Preprocessing Audit (Option A)

- Global watermark recorded: `2018-08-27` (not applied as scalar extension).
- Daily status: **PASS**
- Products: `40`
- Daily records: `15388` (expected 15,388)
- Active days: `4394`
- Zero-filled days: `10994`
- Daily quantity: `7455.0`
- Max effective end date: `2018-08-27`
- Loader vs explicit CSV rows equal: `True`

## 4. Weekly Preprocessing Audit

### Primary (`include_partial_weeks=False`)

- Status: **PASS**
- Weekly records: `2163` (expected 2,163)
- Weekly quantity: `7319.0` (expected 7,319)
- Excluded partial boundary weeks: `70` rows; excluded quantity: `136.0`

### Secondary Diagnostic (`include_partial_weeks=True`)

- Status: **PASS**
- Weekly records: `2233` (expected 2,233)
- Weekly quantity: `7455.0` (expected 7,455)

Boundary-week rule: primary drops a product's first partial ISO week when its first transaction is not Monday, and drops its last partial ISO week when its last transaction is not Sunday. Exact per-product excluded week starts and quantities are recorded in `weekly_audit_primary.csv` (`excluded_boundary_weeks`, `excluded_boundary_quantity`). Secondary retains these partial weeks using observed quantities only.

## 5. Discrepancies and Limitations

- Database verification NOT_RUN because MF04_AUDIT_DATABASE_URL was not set; no DB connection attempted.
- Primary weekly excludes partial boundary weeks: 70 week rows and 136.0 quantity excluded; secondary diagnostic retains them.
- Existing legacy audit_report.json weekly count (2,230) corresponds to old W-MON resample partial-bin behavior and is not used as the MF04.6 primary weekly output.

## 6. Artifacts

- `source_manifest.json`
- `product_manifest.csv`
- `daily_audit.csv`
- `weekly_audit_primary.csv`
- `weekly_audit_secondary.csv`
- `audit_report.md`
