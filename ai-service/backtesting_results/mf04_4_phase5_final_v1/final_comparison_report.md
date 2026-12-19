# MF-04.4 Phase 5 — Final Independent Evaluation Report

**Run ID:** `mf04-4-phase5-3876c8b1cbc3`  
**Freeze manifest SHA-256:** `26880ebdd3db0d13e2afc7942f1cda12221eaeb96660b6d8f365ab231be8bbc4`  
**Final test dataset SHA-256:** `85ed0610bcf841909efa0b8ba8be6699c9a8c6110f5ea5f0950cee55eb7401ef`  
**Evaluation status:** `PASS`  
**Decision category:** `INSUFFICIENT_EVIDENCE`  
**Production default:** `legacy_production` (unchanged; no rollout authorized).

## Policy freeze and final test protocol

- Frozen before reading final dataset contents: policy/config/source hashes in `freeze_manifest.json`.
- Final test evaluation uses the Phase 36 deterministic chronological 60/20/20 split, initial history train+validation, expanding rolling-origin test evaluation step=horizon, frozen selected model per product (selected using train+validation only), and complete-fold coverage requirement.
- `robust_v2` frozen configuration has all thresholds/evidence fields `None`; canonical selector reports `insufficient_evidence` and falls back to `naive` with explicit reasons.
- `legacy_production` retains its existing daily static registry (when present), weekly adaptive selection, WAPE-first ranking, candidate registry, and fallback semantics.

## Daily results

| Policy | Products eligible / total | Forecast success / failed | MAE | RMSE | WAPE | Bias | Rel. bias | Fallback | Insufficient evidence |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| legacy_production | 31/40 | 31/0 | 0.539635 | 1.066577 | 150.067930 | 0.069414 | 0.193035 | 0 | 0 |
| robust_v2 | 31/40 | 31/0 | 0.567577 | 1.351548 | 157.838364 | 0.115896 | 0.322298 | 31 | 31 |

- Paired success products: **31**; selected-model counts: `{"naive": 9, "sarima_7": 1, "sba": 4, "ses": 1, "sma": 9, "tsb": 1, "wma": 6}` (legacy_production) vs `{"naive": 31}` (robust_v2).
- Missing/failed metrics are `null` and never counted as zero; excluded paired products: `[]`.
- Robust vs legacy product-level MAE counts: `{"excluded_no_common_metric": 0, "robust_better": 11, "robust_worse": 11, "tied": 9}`.
- Fold stability summary (legacy_production): `{"improved_folds": 73, "mean_product_fold_mae_std_naive": 0.6154252757066035, "mean_product_fold_mae_std_selected": 0.36540673891951764, "mean_product_relative_improvement": -0.17757822014893734, "note": "descriptive fold counts/variation only; no approved robust_v2 stability threshold is configured", "status_counts": {"descriptive_only": 22, "identical_to_naive": 9}, "tied_folds": 67, "worse_folds": 141}`.
- Fold stability summary (robust_v2): `{"improved_folds": 0, "mean_product_fold_mae_std_naive": null, "mean_product_fold_mae_std_selected": null, "mean_product_relative_improvement": null, "note": "descriptive fold counts/variation only; no approved robust_v2 stability threshold is configured", "status_counts": {"identical_to_naive": 31}, "tied_folds": 0, "worse_folds": 0}`.

## Weekly results

| Policy | Products eligible / total | Forecast success / failed | MAE | RMSE | WAPE | Bias | Rel. bias | Fallback | Insufficient evidence |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| legacy_production | 25/40 | 25/0 | 2.589456 | 4.656495 | 97.513393 | 0.646301 | 0.243383 | 0 | 0 |
| robust_v2 | 25/40 | 25/0 | 2.362805 | 4.524661 | 88.978186 | 0.210366 | 0.079219 | 25 | 25 |

- Paired success products: **25**; selected-model counts: `{"croston": 1, "holt": 2, "naive": 5, "sba": 8, "ses": 1, "sma": 4, "tsb": 1, "wma": 3}` (legacy_production) vs `{"naive": 25}` (robust_v2).
- Missing/failed metrics are `null` and never counted as zero; excluded paired products: `[]`.
- Robust vs legacy product-level MAE counts: `{"excluded_no_common_metric": 0, "robust_better": 10, "robust_worse": 9, "tied": 6}`.
- Fold stability summary (legacy_production): `{"improved_folds": 23, "mean_product_fold_mae_std_naive": 1.001478189008471, "mean_product_fold_mae_std_selected": 0.7770185816786485, "mean_product_relative_improvement": -0.4387934982971206, "note": "descriptive fold counts/variation only; no approved robust_v2 stability threshold is configured", "status_counts": {"descriptive_only": 20, "identical_to_naive": 5}, "tied_folds": 14, "worse_folds": 28}`.
- Fold stability summary (robust_v2): `{"improved_folds": 0, "mean_product_fold_mae_std_naive": null, "mean_product_fold_mae_std_selected": null, "mean_product_relative_improvement": null, "note": "descriptive fold counts/variation only; no approved robust_v2 stability threshold is configured", "status_counts": {"identical_to_naive": 25}, "tied_folds": 0, "worse_folds": 0}`.

## Decision

**Status:** `PASS`  
**Final decision category:** `INSUFFICIENT_EVIDENCE`

- robust_v2 has no approved thresholds/evidence for daily and/or weekly; the frozen canonical selector reports insufficient_evidence and falls back to naive.
- No policy change or threshold tuning is permitted after final-test freeze.

No automatic rollout is authorized. Production remains `legacy_production`.

## Limitations

- The Phase 36 final test window and historical test artifacts already existed and were analyzed in MF-04.3; absolute independence from prior knowledge cannot be claimed.
- Phase 5 does not tune thresholds, models, eligibility, fallback, or formulas on the final test set; frozen robust_v2 config has no approved thresholds/evidence.
- The final dataset is read-only and is not copied into artifacts; only aggregate/per-product metrics and provenance hashes are recorded.
- Final-test results are descriptive evidence for the frozen code/config only; no post-test policy change is allowed.
- robust_v2 has no approved numeric thresholds/evidence and therefore reports insufficient_evidence with naive fallback on every eligible product.
- The Phase 36 final test window was historically observed in MF-04.3; no claim of absolute blinded independence is made.
- Bootstrap intervals are exploratory product-level intervals, not significance tests.
