# MF04.6 — Benchmark Final Review & Closeout

- Generated (UTC): `2026-12-19T20:20:03.128402Z`
- Benchmark directory: `C:\skripsi\worktrees\main\ai-service\backtesting_results\mf04_6_zero_fill_policy_v1\benchmark`
- Closeout directory: `C:\skripsi\worktrees\main\ai-service\backtesting_results\mf04_6_zero_fill_policy_v1\closeout`
- Review scope: validation benchmark artifacts only; final test holdout not accessed for training, selection, or prediction.

## Verification Status

- `aggregate_weighting_status`: **PASS**
- `product_metric_recomputation_status`: **PASS**
- `paired_equivalence_status`: **PASS**
- `weekly_insufficient_semantics_status`: **PASS**
- `metric_edge_case_status`: **PASS**
- `temporal_leakage_status`: **PASS**
- `reproducibility_status`: **NOT_VERIFIABLE**

## 1. Aggregate Metric Calculation & Weighting

- Status: **PASS**
- Metric mismatches vs independent recomputation: `0`
- Origin count/success mismatches: `0`
- MAE, RMSE, bias, zero forecast rate, actual zero rate, and totals are pooled over all prediction rows (horizon observation weighting).
- WAPE is `100 * sum(abs(error)) / sum(actual)` over pooled observations; undefined as `None` when total actual is zero.
- All-zero horizon rates are unweighted means over successful origin horizons (fixed horizon length per frequency).
- Macro-average per product is reported separately in `macro_product_metrics.csv` and does not replace the primary pooled metrics.

| Frequency | Policy | Observations | MAE | RMSE | WAPE | Bias | Zero forecast rate | Actual zero rate | All-zero horizon rate |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| daily | ZERO_FILL_THROUGH_CUTOFF | 2961 | 0.674126 | 1.127818 | 128.946150 | 0.053194 | 0.387707 | 0.674434 | 0.189125 |
| daily | EXCLUDE_TRAILING_ZERO_PERIODS | 2961 | 0.955133 | 1.280219 | 182.696987 | 0.545319 | 0.000000 | 0.674434 | 0.189125 |
| weekly | ZERO_FILL_THROUGH_CUTOFF | 376 | 2.693447 | 5.047834 | 70.969591 | -0.102646 | 0.095745 | 0.151596 | 0.042553 |
| weekly | EXCLUDE_TRAILING_ZERO_PERIODS | 376 | 2.732760 | 5.062037 | 72.005458 | 0.274193 | 0.000000 | 0.151596 | 0.042553 |

## 2. Macro-Average Product Diagnostics

`macro_product_metrics.csv` contains unweighted mean/median/min/max across the 40 product-level pooled metrics per frequency/policy; WAPE macro uses only products with defined WAPE.

Selected macro means (mean across products):

| Frequency | Policy | Macro MAE | Macro RMSE | Macro WAPE (defined) | Macro Bias |
|---|---|---:|---:|---:|---:|
| daily | ZERO_FILL_THROUGH_CUTOFF | 0.690361 | 1.009530 | 146.465332 | 0.081821 |
| daily | EXCLUDE_TRAILING_ZERO_PERIODS | 0.964982 | 1.193975 | 256.011801 | 0.568517 |
| weekly | ZERO_FILL_THROUGH_CUTOFF | 2.722423 | 3.428046 | 82.940193 | -0.110838 |
| weekly | EXCLUDE_TRAILING_ZERO_PERIODS | 2.829816 | 3.472435 | 83.508056 | 0.468033 |

## 3. Largest Policy A/B Differences (Product-Level Pooled)

### daily — top 5 by |MAE B−A|

| Product | MAE A | MAE B | ΔMAE B−A | ΔWAPE B−A | Direction |
|---|---:|---:|---:|---:|---|
| 08574b074924071f4e201e151b152b4e | 0.505027 | 1.573468 | 1.068441 | 283.689601 | B_worse |
| 0a57f7d2c983bcf8188589a5fea4a8da | 0.114286 | 1.096351 | 0.982066 | 859.307499 | B_worse |
| 54d9ac713e253fa1fae9c8003b011c2a | 0.468765 | 1.353077 | 0.884312 | 619.018524 | B_worse |
| 601a360bd2a916ecef0e88de72a6531a | 0.217431 | 0.776438 | 0.559007 | 307.453763 | B_worse |
| 165f86fe8b799a708a20ee4ba125c289 | 0.326531 | 0.827619 | 0.501088 | 153.458308 | B_worse |

### weekly — top 5 by |MAE B−A|

| Product | MAE A | MAE B | ΔMAE B−A | ΔWAPE B−A | Direction |
|---|---:|---:|---:|---:|---|
| 3fbc0ef745950c7932d5f2a446189725 | 2.535714 | 6.607143 | 4.071429 | 77.551020 | B_worse |
| 165f86fe8b799a708a20ee4ba125c289 | 2.190773 | 3.194379 | 1.003606 | 36.494762 | B_worse |
| 7ce94ab189134e2d3c05f496d635419c | 2.000000 | 3.000000 | 1.000000 | 33.333333 | B_worse |
| 84f456958365164420cfc80fbe4c7fab | 1.764396 | 1.014396 | -0.750000 | -27.272727 | B_better |
| 0a57f7d2c983bcf8188589a5fea4a8da | 3.214286 | 2.702356 | -0.511929 | -51.192937 | B_better |

Paired origin counts and pooled product metrics are in `largest_policy_differences.csv`. Policy A is only a validation-preferred candidate at most; no final-test winner is declared.

## 4. Four Weekly `insufficient_data` Rows

- Total weekly selection `insufficient_data` rows: `4`
- Policy A rows: `1`; Policy B rows: `3`
- **Discrepancy:** Prompt/review stated four weekly Policy B insufficient_data fallbacks; artifacts contain 4 total rows: 3 Policy B and 1 Policy A.
- Fallback semantics status: **PASS**
- All rows selected `naive` fallback with `selection_fallback_used=True`, forecast status success, and naive forecasts matching the last training value.
- All paired target actual values are unchanged; detail is in `weekly_insufficient_data_audit.csv`.

## 5. Paired Comparison Equivalence

- Status: **PASS**
- Policy A and Policy B have identical target keysets, target dates, horizon steps, actual values, origin cutoffs, and target metadata for all daily and weekly predictions.
- `paired_comparison.csv` fold counts and win/tie/loss counts reconcile with `origin_results_primary.csv`.

## 6. Metric Edge Cases

- Status: **PASS**
- Zero-total-actual origins: `168`; all have WAPE null, none replaced by zero.
- Origin WAPE null count: `168`; non-zero actual origins have defined WAPE.
- Zero forecast rate, actual zero rate, all-zero horizon rate, and forecast-all-zero horizon rate reconcile against predictions.
- MAE-first sensitivity is stored separately; it is identical to primary in this run (0 selected-model differences), as expected from WAPE/MAE ordering equivalence for common actual arrays.

## 7. Temporal Leakage Audit

- Status: **PASS**
- Rebuilt training histories checked: `1034` (all origin-policy rows).
- Prediction rows checked: `6674`.
- Final-test prediction rows: `0`.
- Every training history ends at or before its origin cutoff and strictly before target_start.
- Every target date is strictly after origin cutoff and within validation, before final test start.
- Final test dates do not enter training, selection inputs, or predictions.
- Selection function accepts only training history and frequency; no target/test inputs.

## 8. Reproducibility

- Overall static reproducibility status: **NOT_VERIFIABLE**
- Source CSV SHA, audit manifest SHA, module/runner/audit-script code hashes match recorded manifest values.
- Canonical daily/weekly audit counts and folds/candidate products regenerate exactly from source using the recorded code.
- Aggregate and product metrics recompute exactly from predictions.
- **NOT_VERIFIABLE:** full end-to-end rerun of all 1,034 origin-policy forecasts was not executed in closeout; it would require a separate output directory. See `reproducibility_audit.json`.

## 9. Discrepancies and Limitations

- Weekly insufficient_data fallback count discrepancy: artifacts contain 4 total weekly rows, but only 3 are Policy B and 1 is Policy A; the prior verbal statement of 'four weekly Policy B fallbacks' is not supported by artifacts.
- paired_comparison.csv `rmse_b_minus_a` matches mean-of-origin delta for 80/80 products and matches pooled product delta for 27/80 products; product-level pooled diagnostics are in largest_policy_differences.csv.
- paired_comparison.csv `wape_b_minus_a` matches mean-of-origin delta for 80/80 products and matches pooled product delta for 29/80 products; product-level pooled diagnostics are in largest_policy_differences.csv.
- Full end-to-end benchmark rerun is NOT_VERIFIABLE (not executed); static source/config/folds/code/metric reproducibility checks are recorded.
- DB verification in the source audit remains NOT_RUN; no database access was performed in closeout.
- MAE-first sensitivity is identical to primary on all 1,030 defined origins in this run because WAPE and MAE rank identically for common actual arrays; separate files are preserved.

## 10. Recommendation

- Mark **Policy A (`ZERO_FILL_THROUGH_CUTOFF`) as preferred on validation evidence only** for this MF04.6 benchmark, subject to the mixed paired/product results and limitations above.
- Do **not** declare a final test winner, change production defaults, model registry, thresholds, or rollout decisions based on this validation-only closeout.
- If a final decision is needed, run an independently frozen holdout/test evaluation in a separate approved protocol without tuning on test.
- Optional reproducibility closure: perform a full deterministic rerun in a separate output directory and compare artifact hashes; closeout marks this `NOT_VERIFIABLE` because it was not executed.

## 11. Targeted Tests

- Command: `python -m pytest app/tests/test_mf04_6_zero_fill_policy_benchmark.py app/tests/test_mf04_6_extraction_audit.py -q -p no:cacheprovider`
- Return code: `0`
- Result: **13 passed in 7.30s**
