# MF-04.3 — Forecasting Model Performance Analysis

## 1. Executive Summary

This document is an analysis-only review of the Phase 36 validation and final-test evidence for the forecasting models. No application code, forecasting formula, model-selection rule, threshold, production configuration, database, or historical Phase 36 artifact was modified. The primary evidence is the post-correction Phase 36 artifact copy at `C:\Users\user\AppData\Local\Temp\opencode\mf04_phase36_post_audit_20261219\backtesting_results\phase36` (mtime 19 Dec 2026 10:36–10:38), whose pooled metrics match the supplied historical Phase 36 evidence to four decimal places. The old tracked artifacts under `ai-service/backtesting_results/phase36` are pre-correction artifacts and are not used for the primary conclusions; see Section 2 and Section 12.

### Measured headline findings

- **Daily is only a small, inconsistent win.** Across **31 evaluated products / 2,856 paired observations**, the selected model beats Naive on pooled MAE (`0.539635` vs `0.567577`, −4.92%), pooled RMSE (`1.066577` vs `1.351548`, −21.08%), pooled WAPE (`150.0679%` vs `157.8384%`, −7.77 percentage points), and pooled bias (`+0.069414` vs `+0.115896`). But product-level MAE is **11 wins / 9 ties / 11 losses**; excluding the 9 Naive-selected ties, non-Naive choices are **11 wins / 11 losses** (two-sided sign test p = 1.0). The improvement is concentrated in WMA/SMA and in reduced large errors; SBA, TSB, SES, and SARIMA_7 selected products mostly lose to Naive on test. Evidence: `test/daily/test_model_comparison.csv`, `test/daily/test_predictions.csv`, `test/daily/test_model_metrics.csv` in the post-audit artifact root; analysis recomputation `C:\Users\user\AppData\Local\Temp\opencode\mf04_3_analysis\daily_full_analysis.csv`.
- **Weekly is a measured loss, driven overwhelmingly by SBA overforecasting.** Across **25 evaluated products / 328 paired observations**, selected models lose to Naive on pooled MAE (`2.460805` vs `2.362805`, +4.15%), pooled WAPE (`92.6686%` vs `88.9782%`, +3.69 pp), and essentially tie/worsen on RMSE (`4.529357` vs `4.524661`, +0.10%). Product-level MAE is **10 wins / 5 ties / 10 losses**; non-Naive choices are **10 wins / 10 losses** (p = 1.0). Pooled bias is strongly positive and much larger than Naive: `+0.733383` vs `+0.210366` (+0.523017 per observation). SBA is the clearest specific failure: it was selected for **10 of 30 locked products** (9 evaluated), lost Naive on **8 of 9**, had mean test MAE delta `+0.6367`, mean selected bias `+1.3948`, and accounted for **174.34 of 240.55 total positive bias units (72.5%)** and **+340.86 of the +13.95 net squared-error difference** versus Naive. Evidence: `test/weekly/test_model_comparison.csv`, `test/weekly/test_predictions.csv`, `test/weekly/test_model_metrics.csv`, and `weekly_full_analysis.csv`.
- **Validation-to-test generalization is weak and partly reverses.** Pooled selected-vs-Naive MAE advantage shrank from `−0.111047` (−16.05% vs Naive) on validation to `−0.027942` (−4.92%) on test for daily, and **reversed** from `−0.549426` (−19.29%) on validation to `+0.097999` (+4.15% worse) on test for weekly. For every non-Naive product the selected model improved on validation by construction; only **11/22 daily** and **10/20 weekly** improved on test. Spearman correlation between per-product validation and test MAE delta is `−0.151` (daily, n=31) and `−0.166` (weekly, n=25), i.e. no positive rank generalization. Validation pooled bias was already positive for weekly selected models (`+0.232108` vs Naive `−0.032051`), and it widened on test while test demand fell (mean actual per observation `3.2457` → `2.6555`; zero fraction `20.09%` → `30.79%`). Daily mean actual fell `0.5105` → `0.3596` and zero fraction rose `68.54%` → `77.73%`.
- **Weekly forecasts are flat across the horizon while test demand falls.** Across all 328 paired weekly observations, mean selected prediction stays essentially constant at `3.395 / 3.391 / 3.387 / 3.383` for horizon steps 1–4, while mean actual demand falls from `3.134` to `1.951`; selected bias therefore grows from `+0.261` to `+1.432`, and Naive bias also grows from `−0.268` to `+0.915`. This is consistent with a systematic overforecast at longer weekly lead times and with models that forecast a persistent/flat level. Evidence: `test/weekly/test_predictions.csv` grouped by `step`; `weekly_full_analysis.csv`.
- **Metric aggregation changes some conclusions.** Pooled metrics are observation-weighted and WAPE/RMSE weighted by demand/error scale; unweighted product averages can flip signs. Daily pooled WAPE improves (`150.07%` vs `157.84%`) while the unweighted mean of per-product WAPE is slightly worse (`163.72%` vs `163.37%`). Weekly pooled RMSE is slightly worse (`4.5294` vs `4.5247`) while the unweighted mean of product RMSE is better (`3.2669` vs `3.3669`). The supplied historical Phase 36 metrics are pooled paired metrics (reproduced by `ai-service/scripts/run_phase36_analisis_pooled.py:8-20,62-104`), not simple product averages. Ties are mostly products where Naive itself was selected (`9` daily, `5` weekly evaluated).

### Bottom line

The daily selected policy has a modest average benefit but is not consistently better per product. The weekly selected policy is not better than Naive on the final test set, and the strongest measured explanation is not a single universal modeling failure but the interaction of **SBA overforecasting on erratic/short weekly series**, **validation-selection overfitting/noise**, **demand-level distribution shift**, and **flat-horizon forecasts under declining test demand**. Product-level sample sizes and selectors are small (weekly: median 12 test observations / 3 folds per product; 12–16 validation observations per product), so model ranking is noisy. These are measured associations; causal attribution is limited by missing candidate-level test runs and missing run provenance (Section 12).

## 2. Dataset and Experiment Configuration

### 2.1 Data and split facts (measured)

Primary raw dataset: `ai-service/data/olist_dataset_final.csv` (read-only inspection; `ai-service/app/services/backtesting/data_loader.py` filters rows with non-null `sales`).

| Item | Daily | Weekly | Source |
|---|---:|---:|---|
| Raw dataset rows / valid Sales rows | 7,221 total / 4,394 valid | same | raw CSV inspection; `validation_split_metadata.json` |
| Products in raw Sales data | 40 | 40 | raw CSV inspection; `audit_report.json` in tracked artifacts agrees |
| Total valid Sales quantity | 7,455 | 7,455 | raw CSV inspection; `validation_split_metadata.json` |
| Sales date range | 2017-01-15 to 2018-08-27 | 2017-01-16 to 2018-08-20 (post-correction ISO week split) | raw CSV; `validation_split_metadata.json` |
| Total split dates | 590 | 84 | `validation_split_metadata.json` |
| Train dates / rows | 354 / 7,321 | 50 / 1,013 | `validation_split_metadata.json` |
| Validation dates / rows | 118 / 4,570 | 17 / 654 | `validation_split_metadata.json` |
| Test dates / rows | 118 / 3,497 | 17 / 496 | `validation_split_metadata.json` |
| Train range | 2017-01-15 → 2018-01-03 | 2017-01-16 → 2017-12-25 | `validation_split_metadata.json` |
| Validation range | 2018-01-04 → 2018-05-01 | 2018-01-01 → 2018-04-23 | `validation_split_metadata.json` |
| Test range | 2018-05-02 → 2018-08-27 | 2018-04-30 → 2018-08-20 | `validation_split_metadata.json` |
| Horizon / min train / step | 7 / 28 / 7 | 4 / 12 / 4 | `validation_split_metadata.json` |
| Candidate models | 11 | 10 | `run_phase36_validation.py:78-139`; metadata `expected_models` |
| Selected products in decision lock | 35 (5 skipped: no train obs) | 30 (10 skipped: 5 no train obs + 5 train <12 weeks) | `validation_model_selection.csv`, `validation_skipped_products.csv` |
| Test evaluated products | 31 | 25 | `test_metadata_all.json`; `test_model_comparison.csv` |
| Test skipped products | 4 (no test observations) | 5 (4 no test obs + 1 only 1 test period) | `test_skipped_products.csv` |
| Paired evaluated observations | 2,856 | 328 | `test_model_comparison.csv`; recomputed paired predictions |
| Test observations in split / trailing ignored | 2,956 / 100 | 359 / 31 | `test_metadata_all.json` |
| Evaluated observations per product | min 7 / median 105 / max 112 | min 4 / median 12 / max 16 | recomputed `daily_full_analysis.csv`, `weekly_full_analysis.csv` |
| Test folds per product | min 1 / median 15 / max 16 | min 1 / median 3 / max 4 | recomputed from `test_fold_metrics.csv` |
| History size before first test fold | min 147 / median 325 / max 472 | min 29 / median 49 / max 67 | recomputed from `test_fold_metrics.csv` |
| Mean actual per test observation | 0.359594 | 2.655488 | recomputed paired predictions |
| Test zero-actual fraction | 77.73% | 30.79% | recomputed paired predictions |

- **Dataset composition:** 40 products, 4,394 valid Sales rows, total quantity 7,455, no synthetic data is declared in the supplied dataset; raw inspection confirms 2,827 review rows are excluded from the sales loader by `data_loader.py`.
- **Protocol:** chronological split by shared unique dates (`temporal_split.py:73-121`), expanding-window rolling-origin evaluation (`holdout_backtest_engine.py:154-250`), and a validation-only selection lock. The final test runner runs only the locked selected model and Naive (`run_phase36_test.py:135-149,227-312`); metadata records `selection_changed_using_test: false` and `model_selection_changed_using_test: false` (`test_metadata_all.json`; `run_phase36_test.py:510,583`). Each fold predicts the next horizon and appends only observations strictly before the next origin (`holdout_backtest_engine.py:237-250`).
- **Validation selection:** per product and frequency, validation metrics are computed from predictions; candidates are ranked by MAE, RMSE, WAPE, then model name; if the best non-Naive MAE is not strictly lower than Naive MAE, Naive is selected (`validation_selection.py:20-60,68-76,158-195`). In the post-audit lock all selections had `selection_reason = best_validation_mae`; no `naive_baseline_fallback` was triggered (the tied/best cases selected Naive directly). Decision-lock CSVs are byte-identical to the validation selection CSVs in the post-audit copy (SHA-256 check in this analysis).
- **Metric definitions:** MAE and RMSE are means over observations; WAPE is `sum(|actual-error|) / sum(|actual|) * 100` and is undefined when total actual is zero; bias is `mean(predicted − actual)` so positive = overforecast (`ai-service/app/services/backtesting/evaluation/metrics.py:32-72`).
- **Intermittency:** diagnostics are computed from **train data only** using ADI = periods / positive-demand periods, CV² = variance(positive demand)/mean²(positive demand), with Syntetos–Boylan-style thresholds `smooth` (ADI<1.32, CV²<0.49), `intermittent` (ADI≥1.32, CV²<0.49), `erratic` (ADI<1.32, CV²≥0.49), `lumpy` (ADI≥1.32, CV²≥0.49) (`evaluation/intermittency.py:5-60`).
- **Post-audit vs old tracked artifacts:** The old tracked `ai-service/backtesting_results/phase36` (commit `f9d63e77`, 2026-11-26) has weekly split total 85 dates and test start 2018-05-07, while the post-audit copy has 84 weekly dates and test start 2018-04-30 because the partial-week correction dropped edge partial weeks; its weekly selected models and metrics differ. As the prompt notes, weekly pre/post results are not directly comparable. All primary numbers in this document use the post-audit copy; the old tracked files were inspected only to verify the discrepancy and are not overwritten.
- **Current production selector context (important scope distinction):** the current code's operational adaptive selector differs from the Phase 36 offline protocol: it uses a minimum of 21 daily / 8 weekly points, 2 walk-forward validation folds, a candidate list that omits Prophet and selects Holt-Winters/SARIMA/ARIMA conditionally, and sorts by WAPE first then MAE/RMSE when WAPE exists (`ai-service/app/services/forecasting_v2/adaptive_selection/validation.py:12-13,41-74,107-133`). Phase 36's offline selector uses all validation folds, MAE first, and the full candidate list (`run_phase36_validation.py:48-139`; `validation_selection.py:68-76`). Therefore Phase 36 is evidence about the offline backtesting protocol, not a direct measurement of the current online adaptive selector. No production selector code was changed in this phase.
- **Candidate model implementation inspected:** Naive/SMA/WMA (`models/baseline.py:28-85`), SES/Holt/Holt-Winters, SARIMA/Prophet (`models/statistical.py`, Prophet has `yearly_seasonality=False`), Croston/SBA/TSB (`models/intermittent.py:51-172`); `run_phase36_validation.py` uses `alpha=0.1` for Croston/SBA and `alpha=0.1, beta=0.1` for TSB. Many selected baseline/intermittent models return a constant over the horizon (`np.full(horizon, ...)`), which matters for the weekly step effect in Section 4.
- **Analysis artifacts:** Additional read-only analysis scripts and derived tables were placed outside the repository at `C:\Users\user\AppData\Local\Temp\opencode\mf04_3_analysis\` (e.g. `analyze_full.py`, `analyze_bias.py`, `analyze_corr.py`, `analyze_patterns.py`, `analysis_results.json`, `{daily,weekly}_full_analysis.csv`). No production file or historical artifact was modified.

## 3. Daily Performance Analysis

### 3.1 Pooled vs product-level results (measured)

Post-audit final test, 31 products / 2,856 paired observations:

| Metric | Selected | Naive | Delta (Selected − Naive) | Relative reading |
|---|---:|---:|---:|---|
| Pooled MAE | 0.539635 | 0.567577 | −0.027942 | 4.92% lower than Naive |
| Pooled RMSE | 1.066577 | 1.351548 | −0.284970 | 21.08% lower than Naive |
| Pooled WAPE | 150.0679% | 157.8384% | −7.7704 pp | 4.92% lower than Naive |
| Pooled bias | +0.069414 | +0.115896 | −0.046482 | Both positive; selected overforecast is lower |
| Mean of product MAE | 0.523418 | 0.554819 | −0.031401 | same direction |
| Mean of product WAPE | 163.7169% | 163.3670% | +0.3500 pp | sign flips from pooled |
| Median product MAE | 0.544643 | 0.591837 | −0.047194 | same direction |

### 3.2 Product win/loss and error concentration

- Product MAE: **11 wins / 9 ties / 11 losses**. All 9 ties are products where the locked selected model is Naive (selected predictions equal Naive predictions). For the 22 non-Naive products, **11 wins / 0 ties / 11 losses** (sign test p = 1.0). RMSE: **20 wins / 9 ties / 2 losses**; WAPE: **11 wins / 8 ties / 11 losses** (`daily_full_analysis.csv`; `test/daily/test_model_comparison.csv`).
- Pooled error reduction is concentrated in a subset of products: total absolute-error sum changes by `−79.80` (selected minus Naive) while total squared-error sum changes by `−1,968.05`. By selected-model grouping, WMA contributes `−1,582.04` squared-error difference and SMA `−215.00`, while SBA (`+46.88` absolute-error difference, though squared error −134.95), TSB, SARIMA_7, and SES lose on MAE. Top 3 products account for 23.5% of selected absolute error and 49.7% of selected squared error (`daily_full_analysis.csv`).
- Daily bias is **17 positive / 13 negative** selected products vs **19 positive / 10 negative** Naive products; mean absolute bias falls from `0.197202` (Naive) to `0.104672` (Selected). Selected total predicted quantity is `1,225.25` vs actual `1,027.00` (+19.30% of actual), compared with Naive `1,358.00` (+32.23%). The selected policy reduces, but does not eliminate, positive total overforecast.
- Daily fold behavior is mixed: selected beats Naive in early folds (e.g., fold 1 ΔMAE −0.099, fold 2 −0.236) but loses in several middle/late folds (fold 4 +0.159, fold 5 +0.124, fold 7 +0.071, fold 9 +0.034), while actual mean declines from `0.968` in fold 1 to mostly `0.17–0.39` later (`daily_full_analysis.csv`; derived from `test_fold_metrics.csv`). The 150% WAPE is consistent with very low daily demand and 77.7% zero-actual observations in the test window; zero-actual total is not the cause of WAPE magnitude (the paired total actual is 1,027), but low demand makes absolute percentage error large.

## 4. Weekly Performance Analysis

### 4.1 Pooled vs product-level results (measured)

Post-audit final test, 25 products / 328 paired observations:

| Metric | Selected | Naive | Delta (Selected − Naive) | Relative reading |
|---|---:|---:|---:|---|
| Pooled MAE | 2.460805 | 2.362805 | +0.097999 | 4.15% worse than Naive |
| Pooled RMSE | 4.529357 | 4.524661 | +0.004696 | 0.10% worse (near tie) |
| Pooled WAPE | 92.6686% | 88.9782% | +3.6905 pp | 4.15% worse than Naive |
| Pooled bias | +0.733383 | +0.210366 | +0.523017 | Selected overforecasts much more |
| Mean of product MAE | 2.444571 | 2.342500 | +0.102071 | same direction |
| Mean of product RMSE | 3.266859 | 3.366931 | −0.100072 | sign flips from pooled RMSE |
| Mean of product WAPE | 112.7199% | 107.8174% | +4.9024 pp | same direction |

### 4.2 Product wins/losses and model concentration

- Product MAE: **10 wins / 5 ties / 10 losses**. All 5 ties are Naive-selected products. Non-Naive products: **10 wins / 0 ties / 10 losses** (sign test p = 1.0). RMSE: **12 wins / 5 ties / 8 losses**; WAPE: **10 wins / 4 ties / 10 losses** (`weekly_full_analysis.csv`; `test/weekly/test_model_comparison.csv`).
- Total absolute error delta is `+32.14` (selected worse); total squared error delta is `+13.95` (selected slightly worse). **SBA alone has `+73.00` absolute-error difference and `+340.86` squared-error difference**; other selected models collectively offset it (WMA −76.55 squared error, Prophet −119.86, ARIMA −51.44, SMA −41.96, TSB −23.47, SES −13.64). Thus the small pooled RMSE loss and the MAE/WAPE loss are disproportionately driven by SBA, not by all selected models uniformly.
- Top 3 weekly products account for 32.6% of selected absolute error and **71.3% of selected squared error**; the largest losses are SBA products `461f43be...` (ΔMAE +1.3306, selected bias +0.6368), `422879e1...` (ΔMAE +1.2833, bias +2.7811), `54d9ac71...` (ΔMAE +0.9411, bias +1.9820), and `368c6c73...` (ΔMAE +0.6658, bias +2.6993).

### 4.3 Positive bias and systematic overforecast evidence

- Selected weekly bias is positive `+0.733383` overall (selected total predicted excess = `+240.55` quantity units over actual `871`, i.e. **+27.62% of actual**), versus Naive `+0.210366` (`+69.00` units, **+7.92% of actual**). Per product, selected bias is positive for **16/25** products vs **11/25** for Naive; selected absolute bias is worse than Naive for **12/25** products. In 6 products selected bias is positive while Naive bias is negative (`weekly_full_analysis.csv`).
- **SBA contribution:** SBA has 9 evaluated products / 124 observations, pooled selected bias `+1.40599` vs Naive `+0.13710`, and contributes `+174.34` bias units (72.5% of selected total positive bias); Naive-selected products contribute `+86.00` (35.8%), while WMA (`+10.14`), ARIMA (`+7.65`), SMA (`+2.86`) nearly neutral and Prophet/SES/TSB offset negatively. SBA mean bias is positive on its selected products and its test MAE loses Naive on 8/9 (`weekly_model_table` below; `weekly_full_analysis.csv`).
- **Horizon step effect:** Across all paired weekly observations, selected prediction mean is flat `3.395 → 3.391 → 3.387 → 3.383` for steps 1–4 while actual mean falls `3.134 → 3.159 → 2.378 → 1.951`; selected bias rises `+0.261 → +0.232 → +1.009 → +1.432`. Naive bias also rises `−0.268 → −0.293 → +0.488 → +0.915`, showing a general late-horizon overforecast that selected SBA-heavy forecasts amplify. This is measured from `test/weekly/test_predictions.csv`; it is consistent with a hypothesis that constant/flat forecasts are poorly aligned with declining demand at longer lead times, not proof of causation.
- **Fold effect:** selected bias by fold is `+0.005` (fold 1, n=25 products), `+1.244` (fold 2, n=23), `+1.184` (fold 3, n=22), `+0.446` (fold 4, n=12); Naive bias is `−0.060`, `+0.728`, `+0.205`, `−0.208`. The post-fold-1 deterioration aligns with a lower-demand test period and model level mismatch (`weekly_full_analysis.csv`).

## 5. Per-Product Comparison

The tables below list every product with a successful selected/Naive test comparison. `n_obs` is the number of evaluated observations contributing to each product's metrics; test observations available can be larger when trailing observations cannot fill a full horizon (the `trailing_observations_ignored` column is in `test_model_comparison.csv`). WAPE is `N/A` for the all-zero test product `4c2394abfbac7ff59ec7a420918562fa` (both selected and Naive MAE are 0). Full underlying per-product fields, including validation metrics, RMSE, WAPE, bias, patterns, raw volume, history length, and zero fractions, are in `C:\Users\user\AppData\Local\Temp\opencode\mf04_3_analysis\daily_full_analysis.csv` and `weekly_full_analysis.csv`; source predictions are `test/daily/test_predictions.csv` and `test/weekly/test_predictions.csv`.

### 5.1 Daily per-product comparison (sorted worst to best ΔMAE)

| product_id | selected | n_obs | sel MAE | naive MAE | ΔMAE | sel RMSE | naive RMSE | sel WAPE | naive WAPE | sel bias | naive bias | pattern | test zero% |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 6f3b5b605d91b7439c5e3f5a8dffeea7 | sba | 112 | 0.9003 | 0.6339 | 0.2664 | 1.0904 | 1.0649 | 193.9207 | 136.5385 | 0.3208 | 0.2232 | intermittent | 72.3 |
| 7c1bd920dbdf22470b68bde975dd3ccf | sba | 112 | 0.3055 | 0.1339 | 0.1716 | 0.3835 | 0.3896 | 228.1170 | 100.0000 | 0.0957 | -0.1339 | intermittent | 87.5 |
| 422879e10f46682990de24d770e7f83d | tsb | 105 | 1.0342 | 0.8667 | 0.1675 | 1.6166 | 1.6705 | 144.7831 | 121.3333 | 0.2486 | 0.0857 | lumpy | 70.5 |
| 7ce94ab189134e2d3c05f496d635419c | wma | 14 | 0.5306 | 0.4286 | 0.1020 | 0.6268 | 0.7559 | 123.8095 | 100.0000 | -0.0714 | -0.4286 | intermittent | 64.3 |
| 154e7e31ebfa092203795c972e5804a6 | sma | 98 | 0.2668 | 0.2143 | 0.0525 | 0.6491 | 0.6624 | 186.7347 | 150.0000 | -0.0102 | -0.0714 | intermittent | 90.8 |
| 656e0eca68dcecf6a31b8ececfabe3e8 | sma | 91 | 0.2889 | 0.2418 | 0.0471 | 0.7944 | 0.8771 | 119.4805 | 100.0000 | -0.1319 | -0.2418 | intermittent | 90.1 |
| 36f60d45225e60c7da4558b070ce4b60 | sma | 63 | 0.0862 | 0.0476 | 0.0385 | 0.2857 | 0.2817 | 180.9524 | 100.0000 | -0.0000 | -0.0476 | intermittent | 96.8 |
| 0bcc3eeca39e1064258aa1e932269894 | sarima_7 | 112 | 0.3917 | 0.3571 | 0.0346 | 0.5425 | 0.6547 | 162.4862 | 148.1481 | -0.0051 | -0.0536 | lumpy | 81.2 |
| 89321f94e35fc6d7903d36f74e351d40 | sma | 105 | 0.6871 | 0.6571 | 0.0299 | 0.9397 | 0.9808 | 109.3074 | 104.5455 | 0.0095 | 0.1048 | intermittent | 52.4 |
| 5a848e4ab52fd5445cdc07aab1c40e48 | ses | 105 | 0.0722 | 0.0571 | 0.0150 | 0.1843 | 0.2390 | 252.6018 | 200.0000 | 0.0184 | 0.0381 | intermittent | 97.1 |
| 389d119b48cf3043d311335e499d9c6b | sba | 105 | 0.7483 | 0.7333 | 0.0150 | 0.9178 | 1.0735 | 137.8444 | 135.0877 | 0.0339 | -0.0095 | lumpy | 67.6 |
| 35afc973633aaeb6b877ff57b2793310 | naive | 98 | 0.5918 | 0.5918 | 0.0000 | 0.9689 | 0.9689 | 193.3333 | 193.3333 | 0.1224 | 0.1224 | intermittent | 77.6 |
| 4c2394abfbac7ff59ec7a420918562fa | naive | 35 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | N/A | N/A | 0.0000 | 0.0000 | lumpy | 100.0 |
| 2b4609f8948be18874494203496bc318 | naive | 112 | 0.4911 | 0.4911 | 0.0000 | 0.8814 | 0.8814 | 127.9070 | 127.9070 | -0.1339 | -0.1339 | intermittent | 70.5 |
| 2028bf1b01cafb2d2b1901fca4083222 | naive | 105 | 0.1524 | 0.1524 | 0.0000 | 0.4364 | 0.4364 | 145.4545 | 145.4545 | -0.0381 | -0.0381 | intermittent | 91.4 |
| 84f456958365164420cfc80fbe4c7fab | naive | 91 | 0.6154 | 0.6154 | 0.0000 | 0.8644 | 0.8644 | 155.5556 | 155.5556 | 0.2198 | 0.2198 | intermittent | 62.6 |
| 52c80cedd4e90108bf4fa6a206ef6b03 | naive | 112 | 0.5446 | 0.5446 | 0.0000 | 1.0564 | 1.0564 | 217.8571 | 217.8571 | 0.1875 | 0.1875 | intermittent | 81.2 |
| 78efe838c04bbc568be034082200ac20 | naive | 112 | 0.8125 | 0.8125 | 0.0000 | 1.3127 | 1.3127 | 202.2222 | 202.2222 | 0.3482 | 0.3482 | intermittent | 67.0 |
| 595fac2a385ac33a80bd5114aec74eb8 | naive | 112 | 0.6339 | 0.6339 | 0.0000 | 1.0045 | 1.0045 | 136.5385 | 136.5385 | -0.1518 | -0.1518 | intermittent | 70.5 |
| 368c6c730842d78016ad823897a372db | naive | 112 | 0.6429 | 0.6429 | 0.0000 | 1.0774 | 1.0774 | 153.1915 | 153.1915 | 0.0179 | 0.0179 | lumpy | 73.2 |
| 0aabfb375647d9738ad0f7b4ea3653b1 | wma | 70 | 0.1673 | 0.1714 | -0.0041 | 0.2844 | 0.4140 | 234.2857 | 240.0000 | 0.0429 | 0.0286 | intermittent | 92.9 |
| 461f43be3bdf8844e65b62d9ac2c7a5a | sma | 91 | 0.4050 | 0.4176 | -0.0126 | 0.7580 | 0.8516 | 131.6327 | 135.7143 | 0.0220 | 0.0000 | intermittent | 80.2 |
| 54d9ac713e253fa1fae9c8003b011c2a | wma | 91 | 0.1209 | 0.1538 | -0.0330 | 0.3182 | 0.5345 | 275.0000 | 350.0000 | 0.0549 | 0.1099 | intermittent | 96.7 |
| 53759a2ecddad2bb87a079a1f1519f73 | sba | 112 | 0.6451 | 0.6786 | -0.0335 | 0.8127 | 1.2748 | 195.2638 | 205.4054 | 0.1883 | 0.2321 | lumpy | 79.5 |
| 7a10781637204d8d10485c71a6108a2e | wma | 7 | 0.6276 | 0.7143 | -0.0867 | 0.7500 | 0.8452 | 39.9351 | 45.4545 | -0.1786 | 0.4286 | intermittent | 0.0 |
| 99a4788cb24856965c36a24e339b6058 | sma | 105 | 0.7048 | 0.8190 | -0.1143 | 0.9476 | 1.1464 | 115.6250 | 134.3750 | -0.0000 | 0.0571 | lumpy | 62.9 |
| 06edb72f1e0c64b14c5b79353f7abea3 | sma | 112 | 0.5051 | 0.6250 | -0.1199 | 0.7178 | 1.0264 | 145.0549 | 179.4872 | -0.0000 | 0.2143 | intermittent | 75.0 |
| 8c591ab0ca519558779df02023177f44 | sma | 112 | 0.3546 | 0.5625 | -0.2079 | 0.5416 | 0.8504 | 165.4762 | 262.5000 | -0.0000 | 0.2232 | intermittent | 81.2 |
| 0a57f7d2c983bcf8188589a5fea4a8da | sma | 42 | 0.6531 | 0.8810 | -0.2279 | 1.1981 | 1.4392 | 161.3445 | 217.6471 | 0.0476 | 0.2619 | lumpy | 78.6 |
| 6cdd53843498f92890544667809f1595 | wma | 112 | 0.5603 | 0.8036 | -0.2433 | 0.7988 | 1.2392 | 153.0488 | 219.5122 | -0.0290 | 0.1964 | intermittent | 75.0 |
| 53b36df67ebb7c41585e8d54d6772e08 | wma | 91 | 1.6860 | 2.5165 | -0.8305 | 3.6437 | 5.4096 | 122.7429 | 183.2000 | 0.5165 | 1.7033 | lumpy | 70.3 |

### 5.2 Weekly per-product comparison (sorted worst to best ΔMAE)

| product_id | selected | n_obs | sel MAE | naive MAE | ΔMAE | sel RMSE | naive RMSE | sel WAPE | naive WAPE | sel bias | naive bias | pattern | test zero% |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 461f43be3bdf8844e65b62d9ac2c7a5a | sba | 12 | 3.1640 | 1.8333 | 1.3306 | 4.0091 | 2.8577 | 146.0292 | 84.6154 | 0.6361 | -0.1667 | erratic | 41.7 |
| 422879e10f46682990de24d770e7f83d | sba | 12 | 7.1166 | 5.8333 | 1.2833 | 8.5011 | 7.0593 | 115.4049 | 94.5946 | 2.7811 | 0.8333 | erratic | 16.7 |
| 54d9ac713e253fa1fae9c8003b011c2a | sba | 12 | 2.3578 | 1.4167 | 0.9411 | 2.3880 | 1.7559 | 404.1935 | 242.8571 | 1.9820 | 0.7500 | intermittent | 75.0 |
| 368c6c730842d78016ad823897a372db | sba | 16 | 3.7908 | 3.1250 | 0.6658 | 4.1528 | 4.4300 | 116.6411 | 96.1538 | 2.6993 | 0.7500 | erratic | 6.2 |
| 84f456958365164420cfc80fbe4c7fab | sba | 12 | 1.0727 | 0.5000 | 0.5727 | 1.2506 | 1.0000 | 37.8589 | 17.6471 | -0.5569 | 0.1667 | erratic | 8.3 |
| 389d119b48cf3043d311335e499d9c6b | sba | 12 | 3.8762 | 3.3333 | 0.5429 | 4.3516 | 4.2817 | 96.9046 | 83.3333 | 1.7859 | -2.0000 | erratic | 16.7 |
| 53759a2ecddad2bb87a079a1f1519f73 | sba | 16 | 3.3843 | 3.0000 | 0.3843 | 3.7828 | 3.7583 | 128.9259 | 114.2857 | 2.4511 | 0.8750 | erratic | 31.2 |
| 656e0eca68dcecf6a31b8ececfabe3e8 | ses | 12 | 0.8732 | 0.5000 | 0.3732 | 1.4067 | 1.2910 | 174.6338 | 100.0000 | -0.1206 | -0.5000 | intermittent | 83.3 |
| 2b4609f8948be18874494203496bc318 | sba | 16 | 2.0734 | 1.7500 | 0.3234 | 2.3497 | 2.3717 | 78.9855 | 66.6667 | 0.8372 | -0.1250 | smooth | 12.5 |
| 06edb72f1e0c64b14c5b79353f7abea3 | wma | 16 | 2.0848 | 2.0000 | 0.0848 | 2.6610 | 2.6458 | 83.3929 | 80.0000 | 0.1696 | -1.0000 | lumpy | 25.0 |
| 53b36df67ebb7c41585e8d54d6772e08 | naive | 12 | 9.7500 | 9.7500 | 0.0000 | 17.4475 | 17.4475 | 85.4015 | 85.4015 | 4.9167 | 4.9167 | lumpy | 33.3 |
| 7c1bd920dbdf22470b68bde975dd3ccf | naive | 16 | 1.7500 | 1.7500 | 0.0000 | 2.1794 | 2.1794 | 200.0000 | 200.0000 | 0.8750 | 0.8750 | smooth | 37.5 |
| 4c2394abfbac7ff59ec7a420918562fa | naive | 4 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | N/A | N/A | 0.0000 | 0.0000 | erratic | 100.0 |
| 6f3b5b605d91b7439c5e3f5a8dffeea7 | naive | 16 | 2.6875 | 2.6875 | 0.0000 | 3.9607 | 3.9607 | 78.1818 | 78.1818 | 1.0625 | 1.0625 | intermittent | 31.2 |
| 2028bf1b01cafb2d2b1901fca4083222 | naive | 12 | 0.3333 | 0.3333 | 0.0000 | 1.1547 | 1.1547 | 100.0000 | 100.0000 | -0.3333 | -0.3333 | erratic | 91.7 |
| 6cdd53843498f92890544667809f1595 | prophet | 16 | 1.5913 | 1.6875 | -0.0962 | 1.8303 | 2.0463 | 65.2846 | 69.2308 | 0.7120 | -0.1875 | intermittent | 18.8 |
| 595fac2a385ac33a80bd5114aec74eb8 | tsb | 16 | 1.7836 | 1.9375 | -0.1539 | 2.1727 | 2.4875 | 58.2392 | 63.2653 | -0.8666 | -0.5625 | intermittent | 6.2 |
| 0bcc3eeca39e1064258aa1e932269894 | sba | 16 | 0.9359 | 1.2500 | -0.3141 | 1.1210 | 1.8028 | 57.5959 | 76.9231 | -0.0622 | -0.1250 | lumpy | 12.5 |
| 0a57f7d2c983bcf8188589a5fea4a8da | ses | 4 | 3.1556 | 3.5000 | -0.3444 | 5.6703 | 6.0415 | 70.1235 | 77.7778 | -2.8111 | -3.5000 | lumpy | 0.0 |
| 35afc973633aaeb6b877ff57b2793310 | wma | 12 | 1.9345 | 2.3333 | -0.3988 | 2.3652 | 2.9155 | 105.5195 | 127.2727 | 0.2143 | 0.1667 | smooth | 33.3 |
| 154e7e31ebfa092203795c972e5804a6 | wma | 12 | 1.2440 | 1.6667 | -0.4226 | 1.7137 | 2.2730 | 124.4048 | 166.6667 | -0.0833 | 0.0000 | smooth | 50.0 |
| 52c80cedd4e90108bf4fa6a206ef6b03 | sma | 16 | 1.2857 | 1.7500 | -0.4643 | 1.5819 | 2.2638 | 73.4694 | 100.0000 | 0.1786 | -0.2500 | intermittent | 18.8 |
| 0aabfb375647d9738ad0f7b4ea3653b1 | wma | 8 | 0.7411 | 1.2500 | -0.5089 | 0.8508 | 1.6583 | 148.2143 | 250.0000 | 0.7321 | 1.0000 | smooth | 50.0 |
| 99a4788cb24856965c36a24e339b6058 | prophet | 16 | 2.7662 | 3.3750 | -0.6088 | 3.1774 | 4.0927 | 65.0866 | 79.4118 | -1.5797 | -0.7500 | smooth | 12.5 |
| 8c591ab0ca519558779df02023177f44 | arima | 16 | 1.3618 | 2.0000 | -0.6382 | 1.5922 | 2.3979 | 90.7852 | 133.3333 | 0.4779 | 1.2500 | lumpy | 31.2 |

## 6. Validation-to-Test Generalization Analysis

### 6.1 Pooled validation vs test (measured)

Validation metrics were recomputed from `validation_predictions.csv` and verified against the locked `validation_model_selection.csv` (max absolute difference ≤ `4.5e-16` for MAE/RMSE and ≤ `2.9e-14` for WAPE), because the post-audit `validation_model_metrics.csv` has an inconsistent concatenated layout (Section 12).

| Frequency | Split | Selected pooled MAE | Naive pooled MAE | ΔMAE sel−naive | Selected pooled WAPE | Naive pooled WAPE | Selected pooled bias | Naive pooled bias |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Daily | Validation (35 products, 3,871 obs) | 0.580764 | 0.691811 | −0.111047 (−16.05%) | 113.7722% | 135.5263% | −0.029578 | +0.057350 |
| Daily | Test (31 products, 2,856 obs) | 0.539635 | 0.567577 | −0.027942 (−4.92%) | 150.0679% | 157.8384% | +0.069414 | +0.115896 |
| Weekly | Validation (30 products, 468 obs) | 2.298864 | 2.848291 | −0.549426 (−19.29%) | 70.8274% | 87.7551% | +0.232108 | −0.032051 |
| Weekly | Test (25 products, 328 obs) | 2.460805 | 2.362805 | +0.097999 (+4.15% worse) | 92.6686% | 88.9782% | +0.733383 | +0.210366 |

### 6.2 Generalization diagnostics

- **Direction flips at product level:** Non-Naive selected products improved over Naive on validation by construction (daily 22/22; weekly 20/20), but only **11/22 daily** and **10/20 weekly** improved on test; the other 11/22 and 10/20 worsened. The mean non-Naive validation improvement is 18.07% daily / 20.82% weekly, while the mean test change versus Naive is **+8.07% daily / +10.75% weekly** (positive = worse relative error); median test change is −0.17% daily and −0.73% weekly, showing wide dispersion (`daily_full_analysis.csv`, `weekly_full_analysis.csv`). 8/22 daily and 9/20 weekly non-Naive selections worsen by more than 10% relative to Naive on test.
- **Rank generalization:** Spearman correlation of per-product validation ΔMAE vs test ΔMAE is **−0.151** daily (n=31, p≈0.417) and **−0.166** weekly (n=25, p≈0.427). Spearman correlation of validation MAE ratio (`selected/naive`) vs test ratio is **−0.183** daily and **+0.168** weekly. Validation ranking has essentially no positive predictive association with test ranking in these artifacts.
- **Validation bias already hinted at weekly overforecast:** Selected validation weekly bias `+0.232108` vs Naive `−0.032051`; by model, weekly SBA selected bias on validation was `+0.3149` (mean over 9 evaluated) while its MAE was lower than Naive (`val_delta_mae = −0.7522`). In test, SBA selected bias rose to `+1.3948` while `test_delta_mae = +0.6367`. This measured pattern supports bias-aware/scale-aware validation checks, though it does not prove bias would have predicted test failure.
- **Demand distribution shift:** Validation → test mean actual per observation drops daily `0.5105 → 0.3596` (zero fraction `68.54% → 77.73%`) and weekly `3.2457 → 2.6555` (zero fraction `20.09% → 30.79%`). Weekly product validation mean actual correlates with test normalized ΔMAE (`rho=0.621, p=0.001, n=24`) and selected test bias (`rho=0.615, p=0.001, n=25`), meaning products with higher validation demand had worse test relative performance/more positive test bias; this is a measured association consistent with mean reversion/regime change, not proof of a causal law.
- **Sample size and winner's curse:** Validation selection is made per product from 10–11 candidate models on at most 16 weekly validation observations per product (12 obs for 3 products), or 91–112 daily observations (mostly 112); test has only 4–16 weekly observations per product (1–4 folds) and 7–112 daily observations (median 105). Selecting the maximum among 10–11 noisy validation scores is expected to produce winner's curse; the observed shrink/reversal (daily advantage ×0.25, weekly sign reversal) is consistent with this hypothesis. Missing candidate test outcomes prevent quantifying how much is selection noise versus genuine model failure.
- **Missing counterfactual evidence:** The final test runner executes only the locked selected model and Naive (`run_phase36_test.py:302-321,386-404`); it does not run the other candidates on test, and the post-audit artifacts contain no full candidate test matrix. Therefore we cannot measure whether another validation-ranked model (e.g., WMA instead of SBA for specific weekly products) would have generalized better. Any such claim would be a hypothesis, not measured evidence.

## 7. Model Selection Frequency and Performance

### 7.1 Selection frequency in decision lock (measured)

| Frequency | Selected model counts in lock (35 daily / 30 weekly) | Never selected in lock |
|---|---|---|
| Daily | naive 11, sma 9, wma 7, sba 4, sarima_7 1, tsb 1, holt_winters_7 1, ses 1 | holt, croston, prophet |
| Weekly | sba 10, naive 7, wma 5, ses 2, arima 2, prophet 2, sma 1, tsb 1 | holt, croston |

These counts exactly match the historical Phase 36 validation-selected counts. Test drops 2 daily Naive selections and 1 each of weekly SBA/Naive/WMA/ARIMA selections because those products lack enough test observations (`test/daily/test_skipped_products.csv`, `test/weekly/test_skipped_products.csv`; lock and evaluation counts in the model tables below).

### 7.2 Daily selected-model test performance

| model | lock | evaluated | skipped | mean test MAE sel | mean test MAE naive | ΔMAE sel-naive | wins/losses/ties | sel bias | naive bias |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| naive | 11 | 9 | 2 | 0.4983 | 0.4983 | 0.0000 | 0/0/9 | 0.0636 | 0.0636 |
| sarima_7 | 1 | 1 | 0 | 0.3917 | 0.3571 | 0.0346 | 0/1/0 | -0.0051 | -0.0536 |
| sba | 4 | 4 | 0 | 0.6498 | 0.5449 | 0.1049 | 1/3/0 | 0.1597 | 0.0780 |
| ses | 1 | 1 | 0 | 0.0722 | 0.0571 | 0.0150 | 0/1/0 | 0.0184 | 0.0381 |
| sma | 9 | 9 | 0 | 0.4390 | 0.4962 | -0.0572 | 5/4/0 | -0.0070 | 0.0556 |
| tsb | 1 | 1 | 0 | 1.0342 | 0.8667 | 0.1675 | 0/1/0 | 0.2486 | 0.0857 |
| wma | 7 | 6 | 1 | 0.6154 | 0.7980 | -0.1826 | 5/1/0 | 0.0559 | 0.3397 |
| holt_winters_7 | 1 | 0 | 1 | N/A | N/A | N/A | 0/0/0 | N/A | N/A |

- **Measured:** WMA has the best evaluated daily record among non-Naive models (6 evaluated, 5/1 wins/losses, mean ΔMAE −0.1826, pooled WAPE 130.58% vs Naive 185.42%), followed by SMA (9 evaluated, 5/4, −0.0572). SBA (4 evaluated, 1/3, +0.1049), TSB (1/1, +0.1675), SES (1/1, +0.0150), and SARIMA_7 (1/1, +0.0346) all lose on mean MAE despite some RMSE improvements. `holt_winters_7` was locked once but skipped at test, so no test evidence exists for it. Sample sizes for several models are 1–4 products; model-level rankings are exploratory, not stable estimates.
- **Interpretation:** Daily's aggregate win is carried mainly by WMA/SMA and a handful of large-error products, not by broad superiority across all selected models.

### 7.3 Weekly selected-model test performance

| model | lock | evaluated | skipped | mean test MAE sel | mean test MAE naive | ΔMAE sel-naive | wins/losses/ties | sel bias | naive bias |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| arima | 2 | 1 | 1 | 1.3618 | 2.0000 | -0.6382 | 1/0/0 | 0.4779 | 1.2500 |
| naive | 7 | 5 | 2 | 2.9042 | 2.9042 | 0.0000 | 0/0/5 | 1.3042 | 1.3042 |
| prophet | 2 | 2 | 0 | 2.1787 | 2.5312 | -0.3525 | 2/0/0 | -0.4338 | -0.4688 |
| sba | 10 | 9 | 1 | 3.0857 | 2.4491 | 0.6367 | 1/8/0 | 1.3948 | 0.1065 |
| ses | 2 | 2 | 0 | 2.0144 | 2.0000 | 0.0144 | 1/1/0 | -1.4659 | -2.0000 |
| sma | 1 | 1 | 0 | 1.2857 | 1.7500 | -0.4643 | 1/0/0 | 0.1786 | -0.2500 |
| tsb | 1 | 1 | 0 | 1.7836 | 1.9375 | -0.1539 | 1/0/0 | -0.8666 | -0.5625 |
| wma | 5 | 4 | 1 | 1.5011 | 1.8125 | -0.3114 | 3/1/0 | 0.2582 | 0.0417 |

- **Measured:** SBA is the dominant failure: **9 evaluated products, 1 win / 8 losses, mean ΔMAE +0.6367, mean selected bias +1.3948 vs Naive +0.1065**, pooled selected WAPE 106.55% vs Naive 85.75%. Its validation apparent win (`mean ΔMAE −0.7522`, all 9 validation-selected improved) reversed on test. WMA is the strongest weekly non-Naive model with n≥4 (4 evaluated, 3/1, mean ΔMAE −0.3114); Prophet (2/2, −0.3525), ARIMA (1/1, −0.6382), SMA (1/1, −0.4643), and TSB (1/1, −0.1539) win on their small samples; SES is mixed (1/1, +0.0144). Prophet weekly has mean bias −0.4338 vs Naive −0.4688, so its win is not a positive-bias artifact.
- **Validation candidates context (measured from `validation_predictions.csv`; exploratory):** across all evaluated product-model pairs, weekly mean validation MAE was lowest for ARIMA (2.409), then SBA (2.533), TSB (2.569), Croston (2.605), WMA (2.670), SES (2.711), Naive (2.804), SMA (2.862), Holt (3.052), Prophet (3.491). ARIMA was selected only 2 times in the lock; SBA was selected 10 times despite ranking second in overall validation mean and having favorable per-product validation MAE. This supports selection instability/model-specific overfit rather than a simple “best average model” rule.

## 8. Intermittent Demand Analysis

### 8.1 Demand pattern performance (train-only diagnostics; measured)

Daily patterns table:

| pattern | n | models | mean ΔMAE sel-naive | wins/losses/ties | mean sel bias | mean naive bias | mean ADI | mean CV² | mean test zero% |
|---|---:|---|---:|---|---:|---:|---:|---:|---:|
| intermittent | 22 | sma:7, naive:7, wma:5, sba:2, ses:1 | 0.0007 | 7/8/7 | 0.0317 | 0.0544 | 12.80 | 0.21 | 76.1 |
| lumpy | 9 | sma:2, naive:2, sba:2, sarima_7:1, tsb:1, wma:1 | -0.1099 | 4/3/2 | 0.1164 | 0.2550 | 3.79 | 0.86 | 76.0 |

Weekly patterns table:

| pattern | n | models | mean ΔMAE sel-naive | wins/losses/ties | mean sel bias | mean naive bias | mean ADI | mean CV² | mean test zero% |
|---|---:|---|---:|---|---:|---:|---:|---:|---:|
| erratic | 8 | sba:6, naive:2 | 0.5974 | 0/6/2 | 1.1829 | 0.0156 | 1.17 | 1.10 | 39.1 |
| intermittent | 6 | sma:1, sba:1, tsb:1, ses:1, prophet:1, naive:1 | 0.1000 | 3/2/1 | 0.4913 | 0.0521 | 6.07 | 0.25 | 38.9 |
| lumpy | 5 | wma:1, ses:1, sba:1, naive:1, arima:1 | -0.2424 | 3/1/1 | 0.5382 | 0.3083 | 1.85 | 0.88 | 20.4 |
| smooth | 6 | wma:3, sba:1, naive:1, prophet:1 | -0.2693 | 4/1/1 | 0.1659 | 0.1944 | 1.11 | 0.36 | 32.6 |

- **Daily:** 22/31 evaluated products are `intermittent`, 9 `lumpy`. Intermittent products show essentially no selected gain over Naive (mean ΔMAE +0.0007; 7 wins / 8 losses / 7 ties; selected bias +0.0317 vs Naive +0.0544). Lumpy products favor selected slightly (mean ΔMAE −0.1099; 4/3/2), driven by WMA/SMA/SBA mix. Mean test zero fraction is similarly high (~76%) in both patterns.
- **Weekly — erratic pattern is the clearest loss:** 8 products are `erratic` (ADI<1.32, CV²≥0.49), of which **6 selected SBA and 2 selected Naive**. The 6 non-Naive SBA products lose every comparison (**0 wins / 6 losses**; 2 Naive ties), with mean ΔMAE **+0.5974** and mean selected bias `+1.1829` vs Naive `+0.0156`. Smooth products favor selected choices (mean ΔMAE −0.2693, 4/1/1), lumpy mildly favors (`−0.2424`, 3/1/1), intermittent slightly loses (`+0.1000`, 3/2/1). These are small subgroups (n=5–8 each) and pattern labels are based on train only; the erratic/SBA association is strong in this sample but its causal reason is a hypothesis.
- **Inter-arrival/series length:** Daily ADI is unrelated to test MAE ratio (`rho −0.097, p=0.608, n=30`) and normalized ΔMAE (`rho −0.111, p=0.558`); daily CV² has a nominal negative association with test MAE ratio (`rho −0.375, p=0.041, n=30`) and normalized ΔMAE (`−0.341, p=0.065`), i.e. higher CV² tends to correspond to a lower selected/naive ratio in this dataset, likely influenced by lumpy WMA wins; this is a weak/multiple-comparison result, not a robust law. Weekly ADI and CV² have weak, statistically inconclusive associations (`rho MAE ratio −0.069, p=0.749`; `0.134, p=0.533`).
- **History length:** Daily history size has weak association with MAE ratio (`rho −0.160, p=0.398, n=30`). Weekly first-fold history size (29–67 periods; median 49) has a moderate negative association with test MAE ratio (`rho −0.438, p=0.032, n=24`) and normalized ΔMAE (`rho −0.428, p=0.037, n=24`): longer weekly history is associated with relatively less-bad selected performance. Weekly history-size quartiles: shortest 29–42 (n=7) mean ΔMAE +0.217 (2 wins), longest 60–67 (n=5) mean ΔMAE −0.324 (4 wins). This is measured correlation with small n, not proof that history length alone causes performance.
- **Demand volume:** Daily raw total quantity has essentially no rank association with test MAE ratio (`rho −0.030, p=0.875`). Weekly raw total quantity correlates with **selected test bias** (`rho +0.516, p=0.008, n=25`) but not test MAE ratio (`0.115, p=0.592`); highest-volume weekly quartile (281–484 units, n=6) has mean selected bias `+2.176` vs Naive `+0.771`, mean ΔMAE `+0.378`, and only **1 win / 6** products. High-volume weekly products are disproportionately where SBA overforecasts; this is an association with high impact on pooled WAPE/RMSE because those products carry more actual demand/error.
- **Zero-sales periods:** Daily test zero fraction averages 77.7% (16/31 products >75% zero; one product has 100% zero daily observations and undefined WAPE). Daily zero-fraction bucket >75% (n=16) has mean ΔMAE −0.010 (6 wins / 6 losses / 4 ties), no clear advantage from selected models. Weekly test zero fraction averages 30.8%; products with ≤25% zeros (n=12) have mean ΔMAE +0.124 (6/6), those with 25–50% (n=9) −0.028 (4/2/3), 50–75% (n=1) +0.941 (0/1/0), and >75% (n=3) +0.124 (0/1/2). Weekly zero fraction rank correlation with MAE ratio is `0.012, p=0.954`, so zero frequency alone does not explain selected failure; the shift in zero frequency from validation to test is part of the broader distribution shift (Section 6).

## 9. Bias and Metric Aggregation Analysis

### 9.1 Metric definitions and aggregation identity

- Per-product metrics are computed by applying `evaluate_forecast` to that product's `(y_true, y_pred)` observations (`validation_selection.py:20-60`; `metrics.py:32-72`). For the reported overall numbers, `run_phase36_analisis_pooled.py:8-20,62-104` pairs selected and Naive rows on `(product_id, fold, ds)` and applies the metric to all paired observations concatenated. The supplied historical values match this pooled reconstruction exactly (e.g., daily selected MAE 0.539635, weekly selected MAE 2.460805, biases 0.069414 and 0.733383).
- For product-level values `m_i`, `n_i = evaluated_observations`, and demand `D_i = sum(actual_i)`:

  - **Pooled MAE** `= sum(n_i * MAE_i) / sum(n_i)` (observation-weighted, not demand-weighted).
  - **Pooled RMSE** `= sqrt(sum(n_i * MSE_i) / sum(n_i))`; it is not the arithmetic mean of product RMSEs.
  - **Pooled WAPE** `= sum(absolute_error_i) / sum(D_i) * 100 = sum(D_i * WAPE_i) / sum(D_i)` (demand-weighted).
  - **Pooled bias** `= sum(n_i * bias_i) / sum(n_i)`.
  - **Unweighted per-product mean** treats each product equally and can be dominated by low-demand products with WAPE >>100% or by small-sample products; median gives another robust view.

### 9.2 Aggregation comparison table (measured)

| Frequency | Metric | Pooled Selected | Pooled Naive | Mean product Selected | Mean product Naive | Median product Selected | Median product Naive |
|---|---|---:|---:|---:|---:|---:|---:|
| Daily | MAE | 0.539635 | 0.567577 | 0.523418 | 0.554819 | 0.544643 | 0.591837 |
| Daily | RMSE | 1.066577 | 1.351548 | 0.851735 | 1.009147 | 0.798845 | 0.881354 |
| Daily | WAPE (%) | 150.0679 | 157.8384 | 163.7169 | 163.3670 | 154.3735 | 149.0741 |
| Daily | Bias | +0.069414 | +0.115896 | +0.056283 | +0.112672 | +0.017857 | +0.057143 |
| Weekly | MAE | 2.460805 | 2.362805 | 2.444571 | 2.342500 | 1.934524 | 1.833333 |
| Weekly | RMSE | 4.529357 | 4.524661 | 3.266859 | 3.366931 | 2.349705 | 2.397916 |
| Weekly | WAPE (%) | 92.6686 | 88.9782 | 112.7199 | 107.8174 | 93.8449 | 89.9980 |
| Weekly | Bias | +0.733383 | +0.210366 | +0.643902 | +0.125833 | +0.477904 | 0.000000 |

### 9.3 Why pooled and product averages differ (measured + interpretation)

- **Observation weighting:** Daily observation-weighted product MAE reproduces pooled MAE exactly (`0.539635`), while unweighted product mean is `0.523418`. Products have unequal evaluated observation counts (daily 7–112, median 105), so pooling gives more weight to products with long complete windows.
- **Demand weighting:** Actual-demand-weighted product WAPE agrees with pooled WAPE (150.0679% daily; 92.6686% weekly), while the unweighted mean is 163.7169% daily / 112.7199% weekly. Low-demand products with very high percentage errors pull the unweighted average upward; daily selected actually improves the demand-weighted WAPE but slightly worsens the equal-weight product WAPE.
- **Squared error dominance:** Pooled RMSE is increased heavily by a few high-error products: top 3 products account for 49.7% daily and 71.3% weekly of selected squared error. Weekly SBA contributes +340.86 squared-error difference vs Naive, making pooled RMSE slightly worse even though unweighted mean product RMSE favors selected models (`3.2669` vs `3.3669`). This is a concrete reason the same experiment can be summarized as “selected wins RMSE” or “selected loses RMSE” depending on aggregation.
- **Bias sign and weighting:** Pooled bias is observation-weighted mean product bias; unweighted bias can look smaller (weekly selected mean product bias 0.6439 vs pooled 0.7334; daily 0.0563 vs 0.0694). Bias sign is positive (`predicted − actual`), so positive pooled weekly selected bias 0.7334 means selected forecasts are 0.7334 units above actual per observation on average; with mean actual 2.6555, that is a material 27.6% level overforecast.
- **Undefined WAPE:** One daily and one weekly evaluated product (`4c2394ab...`) has zero actual demand in all evaluated observations; selected and Naive both predict zero (MAE 0), and WAPE is `N/A` (`metrics.py:46-63`). Such products are valid for MAE/RMSE/bias but must be explicitly excluded from WAPE averages; ignoring this changes denominators/sample sizes in any product-average WAPE comparison.
- **Ties and selection semantics:** 9/31 daily and 5/25 weekly evaluated products use Naive as the selected model, producing exact metric ties. Reporting win/loss counts including ties understates the non-Naive decision risk; reporting only non-Naive choices gives 11/22 daily and 10/20 weekly wins, both consistent with chance-level sign tests.

## 10. Root Causes Ranked by Evidence Strength and Impact

The ranking separates **measured facts** (numbers from artifacts) from **hypotheses** (explanations not directly isolated by the experiment). Impact is judged by direction/magnitude on pooled and product-level errors and on the weekly failure.

1. **Weekly SBA selection/overforecast — STRONG evidence, HIGH impact.** Measured: SBA selected for 10/30 locked weekly products (9 evaluated), loses Naive on 8/9, mean ΔMAE +0.6367, mean bias +1.3948, contributes 72.5% of positive bias units and +340.86 of net squared-error difference; erratic pattern has 6 SBA products with 0 wins / 6 losses. Hypothesis: SBA's fixed `alpha=0.1`/constant-level forecast over-persists validation-period demand when test demand falls and becomes more zero-heavy; validation MAE favored it despite positive validation bias. Highest-priority model-specific cause.
2. **Validation-to-test distribution shift and selection overfitting/winner's curse — STRONG evidence (association), HIGH impact.** Measured: weekly pooled MAE advantage reverses from −19.29% (validation) to +4.15% (test, selected worse); daily advantage shrinks from −16.05% to −4.92%; only 11/22 daily and 10/20 weekly non-Naive validation winners beat Naive on test; validation/test rank correlations −0.151/−0.166; test demand mean and zero fraction shift materially. Hypothesis: short validation windows and max-selection over 10–11 candidates produce noisy apparent winners; this is not separable from true regime change without full candidate test evidence.
3. **Weekly flat-horizon forecasts vs declining demand at longer lead times — MODERATE-STRONG measured pattern, HIGH impact on bias.** Measured: selected weekly mean prediction ~3.39 at steps 1–4 while actual mean falls 3.13→1.95; selected bias rises +0.26→+1.43; Naive bias also rises at later steps; SBA/Naive/SMA/WMA/TSB formulas are constant over horizon and Prophet weekly disables yearly seasonality. Hypothesis: absence of adaptive trend/seasonality or persistence damping causes systematic late-horizon overforecast during the changing test period.
4. **Small per-product and short-horizon sample sizes / noisy model selection — MODERATE evidence, HIGH uncertainty impact.** Measured: weekly validation selection has 12–16 observations per product (3–4 folds), test median 12 (1–4 folds), 25 products; daily has 31 products but many sparse/low-demand series. Validation candidate MAEs are close (weekly mean validation MAE: ARIMA 2.409, SBA 2.533, Naive 2.804; wide product variance), so small score differences choose different models. Hypothesis: model ranking is unstable and likely overfits validation noise; recommend pre-registered larger rolling/blocked validation and stability/uncertainty checks in MF-04.4, not test tuning.
5. **Model-specific reliability mismatch — MODERATE evidence, MEDIUM-HIGH impact.** Measured: daily WMA/SMA are the consistent contributors (WMA 5/1 wins, ΔMAE −0.1826; SMA 5/4, −0.0572), while SBA/TSB/SES/SARIMA lose on mean MAE; weekly SBA repeated loss vs WMA 3/1 and Prophet 2/2, but non-SBA counts are 1–4 products. Hypothesis: selection frequency is not aligned with expected reliability across model families/patterns; small-sample model comparisons need guardrails (e.g., pattern/eligibility/validation bias checks) before operational selection.
6. **Intermittent/erratic/sparse demand and demand volume — MODERATE but mixed/associational evidence, MEDIUM impact.** Measured: weekly erratic group is 0 wins/6 losses for SBA with +0.597 mean ΔMAE; daily intermittent (22/31) shows no selected advantage (+0.0007); daily CV² has nominal negative association with MAE ratio (rho −0.375 p=.041); weekly history length correlates negatively with MAE ratio (rho −0.438 p=.032); weekly high-volume quartile has selected bias +2.176 vs Naive +0.771 and only 1 win/6. Hypothesis: intermittent models and high-volume erratic products are harder to forecast with fixed smoothing; low-history products have less stable selection. ADI/zero-fraction correlations are weak/inconsistent; do not overclaim.
7. **Aggregation/reporting ambiguity — STRONG measured reporting factor, MEDIUM interpretation impact (not a root cause of forecast error).** Measured: daily WAPE flips sign between pooled and product-average means; weekly RMSE flips sign; ties are Naive-selected products; 72% of weekly bias units come from SBA while pooled averages hide it. Recommendation: report pooled and product-level metrics, bias, sample sizes, and per-model breakdown together; treat both formulations as required decision evidence, not interchangeable summaries.

## 11. Recommendations for MF-04.4

These are recommendations only; no change was implemented in MF-04.3. The test set must remain final and untouched for model selection/tuning.

1. **Do not tune on this test set.** Freeze the post-audit results as the independent final evaluation. Any model/feature/hyperparameter changes for MF-04.4 must be designed and selected using training/validation periods only (e.g., pre-registered rolling-origin folds inside train+validation or an earlier expanding-origin scheme), then evaluated on a new untouched temporal window if available.
2. **Make weekly selection robust to tiny validation samples and selection noise.** Prefer multi-fold rolling-origin validation with a minimum number of folds/observations per product; add stability checks across folds (e.g., model rank/fold win consistency, median fold error, worst-fold error) and uncertainty-aware selection rather than single pooled validation MAE on 12–16 weekly points. Preserve Naive as the safer fallback when improvement is small or unstable, especially for erratic/sparse series.
3. **Add bias/level-shift diagnostics to validation gates (not as test tuning).** Validation already showed positive SBA bias and positive weekly selected bias. MF-04.4 should evaluate validation bias, scale/mean actual drift, and zero-demand behavior jointly with MAE/WAPE; require a candidate to show stable improvement across both error and bias before selecting over Naive.
4. **Investigate weekly overforecast structurally on validation only.** Test whether horizon-aware trend/damping, level calibration, or seasonal terms improve validation folds without hurting bias or sparse-series behavior; specifically compare flat-horizon intermittent models (SBA/Croston/TSB) against simple baselines on erratic/lumpy series. Do not modify formulas/thresholds until a separate approved implementation phase.
5. **Align offline evaluation with the production selector or explicitly separate them.** The Phase 36 selector (MAE-first full validation, full candidate list) differs from the current operational adaptive selector (2 folds, WAPE-first when defined, different candidate list, 21/8 minimum history). MF-04.4 should either evaluate the production selector in the offline backtesting harness under the same chronological protocol or document the contract difference and validate production behavior independently; do not assume Phase 36 metrics equal online selector performance.
6. **Report both pooled and per-product metrics with uncertainty.** Standard output should include pooled and product mean/median MAE/RMSE/WAPE/bias, win/tie/loss counts (separating Naive-selected ties), sample sizes, undefined-WAPE product count, error concentration/top contributors, and per-model breakdown. Use product-level paired comparisons or bootstrap/sign tests on validation (not test for tuning) to distinguish signal from noise.
7. **Preserve data/coverage integrity and provenance.** Keep using the corrected ISO-week partial-week rule; do not compare pre/post-correction weekly windows directly. In future evaluation runs, record code commit SHA, random seeds/environment, exact input dataset hash, and candidate-level outputs; if MF-04.1/MF-04.2 coverage watermarks are extended to backtesting, wire them explicitly through the preprocessing parameter (currently optional in `backtesting/preprocessing.py`) without altering historical Phase 36 artifacts.
8. **Do not rely on SBA/TSB frequency as evidence of quality.** If MF-04.4 retains intermittent models, add pattern-aware eligibility/validation diagnostics and compare against Naive and WMA/Prophet/ARIMA with adequate per-product sample sizes. Treat singleton-model test wins (ARIMA/Prophet/SMA/TSB/SES) as hypotheses needing more validation support.

## 12. Limitations and Missing Evidence

### 12.1 Artifact status and missing evidence

- **Found (primary):** Post-correction Phase 36 copy at `C:\Users\user\AppData\Local\Temp\opencode\mf04_phase36_post_audit_20261219\backtesting_results\phase36`: `validation_split_metadata.json`, per-frequency `validation_model_selection.csv`, `validation_diagnostics.csv`, `validation_predictions.csv`, `validation_fold_metrics.csv`, `validation_skipped_products.csv`, `decision_lock/{daily,weekly}/validation_model_selection.csv` and `validation_model_metrics.csv`, `test/test_metadata_all.json`, `test/{daily,weekly}/test_model_comparison.csv`, `test_model_metrics.csv`, `test_predictions.csv`, `test_fold_metrics.csv`, `test_metadata.json`, and `test_skipped_products.csv`. These match the supplied historical Phase 36 pooled numbers exactly and were used for all primary analysis.
- **Found (secondary, pre-correction):** Tracked `ai-service/backtesting_results/phase36` (40 files, last commit `f9d63e77`) includes older weekly split total 85, test start 2018-05-07, different weekly selections/metrics, plus older derived `daily_paired_predictions.csv`, `weekly_paired_predictions.csv`, product win-rate and pooled-audit CSVs. It is not overwritten and not used for primary conclusions because it does not match the supplied post-correction weekly evidence and pre-dates the partial-week/test-window correction noted in the prompt.
- **Found (raw):** `ai-service/data/olist_dataset_final.csv` (7,221 rows, 4,394 valid Sales rows, 40 products, quantity 7,455, 2017-01-15 to 2018-08-27) and current source code/tests listed below.
- **Missing/incomplete evidence:**
  - No code commit SHA, environment/package versions, random seed logs, command logs/stderr, or artifact provenance manifest inside the post-audit copy; it cannot be cryptographically tied to current `main` commit `36cd655c`, although timestamps and metric reproduction are consistent with current corrected preprocessing/selection code.
  - No `decision_lock_metadata.json` in the post-audit copy (lock CSVs are present and identical to validation selection CSVs); the tracked old copy has one, but it belongs to the older artifact set.
  - Post-audit `validation_model_metrics.csv` is structurally inconsistent: daily has 768 rows (385 coverage rows with blank metric fields + 383 metric rows with blank coverage fields; weekly 599 rows similarly); duplicate `(product_id, model)` keys remain with split schemas. This analysis recomputed validation metrics from `validation_predictions.csv` and verified exact agreement with locked `validation_model_selection.csv` metrics, but the original clean per-model validation artifact is missing.
  - Final test runs only selected model + Naive, not all candidate models; no full candidate-vs-Naive test matrix, no counterfactual “what if WMA/Prophet were selected” outcomes. Therefore selection-policy versus model-family attribution is not fully identifiable.
  - No online production forecast monitoring, real-time accuracy logs, drift measurements, or user-facing outcomes are available; this is offline historical backtesting on one Olist-derived dataset/window.
  - No uncertainty intervals/bootstrap/significance evidence was persisted in the historical artifacts; this report computed descriptive ranges/sign tests where stated, but did not rerun the backtest.
  - No readable product names/categories in Phase 36 artifacts (only hashed product IDs); product characteristics are limited to sales, diagnostics, volume, timing, zero fractions.
  - Phase 36 artifacts contain no `dataThroughDate` coverage watermark; all are treated as legacy fallback datasets per MF-04.2. Effect of MF-04.2 coverage watermark on model performance is not evaluated by these artifacts.
  - Current production adaptive selector differs from the Phase 36 offline selector as described in Section 2; no direct production-selector benchmark artifact was provided.

### 12.2 Methodological limitations

- Final test period is a single chronological window (daily 2018-05-02 → 2018-08-27; weekly post-correction 2018-04-30 → 2018-08-20); temporal nonstationarity/seasonality can dominate model differences.
- Trailing observations that do not fill a full horizon are ignored (daily 100 observations; weekly 31), so evaluated test observations are a subset of the test split; per-product `n_obs` varies (daily 7–112; weekly 4–16).
- All metrics are point forecasts; no prediction intervals/uncertainty are evaluated. Prophet uncertainty samples are disabled (`uncertainty_samples=0`) and other models are deterministic. No model hyperparameter search logs were available beyond fixed model configuration.
- Multiple correlations in Section 8 were examined without multiplicity correction on small n (24–30); treat nominal p-values as exploratory and prefer effect patterns that are large and consistent with per-product/pattern evidence.
- No historical artifact was regenerated or overwritten, and no application tests were altered; analysis scripts were isolated in `C:\Users\user\AppData\Local\Temp\opencode\mf04_3_analysis\`. The only repository addition in this phase is this documentation file.

### 12.3 Files inspected

- Phase 36 scripts: `ai-service/scripts/run_phase36_validation.py`, `run_phase36_test.py`, `run_phase36_analisis_pooled.py`, `run_per_product_winrate.py`.
- Backtesting implementation: `ai-service/app/services/backtesting/validation_selection.py`, `holdout_backtest_engine.py`, `temporal_split.py`, `preprocessing.py`, `data_loader.py`, `evaluation/metrics.py`, `evaluation/intermittency.py`, `models/baseline.py`, `models/exponential_smoothing.py`, `models/intermittent.py`, `models/statistical.py`.
- Current Forecasting V2/adaptive selection context: `ai-service/app/services/forecasting_v2/adaptive_selection/validation.py`, `evaluator.py`, `selection_service.py`, `forecast_engine.py`, `model_runner.py`, `policy.py`, `selection_policy.py`.
- Relevant tests: `ai-service/tests/backtesting/test_validation_selection.py`, `test_holdout_backtest_engine.py`, `test_backtest_engine.py`, `test_metrics_regression.py`, `test_model_formula_regression.py`; `ai-service/tests/forecasting_v2/test_model_runner.py`, `app/tests/test_forecasting_robustness.py`, `app/tests/test_data_coverage_watermark.py`, `app/tests/test_saved_forecast_context.py`, `app/tests/test_weekly_periods.py`.
- Raw data and artifacts: `ai-service/data/olist_dataset_final.csv`; primary post-audit temp artifact root listed above; old tracked `ai-service/backtesting_results/phase36` metadata/selection/comparison for discrepancy check.
