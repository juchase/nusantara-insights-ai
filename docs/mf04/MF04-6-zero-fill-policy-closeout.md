# MF04.6 — Zero-Fill Policy Benchmark & Closeout

**Evidence date:** 2026-12-19
**Experiment:** `MF04.6_zero_fill_policy`
**Closeout status:** Validation benchmark and artifact audits passed; full end-to-end reproducibility and database verification remain unverified.
**Decision boundary:** This report does not authorize production policy changes, model-registry changes, thresholds, rollout, or a final-test winner.

## 1. Executive conclusion

The MF04.6 benchmark compared two ways of representing trailing periods with no recorded sales:

- **Policy A — `ZERO_FILL_THROUGH_CUTOFF`:** extends the product's daily/weekly history with zero-sales periods through the evaluation cutoff.
- **Policy B — `EXCLUDE_TRAILING_ZERO_PERIODS`:** excludes trailing zero periods beyond the last observed transaction.

On the validation rolling-origin benchmark, Policy A had lower pooled MAE, RMSE, WAPE, and absolute bias than Policy B for both daily and weekly frequencies. The evidence supports calling Policy A **validation-preferred within this benchmark only**. It does not establish a final-test winner or justify changing production defaults.

The final closeout independently checked aggregate weighting, product metrics, paired equivalence, weekly insufficient-data semantics, metric edge cases, and temporal leakage. Those checks passed. Static reproducibility checks passed, but a full rerun of all 1,034 origin-policy forecasts was not executed; overall reproducibility is therefore **NOT_VERIFIABLE**, not PASS.

## 2. Source data and extraction audit

Source: `data/olist_dataset_final.csv`

| Item | Recorded result |
|---|---:|
| CSV rows | 7,221 |
| Non-null Sales records | 4,394 |
| Distinct products | 40 |
| Total raw quantity | 7,455 |
| First transaction | 2017-01-15 |
| Last transaction | 2018-08-27 |
| Null Sales cells | 2,827 |
| Invalid dates / quantities | 0 |
| Negative / non-integer quantities | 0 |
| Exact duplicate rows | 0 |
| Duplicate product/date among Sales rows | 0 |

CSV verification: **PASS**. Database verification: **NOT_RUN** because `MF04_AUDIT_DATABASE_URL` was not set. No database connection, database write, or production query was performed.

### Preprocessing audit

- Daily output: 15,388 product-date rows for 40 products; 4,394 active days and 10,994 zero-filled days; quantity remains 7,455.
- Weekly primary output (`include_partial_weeks=False`): 2,163 rows, quantity 7,319. It excludes 70 partial boundary-week rows containing 136 quantity.
- Weekly secondary diagnostic (`include_partial_weeks=True`): 2,233 rows, quantity 7,455; partial boundary weeks are retained using observed quantities only.
- The global watermark recorded was 2018-08-27 and was not applied as a scalar extension to every product.

The primary weekly rule drops a product's first partial ISO week when its first transaction is not Monday and its last partial ISO week when its last transaction is not Sunday. Do not conflate this with the older W-MON resample count of 2,230, which is explicitly not the MF04.6 primary output.

## 3. Benchmark design

- Universe: 40 products.
- Rolling-origin folds: 423 daily + 94 weekly = 517 folds.
- Policy-origin rows: 1,034 (each fold evaluated under both policies).
- Prediction rows: 6,674 (2,961 daily + 376 weekly per policy).
- Failures: 0.
- Candidate set: fixed eight production base models; seasonal/ARIMA extensions excluded for tractability.
- Per-origin model selection uses the last two complete horizons of walk-forward validation from that policy's training history.
- Evaluation uses per-product validation rolling-origin folds only. The final 20% chronological test holdout was not used for training, model selection, or evaluation.

## 4. Primary pooled results

Metrics are pooled over prediction rows (horizon observations), not averaged equally across origins or products. WAPE is `100 × Σ|error| / Σactual`; it is undefined when total actual is zero. All-zero-horizon rates are unweighted means over successful origins.

| Frequency | Policy | N | MAE | RMSE | WAPE | Bias | Zero forecast rate | Actual zero rate |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Daily | A — zero-fill | 2,961 | 0.674126 | 1.127818 | 128.946150 | 0.053194 | 38.77% | 67.44% |
| Daily | B — exclude trailing zeros | 2,961 | 0.955133 | 1.280219 | 182.696987 | 0.545319 | 0.00% | 67.44% |
| Weekly | A — zero-fill | 376 | 2.693447 | 5.047834 | 70.969591 | -0.102646 | 9.57% | 15.16% |
| Weekly | B — exclude trailing zeros | 376 | 2.732760 | 5.062037 | 72.005458 | 0.274193 | 0.00% | 15.16% |

Macro product-level means also favored Policy A in this run. They are diagnostics across 40 product-level pooled metrics and do not replace the primary pooled metrics.

Interpretation: Policy B's zero forecast rate is zero by construction for the compared output; this does not make it intrinsically better. The actual series contains many zero observations. Policy A's better aggregate errors are consistent with representing covered no-sales periods as zeros, but this result is conditional on the dataset's coverage assumptions and benchmark protocol.

## 5. Closeout audit results

| Audit | Status | Key result |
|---|---|---|
| Aggregate weighting | PASS | 0 metric mismatches; origin counts reconcile |
| Product metric recomputation | PASS | 0 mismatches |
| Paired equivalence | PASS | Same target keysets, dates, horizon steps, actuals, cutoffs, and metadata |
| Weekly insufficient-data semantics | PASS | 4 total rows: 3 Policy B, 1 Policy A |
| Metric edge cases | PASS | 168 zero-total-actual origins correctly have null WAPE |
| Temporal leakage | PASS | 1,034 histories and 6,674 predictions checked; 0 final-test predictions |
| Static reproducibility | Partial / PASS checks | Source/code hashes, versions, audit counts, candidate products, folds and metric recomputation match |
| Full end-to-end rerun | NOT_RUN | All 1,034 origin-policy forecasts were not rerun in closeout |
| Database verification | NOT_RUN | No DB URL; no DB access |

### Discrepancies that must remain explicit

1. An earlier verbal statement described four weekly Policy B `insufficient_data` fallbacks. The artifacts show four weekly rows total: **three Policy B and one Policy A**. All four used Naive fallback with `selection_fallback_used=True`; do not report four Policy B rows.

2. In `paired_comparison.csv`, RMSE and WAPE deltas correspond to mean-of-origin deltas for all 80 product/frequency comparisons, but not always to pooled product deltas (RMSE: 27/80; WAPE: 29/80). Use `largest_policy_differences.csv` and `macro_product_metrics.csv` for pooled product diagnostics; do not conflate estimands.

3. MAE-first sensitivity is identical to primary on all 1,030 defined origins because MAE and WAPE rankings are identical for common actual arrays in this run. The separate sensitivity artifacts are retained.

4. Full deterministic forecast rerun is **NOT_VERIFIABLE** from this closeout; static hashes and recomputed artifacts are not equivalent to rerunning every model forecast.

## 6. Targeted tests

Recorded command:

```powershell
python -m pytest app/tests/test_mf04_6_zero_fill_policy_benchmark.py app/tests/test_mf04_6_extraction_audit.py -q -p no:cacheprovider
```

Recorded result: **13 passed in 7.30s**, return code 0. This is the test result recorded in the closeout manifest, not a test rerun performed while preparing this document.

## 7. Decision and non-goals

**Permitted conclusion:** Policy A (`ZERO_FILL_THROUGH_CUTOFF`) is preferred on validation evidence within this MF04.6 benchmark.

**Not permitted from this evidence:**

- declaring a final-test winner;
- changing production default preprocessing/zero-fill policy;
- changing production model registry, selection thresholds, or fallback behavior;
- enabling rollout or changing shadow/production policy;
- using the frozen MF04.4 Phase 5 test evidence for tuning.

A final decision, if ever needed, requires a separately approved, independently frozen holdout protocol. Do not tune on that holdout.

## 8. Evidence files

Primary source artifacts are retained under `backtesting_results/mf04_6_zero_fill_policy_v1/`:

- `audit_report.md`, `source_manifest.json`, `product_manifest.csv`
- `daily_audit.csv`, `weekly_audit_primary.csv`, `weekly_audit_secondary.csv`
- `benchmark/report.md`, `benchmark/benchmark_manifest.json`
- `benchmark/aggregate_results_primary.csv`
- `benchmark/origin_results_primary.csv`
- `benchmark/predictions_primary.csv`
- `benchmark/product_results_primary.csv`
- `benchmark/paired_comparison.csv`
- `benchmark/folds.csv`, `benchmark/failures.csv`
- `benchmark/mae_first_sensitivity_*`
- `closeout/final_closeout_report.md`
- `closeout/closeout_manifest.json`
- `closeout/reproducibility_audit.json`
- `closeout/aggregate_weighting_audit.csv`
- Product/macro diagnostics, paired equivalence, temporal leakage, metric edge-case, zero-total-actual and weekly insufficient-data audits.

Supporting code:

- `experiments/mf04_6_zero_fill/core.py`
- `scripts/mf04_6_zero_fill_policy_runner.py`
- `scripts/run_mf04_6_zero_fill_policy_audit.py`
- `tests/test_mf04_6_extraction_audit.py`
- `tests/test_mf04_6_zero_fill_policy_benchmark.py`

## 9. Relationship to MF04 closure

This MF04.6 report is a separate validation-only experiment record. It does not supersede or weaken the MF04.1–MF04.4 closure decisions: production default remains `legacy_production`; `robust_v2` remains evaluation/shadow-only; shadow remains OFF by default; the MF04.4 Phase 5 decision remains `INSUFFICIENT_EVIDENCE`; no rollout is authorized. MF04.6's Policy A validation preference is not an authorization to change production behavior.
