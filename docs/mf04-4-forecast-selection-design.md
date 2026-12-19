# MF-04.4 — Forecasting Model Selection Robustness and Weekly Reliability Design

**Status:** APPROVED DESIGN BASIS / DESIGN AND AUDIT ONLY
**Scope:** MF-04.4 design documentation; no application implementation is authorized by this document.
**Reference inputs:** `docs/mf04-3-forecast-performance-analysis.md`, `docs/mf04-2-data-coverage-watermark.md`, Phase 36 post-audit artifacts, and current `main` source at commit `36cd655c`.

> **Non-negotiable constraint:** The final Phase 36 test set is a frozen independent evaluation set. It must not be used to tune model formulas, parameters, eligibility thresholds, fallback margins, complexity preferences, or selection policies. Any future policy must be selected and calibrated using training/validation data only, then evaluated on the final test set once after approval.

---

## 1. Executive Summary

MF-04.3 established that the Phase 36 selected policies are not consistently better than Naive per product and are worse than Naive in weekly final-test evaluation. The evidence separates into two problems that require different design responses:

1. **Selection robustness and evaluation consistency are weak.** Daily selected-vs-Naive pooled MAE advantage falls from 16.05% on validation (`0.580764` vs `0.691811`) to 4.92% on test (`0.539635` vs `0.567577`); weekly reverses from 19.29% better than Naive on validation (`2.298864` vs `2.848291`) to 4.15% worse on test (`2.460805` vs `2.362805`). Product-level validation-vs-test ΔMAE rank correlations are negative (daily −0.151, weekly −0.166). Non-Naive chosen models beat Naive on test in only 11/22 daily products and 10/20 weekly products.
2. **Weekly SBA overforecasting is a specific, high-impact measured failure.** SBA was selected for 10/30 locked weekly products, evaluated on 9, and lost Naive on 8 of 9 (`1 win / 8 losses`; mean ΔMAE `+0.6367`; mean selected bias `+1.3948`). SBA accounted for 72.5% of positive selected bias units and `+340.86` of the net `+13.95` squared-error difference versus Naive. Weekly selected bias grows across horizon steps from `+0.26` to `+1.43` while selected predictions remain flat around `3.39` and mean actual demand falls from `3.13` to `1.95`.
3. **Metric aggregation can change the headline conclusion.** Daily pooled WAPE favors selected models (`150.07%` vs Naive `157.84%`) while unweighted mean product WAPE slightly favors Naive (`163.37%` vs selected `163.72%`). Weekly pooled RMSE slightly favors Naive (`4.5247` vs `4.5294`) while unweighted mean product RMSE favors selected (`3.3669` vs `3.2669`). Historical Phase 36 figures are pooled paired metrics, not product averages.

### Proposed design position

- Build one **canonical pure selector** used by offline backtesting and production adapters, with explicit versioned policy modes.
- Preserve the Phase 36 protocol as **`legacy_phase36`** compatibility mode so historical selections and artifact reproduction remain possible without modifying historical artifacts.
- Preserve current production behavior identically as **`legacy_production`**. Production MUST remain on `legacy_production` during the transition; `legacy_phase36` is an offline Phase 36 reproduction mode, not a production default or production mode.
- Introduce **`robust_v2`** as an opt-in/new-policy mode using multi-fold rolling-origin validation, robust fold aggregation, stability checks, validation bias/scale diagnostics, explicit Naive fallback, and complexity-aware deterministic tie-breaking.
- Keep SBA supported, but add **frequency- and pattern-aware validation/eligibility safeguards** for `robust_v2`; do not globally exclude SBA solely from Phase 36 test results.
- Do not apply a global bias correction or change forecasting formulas in the initial MF-04.4 implementation.
- Define exact thresholds (if any) only after validation-only experiments; none are fixed in this design.

### Measured facts vs hypotheses vs proposals in this document

- **Measured facts** are numbers or code behavior verified in the Phase 36 post-audit artifacts and current source. Source files and metrics are cited throughout.
- **Hypotheses** are causal explanations consistent with the measurements but not isolated by the experiment (e.g., winner's curse, demand-level regime shift, flat-horizon model inadequacy).
- **Proposed design** items are architecture/policy recommendations for approval and later implementation; they are not implemented here and are not claims of measured behavior.

---

## 2. Current Architecture and Selection Flow

### 2.1 Offline Phase 36 path (current behavior)

- Data loading: `ai-service/app/services/backtesting/data_loader.py` reads `data/olist_dataset_final.csv` and keeps non-null Sales rows (40 products, 4,394 valid Sales rows, total quantity 7,455; raw inspection reproduced in MF-04.3).
- Preprocessing: `ai-service/app/services/backtesting/preprocessing.py` delegates to `prepare_daily_history` and `aggregate_weekly_history` from `forecasting_v2/prediction_repository.py`; weekly uses ISO Monday–Sunday aggregation and drops partial edge weeks by default (`include_partial_weeks=False`).
- Chronological split: `ai-service/app/services/backtesting/temporal_split.py:73-121` splits on shared unique dates. Post-audit metadata: daily 590 total dates (354 train / 118 validation / 118 test), weekly 84 total dates (50 / 17 / 17). Final test: daily 118 dates, weekly 17 dates (daily 2018-05-02 → 2018-08-27; weekly post-correction 2018-04-30 → 2018-08-20).
- Validation evaluation: `ai-service/scripts/run_phase36_validation.py:48-139,150-450` builds `daily` (11 candidates) and `weekly` (10 candidates) configurations. `run_holdout_rolling_origin_backtest` (`app/services/backtesting/holdout_backtest_engine.py:154-250`) expands history after each fold using observations strictly before the next origin. A model is eligible for selection only when all expected folds and observations are covered (`run_phase36_validation.py:282-309`). Selection is computed by `select_validation_models` (`app/services/backtesting/validation_selection.py:20-60,68-76,158-195`): per-product metrics, sort by **MAE → RMSE → WAPE → model name**, fallback to Naive when the best non-Naive MAE is `>=` Naive MAE.
- Decision lock and test: `run_phase36_test.py:135-149,195-321` loads the frozen validation selection CSV, runs only each product's selected model plus Naive (`model_names = selected_model, naive`), and records `selection_changed_using_test: false` (`test_metadata_all.json`; `run_phase36_test.py:510,583`). Test outputs were generated by `run_phase36_test.py` and summarized by `run_phase36_analisis_pooled.py:8-20,62-104`.
- Phase 36 metrics definitions: MAE/RMSE are means, WAPE is `sum(|actual−prediction|) / sum(|actual|) * 100` (undefined if total actual = 0), and bias is `mean(prediction − actual)` so positive means overforecast (`app/services/backtesting/evaluation/metrics.py:32-72`). Selection does not include bias as a gate or metric.
- Post-audit artifact location used by MF-04.3: `C:\Users\user\AppData\Local\Temp\opencode\mf04_phase36_post_audit_20261219\backtesting_results\phase36`. The older tracked `ai-service/backtesting_results/phase36` is pre-correction (e.g., weekly 85 dates/test start 2018-05-07 vs post-audit 84 dates/test start 2018-04-30) and is not used for primary conclusions or overwritten.

### 2.2 Production Forecasting V2 path (current behavior)

- `forecast_service.py:33-70` retrieves product Dataset `dataThroughDate`, builds daily history via `get_daily_sales_history`, builds weekly history via `aggregate_weekly_history` (same ISO partial-week default), calls `resolve_selection`, generates a forecast, and saves predictions.
- `adaptive_selection/validation.py:12-13,41-74,107-133`:
  - `MIN_TRAIN_POINTS = {"D": 21, "W": 8}` and `MIN_VALIDATION_FOLDS = 2`.
  - Base candidates: `naive, sma, wma, ses, holt, croston, sba, tsb`; daily adds `holt_winters_7`, `sarima_7` only when `n_points >= 35`; any frequency adds `arima` when `n_points >= 50`; **Prophet is never in the production adaptive candidate list**.
  - Validation evaluates only the **last two complete horizons** of the available history (`first_validation_start = len(values) - folds * horizon`), requiring the history length to cover `MIN_TRAIN_POINTS + 2 * horizon`.
  - Sort order is **WAPE (if defined) → MAE → RMSE → model name**.
- `adaptive_selection/evaluator.py` creates `AdaptiveSelectionResult`; insufficient history or all-candidate failure returns selected model `naive` with explicit status (`insufficient_data`/`failed`). Runtime forecast failure falls back to Naive (`forecast_engine.py`).
- `adaptive_selection/selection_service.py`:
  - Daily static registry (`model_selection/daily_validation_selection.csv` via `model_registry.py`) is used as source of truth when a product exists; static decisions are persisted with `strategy="static_registry"`, `evaluationVersion="static-registry-v1"`. The current daily CSV contains 35 product rows with counts `naive 11, sma 9, wma 7, sba 4, sarima_7 1, tsb 1, holt_winters_7 1, ses 1` (same daily lock counts as post-audit Phase 36, but the CSV itself has no provenance/version metadata).
  - Weekly static registry is disabled by `WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE = False` in `model_registry.py`; weekly uses adaptive selection.
  - Existing `ForecastModelSelection` decisions are reused unless strategy/version mismatch, data fingerprint change, data growth threshold, or age expiration triggers reevaluation (`selection_service.py`; `selection_policy.py`).
- `model_runner.py:22-86` delegates all model functions to `app/services/backtesting/models/` with fixed defaults: SMA/WMA window 7; SES/Holt optimized; Holt damped trend; Holt-Winters additive damped with `seasonal_periods=7`; SARIMA/ARIMA candidate orders; Prophet weekly seasonality only for daily and `yearly_seasonality=False`; Croston/SBA `alpha=0.1`; TSB `alpha=0.1, beta=0.1`.
- `forecasting_v2/config.py`: `STATIC_REGISTRY_EVALUATION_VERSION = "static-registry-v1"`, `ADAPTIVE_EVALUATION_VERSION = "adaptive-iso-week-v2"`.

---

## 3. Validation Selection Weaknesses

### 3.1 Measured weaknesses

| Finding | Measurement | Evidence |
|---|---|---|
| Validation advantage does not transfer | Daily selected MAE edge shrinks 16.05% → 4.92%; weekly reverses 19.29% better → 4.15% worse | `validation_predictions.csv`, `test/*/test_model_comparison.csv`; MF-04.3 `analysis_results.json` |
| Product-level ranking does not transfer | Spearman validation ΔMAE vs test ΔMAE: daily −0.151 (n=31), weekly −0.166 (n=25) | MF-04.3 recomputation from validation/test predictions |
| Validation winners often lose on test | Only 11/22 daily and 10/20 weekly non-Naive validation winners beat Naive on test | `daily_full_analysis.csv`, `weekly_full_analysis.csv` |
| Validation samples are short, especially weekly | Weekly selected validation n=12–16 predictions per product (3–4 folds); daily mostly 112 (16 folds) | `validation_model_selection.csv` `n_predictions`; `validation_predictions.csv` |
| Test samples are very short weekly | Weekly test n=4–16 observations per product (median 12; 1–4 folds); daily n=7–112 (median 105) | `test_model_comparison.csv` |
| Apparent top candidates are close | Weekly mean validation MAE across candidates: ARIMA 2.409, SBA 2.533, TSB 2.569, Croston 2.605, WMA 2.670, SES 2.711, Naive 2.804, SMA 2.862, Holt 3.052, Prophet 3.491 | Recomputed from post-audit `validation_predictions.csv`; MF-04.3 |
| Bias risk is not a selection gate | Validation weekly selected bias is already positive `+0.232108` vs Naive `−0.032051`; SBA validation bias `+0.3149` mean despite validation MAE improvement | `validation_predictions.csv`; MF-04.3 Section 6–7 |
| Selection is MAE-primary only offline | Offline ranks MAE → RMSE → WAPE → model name; production ranks WAPE → MAE → RMSE → model name; neither includes bias or stability | `validation_selection.py:68-76,158-195`; `adaptive_selection/validation.py:125-133` |
| No explicit minimum improvement margin | Offline Naive fallback only triggers when non-Naive MAE `>=` Naive; production has no explicit margin over Naive | `validation_selection.py:186-195`; `adaptive_selection/validation.py:99-137` |
| No stability gate | Selection uses pooled validation metrics; no fold-win-rate/median/worst-fold guard | `validation_selection.py:20-60,158-195`; `adaptive_selection/validation.py:52-96` |
| Candidate eligibility differs | Offline daily 11 / weekly 10 includes Prophet; production adaptive omits Prophet and only adds ARIMA/Holt-Winters/SARIMA conditionally | `run_phase36_validation.py:48-139`; `adaptive_selection/validation.py:41-48` |

### 3.2 Hypotheses for why the validation procedure is fragile

- **Winner's curse / selection noise (hypothesis):** Choosing the minimum observed validation error among 10–11 candidates per product on 12–16 weekly observations is expected to select apparent winners whose true advantage is smaller or zero. The observed validation-to-test shrink/reversal and negative rank correlation are consistent with this, but the absence of a full candidate-model test matrix prevents separating selection noise from actual model failure.
- **Single-window/too-few-fold sensitivity (hypothesis):** Offline validation has a dedicated period with multiple rolling folds, but weekly only has 4 folds / 16 points per full product. Production uses only the latest two complete horizons, which is even more sensitive to recent regime noise.
- **Metric-choice sensitivity (hypothesis):** MAE-first selection and WAPE-first selection can rank sparse/erratic models differently because WAPE emphasizes demand-weighted errors and undefined-WAPE cases; no paired experiment against the production selector has been run.
- **Missing bias/scale guardrail (hypothesis):** A model with positive validation bias can still have lower MAE when Naive underpredicts more. Weekly SBA validation had positive bias but lower validation MAE than Naive, then much worse test bias/MAE; this suggests validation should expose and consider bias/scale diagnostics, but does not prove a specific gate would have prevented the test loss.

### 3.3 Conceptual approaches to evaluate (no thresholds chosen)

- Multiple rolling-origin validation windows across the product history, with shared fold boundaries and complete coverage requirements.
- Robust aggregation across folds: median fold error, trimmed/worst-fold guard, fold-win rate, fraction of folds where candidate beats Naive, and dispersion across folds.
- Minimum performance improvement over Naive before selecting a complex model; the margin must be calibrated from validation-only experiments, not from the final test set.
- Stability-aware selection: candidates must show consistent relative performance across folds/refit origins; require sufficient positive-demand observations and fold count per frequency.
- Complexity-aware deterministic tie-breaking: Naive first, then simpler baseline/parametric candidates, then intermittent/seasonal/statistical models when validation evidence is effectively tied. Exact tie tolerance/complexity order is a policy design decision to be approved after validation-only testing.
- Compare policies using validation-only backtests, pre-register the chosen policy, then run one final test evaluation after freeze.

### 3.4 Scope of change

These proposals change **validation aggregation, eligibility, fallback, and selection policy** in `robust_v2`. `legacy_phase36` and `legacy_production` remain frozen compatibility modes so historical reproduction and current production behavior are separately testable. They do not change forecasting formulas in the initial phase.

---

## 4. SBA Eligibility and Reliability Analysis

### 4.1 Measured SBA behavior

| Evidence | Value | Source |
|---|---:|---|
| Weekly SBA locked products / evaluated | 10 / 9 (1 skipped) | post-audit `weekly/validation_model_selection.csv`, `test/weekly/test_model_comparison.csv` |
| Weekly SBA test wins/losses vs Naive | 1 win / 8 losses | same |
| Weekly SBA mean test MAE selected / Naive / Δ | 3.085744 / 2.449074 / +0.636670 | MF-04.3 `weekly_full_analysis.csv`; `weekly_model_performance` |
| Weekly SBA mean selected bias / Naive bias | +1.394830 / +0.106481 | same |
| Weekly SBA pooled selected bias / Naive bias | +1.405991 / +0.137097 (124 obs) | same |
| Weekly SBA positive bias contribution | 174.34 / 240.55 total bias units = 72.5% | same |
| Weekly SBA squared-error delta vs Naive | +340.86 (net all-model delta +13.95) | same |
| Weekly erratic pattern with SBA | 6 SBA products; 0 wins / 6 losses / 2 Naive ties; mean selected bias +1.1829 vs Naive +0.0156; mean ΔMAE +0.5974 | `weekly/validation_diagnostics.csv`, `weekly_full_analysis.csv` |
| Daily SBA test | 4 evaluated; 1 win / 3 losses; mean ΔMAE +0.104866; mean bias +0.159652 vs Naive +0.077976 | `daily_full_analysis.csv` |
| SBA implementation | Fixed `alpha=0.1`; Croston demand-size/interval recursion; correction `(1 − alpha/2)`; constant horizon forecast | `app/services/backtesting/models/intermittent.py:51-123`; `run_phase36_validation.py:64-71`; `model_runner.py:78-83` |
| SBA validation appearance | Weekly validation selected mean ΔMAE −0.752214 (9 evaluated); validation mean bias +0.3149; selected 10 in lock | recomputed validation metrics; `weekly_model_val_test` analysis |

### 4.2 Measured demand-pattern context

| Dimension | Daily measured | Weekly measured |
|---|---|---|
| Pattern counts among evaluated products | intermittent 22, lumpy 9 | erratic 8, smooth 6, intermittent 6, lumpy 5 |
| SBA distribution | 4 evaluated: 2 intermittent, 2 lumpy (from `daily_full_analysis.csv`) | 9 evaluated: 6 erratic, 1 intermittent, 1 lumpy, 1 smooth |
| Selected MAE delta by pattern | intermittent +0.0007 (7W/8L/7T), lumpy −0.1099 (4/3/2) | erratic +0.5974 (0/6/2; 6 SBA), intermittent +0.1000 (3/2/1), lumpy −0.2424 (3/1/1), smooth −0.2693 (4/1/1) |
| Zero-demand fraction | test mean 77.7% (16 products >75%) | test mean 30.8%; erratic group mean 39.1% |
| History length | median 105 evaluated obs; first-fold history median 325 | median 12 test obs; first-fold history median 49; weekly history size correlation with MAE ratio −0.438 (p=.032, n=24) |
| Volume association | raw total qty vs test MAE ratio rho −0.030 (p=.875) | raw total qty vs selected bias rho +0.516 (p=.008); highest volume quartile mean selected bias +2.176 vs Naive +0.771, 1 win/6 |
| Horizon behavior | selected bias +0.043/+0.025/+0.150/+0.118/+0.182/−0.000/+0.032 by steps 1–7; no large late-horizon blow-up | selected bias +0.261/+0.232/+1.009/+1.432 by steps 1–4 |

**Measured distinction daily vs weekly:** SBA is not uniformly poor in daily (`1/3` wins/losses, modest positive bias), but the weekly evidence is much stronger: fewer periods, short validation/test windows, coarser aggregation, flat 4-week forecast, and larger positive bias. Weekly grouping also creates more erratic/lumpy high-CV² series where a fixed-alpha constant forecast may lag a falling demand regime. This is a measured pattern; a causal mechanism remains a hypothesis.

### 4.3 Eligibility design proposal

**Keep SBA supported globally; do not exclude SBA only because Phase 36 test results showed a weekly loss.** Proposed `robust_v2` policy:

1. **Eligibility conditions (candidate evaluation/selection change, not formula change):**
   - Minimum history points and minimum number of positive-demand observations/events for intermittent models, separately by frequency (candidate numerical values TBD from validation pilot).
   - Pattern-aware guardrails for weekly SBA when training diagnostics show erratic/high-CV² or very short/low-volume history; candidate thresholds TBD from validation-only analysis (not test).
   - Require sufficient complete validation folds for SBA; otherwise mark unavailable/insufficient evidence rather than silently selecting it.
2. **Validation safeguards:**
   - Do not select SBA over Naive unless it demonstrates stable improvement across validation folds under the robust criterion, not only pooled MAE.
   - Emit validation bias/scale diagnostics first and compare candidate bias against Naive bias and demand scale; any persistent-positive-bias hard gate must be tested and calibrated on validation data only.
   - Prefer simpler/Naive fallback when improvement is marginal or unstable; no global bias correction is proposed.
3. **Frequency-specific behavior:** Weekly SBA may require stricter safeguards than daily; the policy should be configured per frequency rather than one global rule.
4. **No formula change in initial phase:** Keep `sba_forecast` alpha/correction unchanged unless a later approved MF-04.4/MF-04.5 experiment shows a formula change is needed after validation-only evidence. If formulas are ever changed, treat as a separate explicit scope with independent evaluation.
5. **Explicit evidence requirement:** Any final SBA eligibility condition must document validation-only evidence, sample sizes, false-exclusion risk, and fallback behavior. Phase 36 test results may be used to validate the final approved policy once, not to choose its thresholds.

---

## 5. Weekly Bias Analysis

### 5.1 Measured weekly bias facts

- Pooled selected weekly bias `+0.733383` vs Naive `+0.210366` across 25 products / 328 obs. Selected total predicted excess is `+240.55` units over actual `871`, i.e. `+27.62%` of actual; Naive is `+69.00` units (`+7.92%`). Source: post-audit `test/weekly/test_predictions.csv`, `test/weekly/test_model_comparison.csv`, MF-04.3.
- Per product, selected bias is positive for `16/25` vs Naive `11/25`; selected absolute bias exceeds Naive absolute bias for `12/25` products; in 6 products selected bias is positive while Naive bias is negative.
- **By selected model (measured):** SBA `+1.3948` mean bias and `+174.34` bias units (72.5% of total positive selected bias); Naive-selected products `+86.00` units (35.8%); WMA `+10.14`; ARIMA `+7.65`; SMA `+2.86`; Prophet `−13.88`; SES `−12.69`; TSB `−13.86`. SBA alone converts a modest Naive overforecast into a large selected overforecast.
- **By horizon step (measured):** selected prediction mean flat at `3.395 / 3.391 / 3.387 / 3.383`, actual mean `3.134 / 3.159 / 2.378 / 1.951`, selected bias `+0.261 / +0.232 / +1.009 / +1.432`; Naive bias `−0.268 / −0.293 / +0.488 / +0.915`.
- **By fold (measured):** selected bias `+0.005` (fold 1, 25 products), `+1.244` (fold 2, 23), `+1.184` (fold 3, 22), `+0.446` (fold 4, 12); fold 1 selected prediction/actual means nearly match (`4.825` vs `4.820`), later folds selected predictions stay above falling actuals (`fold2 2.820 vs 1.576`; `fold3 2.843 vs 1.659`; `fold4 2.488 vs 2.042`).
- **By demand pattern (measured):** weekly erratic mean selected bias `+1.183` vs Naive `+0.016` (0W/6L/2T; 6 SBA); intermittent `+0.491` vs `+0.052`; lumpy `+0.538` vs `+0.308`; smooth `+0.166` vs `+0.194`.
- **By demand level/volume/history (measured associations):** weekly raw total quantity correlates with selected test bias (`rho=+0.516, p=0.008, n=25`); validation mean actual correlates with selected test bias (`rho=+0.615, p=0.001, n=25`); history length has weak bias correlation (`rho≈0.034`) but moderate negative association with test MAE ratio (`rho=−0.438, p=.032`). Highest weekly volume quartile has mean selected bias `+2.176` vs Naive `+0.771` and only 1 win/6.
- **Validation source:** selected weekly validation bias already positive (`+0.232108` pooled; SBA validation mean bias `+0.3149`), while Naive validation bias is slightly negative (`−0.032051`). Test demand level then fell (`3.2457 → 2.6555` mean actual/obs; zero fraction `20.09% → 30.79%`).

### 5.2 Model-specific vs selection/aggregation interpretation

- **Model-specific bias (measured):** SBA's test bias and MAE loss are the dominant model-specific source; weekly Prophet/ARIMA/SMA/TSB wins on small samples do not share the same positive-bias pattern (Prophet is slightly negative). Daily SBA is much less severe than weekly SBA.
- **Selection/aggregation effects (measured):** Naive itself has positive weekly test bias `+0.210`; selected positive bias is concentrated in high-volume/erratic products selected by validation; pooled metrics weight high-error products and SBA heavily. Products with Naive selected produce ties, and unweighted product bias differs from pooled bias (`+0.6439` vs `+0.7334`).
- **Hypothesis:** falling actual demand and short sparse weekly histories make flat/constant forecasts lag downward; SBA's fixed-alpha constant level over-persists validation-period level. Validation bias diagnostics and horizon-step checks are consistent with preventive guardrails, but a causal test would require controlled validation-only policy experiments.

### 5.3 Design response (proposal)

- **Bias diagnostics first:** add validation-only bias and horizon-step diagnostics to candidate evaluation output and reporting before introducing any enforcement. Diagnostics should include bias in demand units and relative to demand scale (e.g., bias / mean actual or bias / total actual, plus comparisons against Naive and per-fold/per-step dispersion; exact formula TBD).
- **Compare against Naive and demand scale:** every candidate's bias diagnostic must be interpreted relative to Naive bias and the product's demand level/volume, not as a raw absolute number alone. This is diagnostic evidence, not a global correction trigger.
- **Hard gates only after validation calibration:** if a positive-bias safeguard is later used as a hard filter/gate, it must first be tested and calibrated using validation data only, with false-exclusion and fallback analysis; no thresholds are chosen from the final Phase 36 test set or fixed in this design.
- **No global bias correction:** do **not** apply a global bias correction/adjustment to forecasts in this design; no bias-adjustment formula is proposed or authorized. Any future bias correction requires separate validation evidence and explicit model-formula approval.
- **Mode scope:** `robust_v2` may emit bias diagnostics/safeguards after validation calibration; `legacy_phase36` and `legacy_production` must preserve their current behavior without new bias gates or corrections.

---

## 6. Offline/Production Discrepancy Matrix

| Area | Offline Phase 36 path (measured current code) | Production path (measured current code) | Impact | Proposed alignment |
|---|---|---|---|---|
| Preprocessing | `backtesting/preprocessing.py` delegates to shared `prepare_daily_history` / `aggregate_weekly_history`; post-audit weekly drops partial weeks default | `forecast_service.py` uses `get_daily_sales_history` + `aggregate_weekly_history`; same default partial-week behavior; supports `Dataset.dataThroughDate` zero-fill | Core preprocessing is close; coverage watermark only in production; old tracked Phase 36 weekly artifacts pre-correction | Keep shared preprocessing; add optional watermark plumbing only in future versioned offline runner; never compare pre/post weekly windows as equivalent |
| Frequency handling | Daily/Weekly configs with horizon 7/4; weekly 4-week horizon | `HORIZONS = {"D": 7, "W": 4}`; same | Aligned | Preserve shared horizon definition |
| Candidate model registry | Offline `daily` 11: naive, sma, wma, ses, holt, holt_winters_7, prophet, sarima_7, croston, sba, tsb; `weekly` 10: same minus holt_winters_7/sarima_7 plus arima (`run_phase36_validation.py:48-139`) | Adaptive base 8: naive, sma, wma, ses, holt, croston, sba, tsb; daily adds holt_winters_7/sarima_7 if n≥35; any frequency adds arima if n≥50; Prophet never adaptive (`adaptive_selection/validation.py:41-48`); daily static CSV may include other supported models | Different selection space and model frequency; production daily static registry can bypass adaptive selection; weekly static registry disabled due ISO incompatibility | Define canonical candidate registry with frequency/eligibility metadata and shared tests; support legacy candidate list separately for Phase 36 reproduction |
| Eligibility / execution | Offline requires complete fold/observation coverage; SARIMA failures exclude model; all validation products get candidate rows | Production evaluates each candidate over last 2 folds; candidate failures are caught/omitted from results; insufficient history/all fail returns Naive fallback status | Candidate availability and iteration behavior differ | Shared eligibility result contract with explicit status/reason; test failure/insufficient-history behavior in both adapters |
| Model parameter defaults | Direct mapping in `run_phase36_validation.py`: baseline window7; SES/Holt optimized; Holt-Winters additive/damped `seasonal_periods=7`; SARIMA candidate orders; Prophet `frequency="D"/"W"`, weekly yearly off; Croston/SBA alpha=.1; TSB alpha=.1 beta=.1 | `model_runner.py:22-86` delegates to same model functions with same effective defaults | No measured default parity gap today; risk of future drift | Use single canonical registry/model factory mapping; add parity tests asserting defaults/function identity |
| Validation procedure / window | Dedicated chronological validation split; expanding rolling origin across all validation folds (step=horizon) | `evaluate_model` uses last `MIN_VALIDATION_FOLDS=2` complete horizons of current history; final forecast uses full history | Major behavioral difference: production validation is recent-window only; offline sees long validation window but still short weekly 4 folds | Shared evaluator accepts explicit fold specification; preserve `legacy_phase36` offline and `legacy_production` separately; `robust_v2` adapter uses shared policy after validation evidence |
| Metric definitions | `evaluate_forecast`: MAE, RMSE, WAPE, bias; selection ranks MAE→RMSE→WAPE→model | `calculate_metrics`: MAE, RMSE, WAPE only; selection ranks WAPE→MAE→RMSE→model; no bias in selection | Different primary decision metric and bias invisibility; same mathematical MAE/RMSE/WAPE when valid | Shared metric contract with bias; explicit policy metric weighting/version; no silent switch without validation evidence |
| Tie-breaking | MAE, RMSE, WAPE, model name | WAPE, MAE, RMSE, model name | Same numeric candidates can select different models | Deterministic canonical tie-break documented and shared in `robust_v2`; `legacy_phase36` and `legacy_production` each preserve their own order |
| Naive fallback | Explicit fallback if best non-Naive MAE `>=` Naive MAE; tie selects Naive | Naive is candidate; no explicit margin/gate; only fallback on insufficient/failure | Production may choose complex model with negligible/no improvement | Add shared explicit Naive improvement/stability gate in `robust_v2`; no threshold until validation pilot; `legacy_production`/`legacy_phase36` behavior unchanged |
| Minimum history | Daily 28, weekly 12 training config; validation requires at least one horizon | Daily 21, weekly 8 base plus 2 validation horizons (required 35 daily / 16 weekly points) | Short histories treated differently | Shared eligibility config per frequency/policy; document threshold source and tests |
| Static registry | Offline Phase 36 writes decision lock; no runtime static registry read | Daily static CSV used as source of truth when product present; weekly registry disabled by ISO compatibility flag | Daily static products may skip adaptive robust policy; weekly always adaptive | Preserve `legacy_production` static registry unchanged; introduce explicit compatibility strategy/new versioned registry for `robust_v2` (Section 7.3) |
| Forecast horizon | D7 / W4 | D7 / W4 | Aligned | Preserve |
| Data coverage / watermark | Post-audit Phase 36 uses legacy fallback semantics (no `dataThroughDate` in artifacts); `backtesting/preprocessing.py` accepts optional watermark but Phase 36 scripts do not pass it | `forecast_service.py` reads `Dataset.dataThroughDate` and zero-fills daily to watermark; weekly aggregation uses resulting daily coverage | Phase 36 historical performance excludes watermark; future production may include zero-filled coverage days | Keep legacy artifacts immutable; future offline runner optionally accepts watermark per product/dataset only in new versioned evaluation; do not retroactively alter Phase 36 numbers |

**Discrepancy conclusion (measured + hypothesis):** Preprocessing/model formulas are currently largely shared, but validation window, candidate list, selection metric, fallback gate, static-registry use, and bias visibility differ materially. Hypothesized impact: production adaptive selection may behave differently from the offline Phase 36 evidence; daily static products bypass adaptive selection; weekly production uses 2 recent folds and WAPE-first ranking versus Phase 36's wider MAE-first validation. These differences must be aligned or explicitly versioned before claiming offline evidence predicts production behavior.

**Policy-mode mapping:** `legacy_phase36` preserves the **offline Phase 36 path** described above; `legacy_production` preserves the **current production path** identically; `robust_v2` is the new shared target evaluated separately after validation-only design. Production does not switch to `legacy_phase36`; during transition production remains `legacy_production`.

---

## 7. Proposed Architecture and Selection Strategy

### 7.1 Canonical selector architecture and dependency direction (proposed design)

Create a pure, policy-versioned selection core under `forecasting_v2/adaptive_selection/` (suggested implementation path to be decided in implementation phase, e.g. `selection_core.py` or a refactored `validation.py` API). It must remain independent of runtime infrastructure and adapters.

**Mandatory purity and dependency rules:**

- The canonical selector is **pure**: deterministic functions over plain in-memory inputs (sequences/DataFrames/records, candidate metadata, fold specification, policy mode/configuration, injected candidate execution callable). No hidden global mutable state.
- It **must not import or depend on** Prisma/`@prisma/client`, PostgreSQL/DB clients, SQLAlchemy sessions, FastAPI routes/request objects, `forecast_service`, `prediction_repository` DB functions, `selection_service` persistence, API/UI code, environment-specific clocks except explicitly passed parameters, or filesystem/artifact writers.
- It must not read/write `ForecastModelSelection`, Dataset/Product/Sales tables, `backtesting_results/phase36`, or production static registry files directly. It receives already-prepared inputs and returns plain serializable results; adapters own I/O.
- **Production and backtesting are adapters:** the production adapter (`adaptive_selection/selection_service.py`, `forecast_service.py` integration) loads DB/coverage history, prepares dates/coverage, calls the pure selector, persists selection results, and maps outputs to existing API metadata. The offline/backtesting adapter (`backtesting/validation_selection.py`, versioned runner scripts) loads CSV/split data, constructs fold specifications, calls the same pure selector, and writes versioned artifacts.
- **Dependency direction:** adapters depend on canonical selector/registry/metrics types; canonical selector depends only on pure domain modules (metrics definitions, candidate metadata schema/model-execution callable interface). Domain modules must never import adapters.

```text
Production adapter                         Offline/backtesting adapter
(forecast_service, selection_service,      (validation_selection, versioned runners,
 DB/watermark/history, persistence)         CSV/splits, artifact writers)
              \                                      /
               \                                    /
                +--> Pure canonical selection core <--+
                     (policy modes, candidate registry,
                      fold/metric/stability/eligibility,
                      deterministic selection)
                              |
                              +--> Pure model-function interface
                                   (injected run_forecast_model /
                                    candidate registry metadata)
```

**Circular-import avoidance:** place shared pure contracts (candidate registry metadata, metric/result dataclasses, validation fold spec, selector API) in a low-level module imported by both adapters and by `model_runner` only through a narrow interface/callable injection where needed. The selector can import existing pure model functions or accept a candidate execution callable; `model_runner` must not import selection services or adapters. Production `selection_service` must not be imported by the selector or by backtesting; offline `validation_selection` must not be imported by production runtime. Use dependency injection for model execution and data/clock parameters, and enforce import-direction tests (e.g., AST/import tests) so DB/FastAPI/persistence imports cannot enter the pure core.

**Inputs to shared pure selector:**

- prepared chronological history values and dates (frequency, horizon, optional coverage metadata);
- canonical candidate registry metadata with model names, frequency availability, minimum history, eligibility metadata, and model defaults/factory or injected execution callable;
- validation fold specification (origin boundaries, horizon, step, minimum folds/coverage);
- policy mode/version (`legacy_phase36`, `legacy_production`, or `robust_v2`) and policy configuration;
- optional injected candidate execution function (`run_forecast_model`) and deterministic clock input for tests/artifacts.

**Outputs from shared pure selector:**

- per-candidate per-fold metrics/status (`mae`, `rmse`, `wape`, `bias`, sample count, failure reason);
- pooled and robust aggregate metrics (including bias and dispersion);
- eligibility result per candidate (eligible/ineligible with reason);
- stability metrics and selection decision (`selected_model`, `selection_reason`, `fallback_applied`/`fallback_reason`, policy version, evaluation version);
- serializable diagnostics for offline artifacts and additive API metadata;
- no persisted side effects; persistence is adapter responsibility.

**Model registry:** one canonical candidate metadata registry consumed by adapters; `model_runner.py` remains the single formula execution path. No model formula changes in this design. Legacy mode adapters must preserve their own candidate lists/behavior (see transition matrix).

### 7.2 Policy transition modes — three distinct modes

#### `legacy_phase36`

- **Purpose:** preserve the exact **offline Phase 36 protocol** for historical reproduction, regression tests, and offline compatibility verification:
  - candidate lists per Phase 36 daily 11 / weekly 10 (`run_phase36_validation.py:48-139`);
  - chronological train/validation/test split, expanding rolling-origin validation across all validation folds, complete-coverage eligibility;
  - selection sort MAE → RMSE → WAPE → model name; strict non-Naive improvement over Naive MAE else Naive fallback;
  - no bias/stability/eligibility gates beyond Phase 36 completeness; no complexity preference beyond model name tie-break;
  - same output schema/column semantics expected by existing Phase 36 scripts.
- **Use:** offline backtesting scripts/tests and historical reproduction only. Existing `backtesting/validation_selection.select_validation_models` API remains available as a legacy compatibility adapter (default for legacy tests/scripts); existing Phase 36 scripts can run unchanged or accept explicit `policy_version="legacy_phase36"`. Historical artifacts remain untouched; new runs must not overwrite `backtesting_results/phase36`.
- **Production relationship:** **not a production mode or production default.** Production MUST remain `legacy_production` during transition. `legacy_phase36` must not be selected for production runtime, and production persistence semantics are not governed by this offline mode.

#### `legacy_production`

- **Purpose:** preserve **current production behavior identically** during the transition, including all existing semantics:
  - current production candidate registry in `adaptive_selection/validation.py:41-48` (base `naive, sma, wma, ses, holt, croston, sba, tsb`; daily adds `holt_winters_7`/`sarima_7` when `n_points >= 35`; any frequency adds `arima` when `n_points >= 50`; Prophet never in adaptive candidate list);
  - validation on only the **last two complete horizons** (`MIN_VALIDATION_FOLDS=2`; `MIN_TRAIN_POINTS` daily 21 / weekly 8) of available history;
  - metric sort order **WAPE (when defined) → MAE → RMSE → model name**;
  - current Naive candidate/fallback behavior, including `insufficient_data`/`failed` status behavior and runtime Naive fallback in `forecast_engine.py`;
  - current daily static registry behavior: `model_selection/daily_validation_selection.csv` as source of truth when product present, persisted `strategy="static_registry"` / `evaluationVersion="static-registry-v1"`; weekly static registry remains disabled via `WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE=False`;
  - current persistence/re-evaluation semantics unchanged: `ForecastModelSelection` strategy/version/dataVersion/dataPoints/evaluatedAt/updatedAt, age expiration, data-growth threshold, `_should_reevaluate`, fingerprint-based invalidation as currently implemented (`selection_service.py`; `selection_policy.py`); existing `ADAPTIVE_EVALUATION_VERSION="adaptive-iso-week-v2"` and `STATIC_REGISTRY_EVALUATION_VERSION="static-registry-v1"` remain unchanged for this mode.
- **Use:** **production runtime default throughout the transition** and rollback target for production. Also the reference mode for separate production-parity golden tests. It must not be silently converted into `legacy_phase36` or `robust_v2`.
- **Implementation rule:** until a separately approved rollout, no production default, candidate list, WAPE-first ordering, two-horizon validation, static registry, fallback, or persistence behavior may change. Any shared canonical core work must be introduced behind an explicit mode boundary that preserves `legacy_production` outputs identically.

#### `robust_v2`

- **Purpose:** new selection policy for MF-04.4 adoption after validation-only pilot and approval:
  - canonical shared candidate registry/validation engine with explicit eligibility policy;
  - multi-fold rolling-origin validation with explicit minimum fold/coverage requirements (calibrated per frequency on validation data);
  - robust aggregation and stability criteria (median/fold-win/worst-fold/dispersion; exact criteria TBD on validation only);
  - eligibility and Naive-improvement gate; complexity-aware deterministic tie-breaking (Naive/simpler first on practical ties);
  - validation bias/scale diagnostics first as diagnostics, with any hard gate tested/calibrated on validation only; SBA-specific safeguards per Section 4;
  - explicit new policy/selection/evaluation version (e.g. `robust-v2`; exact names finalized during implementation) stored in selection metadata; old selections considered stale per an approved migration/rollout rule.
- **Use:** opt-in/shadow/evaluation-only initially; production rollout only after validation evidence, separate approval, and explicit mode switch. Production default stays `legacy_production` until validation evidence and an approved rollout decision; `legacy_phase36` is not a production default. Both `legacy_production` and `robust_v2` can run in shadow comparison; mode/version is explicit in outputs/logs. No test-set tuning; final test evaluation happens once after policy freeze.
- **Rollback:** production rollback to `legacy_production`; offline evaluation rollback/reproduction to `legacy_phase36`. Rollback must not mutate/delete historical artifacts or legacy static registry files.

#### Transition matrix

| Dimension | `legacy_phase36` | `legacy_production` | `robust_v2` |
|---|---|---|---|
| Mode / usage | Offline Phase 36 historical reproduction, legacy scripts/tests; **not production** | **Current production runtime default** during transition and rollback target; reference for production parity tests | New shared target; opt-in/shadow/evaluation only until approved rollout |
| Candidate registry | Phase 36 offline daily 11 / weekly 10 (includes Prophet, conditional Holt-Winters/SARIMA/ARIMA per Phase 36 config) | Current production registry: base 8 + conditional daily Holt-Winters/SARIMA_7, conditional ARIMA at `n>=50`; Prophet never adaptive; daily static CSV can supply locked model | Canonical shared registry + frequency/pattern eligibility policy; changes must be validation-calibrated; exact candidate parity documented in implementation |
| Validation folds | Dedicated chronological validation split; expanding rolling origin across all validation folds, step=horizon, complete coverage eligibility | Last `MIN_VALIDATION_FOLDS=2` complete horizons of current history; min history daily 21 / weekly 8 + 2 horizons | Multi-fold rolling-origin validation with explicit min folds/coverage; thresholds TBD from validation-only evidence |
| Metric ordering | MAE → RMSE → WAPE → model name | WAPE (if defined) → MAE → RMSE → model name | Robust/stability-aware policy; metric ordering/aggregation criteria TBD from validation-only evidence; complexity-aware deterministic tie-break |
| Fallback | Naive if best non-Naive MAE `>=` Naive MAE; unavailable model excluded; complete coverage only | Naive candidate; explicit Naive on insufficient history/all candidate failure (`insufficient_data`/`failed`); runtime Naive fallback; no explicit improvement margin | Explicit Naive improvement/stability gate; deterministic fallback to Naive/simpler model; threshold TBD on validation only |
| Static registry behavior | Offline decision-lock output only; does not read/overwrite production daily CSV; no runtime static behavior | Daily CSV source of truth when product present (`static_registry` / `static-registry-v1`); weekly disabled by `WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE=False`; existing persisted static behavior unchanged | Legacy daily CSV immutable and not silently mixed; shadow comparison or new versioned approved registry only; weekly static remains disabled |
| Evaluation version | Existing Phase 36 artifact/metric schema; explicit mode tag (`legacy_phase36`) in new compatibility outputs; no production version change | Existing `adaptive-iso-week-v2` and `static-registry-v1` unchanged; persistence semantics unchanged | New explicit policy/selection/evaluation version (e.g. `robust-v2`, finalized later); version bump on semantic changes |
| Rollback behavior | Frozen offline adapter; no production rollback target; tests ensure historical artifact reproduction without writes | Production rollback target; old static CSV and persisted selections remain valid; no rewrite of legacy records/artifacts | Roll back production to `legacy_production` and offline to `legacy_phase36`; preserve old files/artifacts; version-aware currentness handling |

**Mandatory transition rule:** production MUST remain `legacy_production` throughout transition. `legacy_phase36` must not become the production default, and `robust_v2` must not silently replace `legacy_production`.

### 7.3 Daily static registry compatibility strategy

- **Current measured behavior:** `model_registry.py` loads `model_selection/daily_validation_selection.csv` (35 rows; same model counts as daily Phase 36 lock); `resolve_selection` uses static daily selections as source of truth when present and persists strategy `static_registry`, version `static-registry-v1`. Weekly registry is disabled via `WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE=False`.
- **Proposed compatibility rules:**
  1. **Do not overwrite or delete the existing daily CSV** in MF-04.4 implementation. Treat it as an immutable legacy decision lock for `legacy_production` and rollback; `legacy_phase36` offline reproduction does not need to read/rewrite it.
  2. **Do not silently mix modes per product.** If a product is served by `legacy_production` static registry, its selection metadata remains `static_registry`/`static-registry-v1`; `robust_v2` must not overwrite that record without explicit approved rollout. For shadow comparison, compute robust_v2 candidate decisions separately without changing served forecasts or legacy persistence.
  3. **New versioned registry only if approved:** when moving daily products to robust selection, generate a new file (e.g. `model_selection/daily_validation_selection_robust_v2.csv`) via validation-only offline selection with explicit provenance/policy version and keep the old file. Registry loader/policy version must select the intended file deterministically.
  4. **Fallback/unknown products:** products absent from the legacy daily registry continue using `legacy_production` adaptive behavior unless an explicit `robust_v2` rollout flag applies. Existing `ForecastModelSelection` records need version-aware currentness/rollback mapping; no DB schema change is required for a string version/strategy field if existing columns suffice, but this must be verified in implementation (do not assume).
  5. **Weekly:** remains adaptive-only; do not enable weekly static registry until a separately approved ISO-compatible recalculation exists.

### 7.4 Reproducing Phase 36 without breaking canonical selector

- Keep `backtesting/validation_selection.select_validation_models` signature/behavior intact as the `legacy_phase36` adapter; canonical shared selector may be called internally only in a way proven byte-equivalent by golden tests, or legacy implementation can remain as a separate frozen function for compatibility.
- Keep Phase 36 script outputs and schemas stable under `legacy_phase36`; new `robust_v2` evaluation uses a **new versioned runner/output directory** (do not overwrite `backtesting_results/phase36`). `legacy_production` has separate parity tests and must not be validated using Phase 36 golden outputs.
- Add golden/regression tests that reproduce post-audit Phase 36 selection/metrics from frozen fixtures (or isolated test fixture data) for both daily and weekly without depending on or mutating the historical artifact directories.
- Never alter `docs/mf04-3-forecast-performance-analysis.md`, MF-04.2 behavior, or historical artifacts as part of MF-04.4 implementation.

### 7.5 Golden regression criteria — separate for `legacy_phase36` and `legacy_production`

Both legacy modes must be tested independently; passing one suite must never substitute for the other.

**`legacy_phase36` golden regression criteria (offline only):**

- Deterministic fixture dataset/split and frozen expected per-frequency selection outputs reproduce Phase 36 post-audit validation selection lists, model counts, `selection_reason`, `fallback_applied`, and selected `validation_mae`/`validation_rmse`/`validation_wape`/`n_predictions` within strict floating tolerance (e.g. `1e-12` for metric values, exact for selected model sets and counts).
- Candidate coverage/eligibility behavior matches Phase 36, including SARIMA failure exclusion and complete-coverage rules; Naive fallback/tie behavior (`best non-Naive MAE >= Naive MAE`) has explicit cases.
- Daily 11 and weekly 10 candidate lists, MAE → RMSE → WAPE → model tie-break, expanding rolling-origin folds/step=horizon, and Phase 36 output schema/dtypes are asserted.
- Tests use isolated fixtures or temp directories and assert historical artifact directories/files are not written/modified; `select_validation_models` public behavior remains compatible.
- Weekly Phase 36 partial-week/ISO window and pre-correction-vs-post-audit artifact distinction are documented; no test overwrites checked-in artifact paths.

**`legacy_production` golden regression criteria (production parity, separate from Phase 36):**

- Candidate registry availability matches current production adaptive rules exactly by frequency and history-length thresholds (daily base + conditional `holt_winters_7`/`sarima_7` at `n>=35`; `arima` at `n>=50`; no Prophet adaptive; no weekly static).
- Validation window uses exactly the last two complete horizons under `MIN_TRAIN_POINTS` daily 21 / weekly 8 and `MIN_VALIDATION_FOLDS=2`; output models/metrics/sort order match **WAPE (if defined) → MAE → RMSE → model name**, including WAPE-undefined fallback ordering and exact tie cases.
- Fallback/status behavior matches current production: `insufficient_data`, `failed`, runtime Naive fallback, and no new improvement/stability/bias gate is introduced.
- Daily static registry behavior matches current production exactly: CSV loaded for present products, `strategy="static_registry"` / `evaluationVersion="static-registry-v1"` persisted/returned, weekly static disabled, existing `ADAPTIVE_EVALUATION_VERSION="adaptive-iso-week-v2"` unchanged.
- Persistence/cache behavior matches current production: `dataVersion` fingerprint (values+dates), age expiration (`RE_EVALUATION_DAYS`), data-growth threshold, `_should_reevaluate`, `ForecastModelSelection` upsert/reload/currentness semantics unchanged.
- Golden snapshot tests compare legacy_production adapter outputs (including persisted record fields/status) to current behavior via fakes/mocks and deterministic history inputs; any shared canonical core refactor must pass these tests before `robust_v2` can be enabled.

### 7.6 Policy version, cache invalidation, stale selection, and rollback

- **Selection version / strategy:** persisted `ForecastModelSelection.strategy` remains `static_registry` for daily static legacy selections and `adaptive_selection` for adaptive records; `robust_v2` must use an explicitly documented strategy/policy version convention without rewriting existing legacy rows during transition.
- **Evaluation version:** existing production constants `ADAPTIVE_EVALUATION_VERSION="adaptive-iso-week-v2"` and `STATIC_REGISTRY_EVALUATION_VERSION="static-registry-v1"` are frozen for `legacy_production`; new `robust_v2` uses a new explicit policy/evaluation version and bumps it whenever selection semantics, candidate registry, metric ordering, fold policy, eligibility, or bias gates change.
- **Data fingerprint:** `dataVersion` continues to identify prepared history values+dates (MF-04.2 `selection_service._data_fingerprint`); robust_v2 must include policy/eligibility version in its invalidation contract so a policy change cannot reuse stale decisions even if data fingerprint is unchanged.
- **Static registry strategy:** legacy daily static selections remain keyed by existing `static-registry-v1` and persisted behavior during `legacy_production`; a new versioned registry/strategy is required before any robust_v2 static rollout. Registry file/version/provenance is part of invalidation key for robust static selections if later approved.
- **Stale selection:** in robust_v2, selection is stale/invalid for reuse when policy/selection/evaluation version changes, candidate registry/eligibility version changes, data fingerprint changes, data growth crosses approved threshold, or age exceeds approved re-evaluation interval; stale selection triggers deterministic reevaluation, and if history/eligibility is insufficient falls back to Naive with explicit status. `legacy_production` must retain its current staleness rules unchanged.
- **Rollback behavior:** switching production back from `robust_v2` to `legacy_production` must restore `legacy_production` selection reuse/currentness behavior without deleting robust_v2 records or rewriting legacy static CSV; persisted robust_v2 records are retained for audit, ignored under `legacy_production`, and can be reactivated if policy/version restored. Offline rollback uses `legacy_phase36` with historical artifacts untouched. Version/threshold/rollback decisions require explicit approval and tests before rollout.

---

## 8. Candidate Eligibility Policy

### 8.1 Proposed policy layers (explicitly separated)

1. **Eligibility — can a model be evaluated for a product/frequency?**
   - Supported in canonical registry for that frequency.
   - Sufficient history after preprocessing: frequency-specific minimum observations and minimum complete validation folds (values to be confirmed by validation-only pilot; existing values remain unchanged in `legacy_phase36` for offline and `legacy_production` for production).
   - Sufficient positive-demand observations/events for intermittent models (Croston/SBA/TSB); pattern/series-length metadata available from diagnostics.
   - Model execution/convergence success on required folds; otherwise candidate is unavailable with explicit reason (not silently treated as zero error).
2. **Selection preference/gate — can it replace Naive?**
   - Candidate must beat Naive under robust validation criterion (stability + improvement margin; exact criterion/margin TBD by validation-only pilot, not fixed here).
   - Stability across folds and bias/scale risk guardrails for `robust_v2`; marginal/tied improvement resolves to Naive or simpler model according to deterministic complexity ordering.
   - Daily/weekly policies may differ because weekly sample sizes, horizon (4), and aggregation sparsity differ.
3. **Forecast formula — unchanged in initial scope:**
   - No change to `naive_forecast`, `sma_forecast`, `wma_forecast`, SES/Holt/Holt-Winters, Prophet, SARIMA/ARIMA, Croston/SBA/TSB formulas or fixed parameters in this design.
   - Any future formula change is a separate scope requiring validation-only evidence and explicit approval.

### 8.2 SBA-specific eligibility proposal

- Keep SBA in registry for both frequencies.
- For `robust_v2`, apply stricter eligibility/guardrail evaluation for weekly SBA on:
  - short histories (minimum periods/positive-demand events to be determined from validation-only evidence);
  - erratic/lumpy high-CV² patterns (training diagnostics only; exact thresholds TBD);
  - validation instability or persistent positive bias/scale issues.
- For daily SBA, apply the same general eligibility framework but do not import weekly-specific assumptions without daily validation evidence.
- Candidate conditions must be tested via validation-only pilot for false exclusions and fallback behavior; Phase 36 test data may confirm an approved policy once, not select thresholds.

### 8.3 Data-derived facts vs policy choices

- **Measured:** weekly SBA performed poorly on test (1/8 wins/losses; bias +1.395) and specifically on 6 erratic products (0/6 non-Naive wins); weekly validation samples were short; validation bias was already positive.
- **Hypotheses:** history/pattern gates and bias diagnostics can reduce SBA over-selection; exact gates could exclude useful SBA cases (e.g. one weekly SBA product won and one lumpy SBA product improved). Trade-off must be quantified on validation-only experiments.
- **Not authorized:** global SBA removal, test-derived thresholds, formula changes, or bias correction without separate validation evidence.

---

## 9. Validation and Evaluation Methodology

### 9.1 Principles

1. **No final-test tuning:** final Phase 36 test set (or any future independent final test) is read-only for policy selection; all candidate eligibility, aggregation, tie-break, fallback margins, and policy versions are chosen using training/validation only. The final test set is evaluated once after policy freeze; it is never used to choose thresholds, gates, or models.
2. **Frozen policy before test:** pre-register policy definition, thresholds, and evaluation metrics; run final test once after policy freeze; record results without iterative policy adjustment.
3. **Three modes tested separately:** `legacy_phase36` and `legacy_production` each have separate golden regression suites and must both pass before `robust_v2` is enabled; then evaluate `robust_v2` offline on validation-only experiments; shadow comparisons in production/staging must not alter served forecasts until approved. Production remains `legacy_production` throughout.
4. **Full transparency:** persist code SHA, input hash, frequency/window metadata, candidate availability/failure reasons, fold-level metrics, bias, sample sizes, selection reason, policy mode/version, and runtime. New artifact directory/version; never overwrite Phase 36 artifacts.

### 9.2 Validation experiment matrix (to run in implementation phase, using validation data only)

- **Comparator 0:** `legacy_phase36` reproduction (expected exact historical validation metrics/selection on frozen fixtures; offline only).
- **Comparator 1:** `legacy_production` reproduction on deterministic/fake-history fixtures (WAPE-first, 2 validation horizons, current candidate registry, fallback, daily static registry, persistence semantics), separate from Phase 36 golden outputs.
- **Comparator 2:** current production adaptive policy behavior evaluated on same offline validation folds to quantify the offline/production discrepancy without changing production defaults.
- **Variant A:** multi-fold rolling-origin selection with robust aggregate (median/fold-win/worst-fold) vs legacy pooled MAE.
- **Variant B:** Naive improvement/stability gate + complexity-aware tie-break.
- **Variant C:** validation bias/scale diagnostics first, with comparison to Naive and demand scale; hard gate only if separately validated on validation data.
- **Variant D:** SBA eligibility safeguards by frequency/pattern/history (validation-only calibration).
- **Metric suite:** pooled + product mean/median MAE/RMSE/WAPE/bias; win/tie/loss excluding Naive ties; fold stability; horizon-step bias; undefined WAPE/zero-demand behavior; runtime; candidate failure rates.
- **Decision rule:** choose implementation candidate only if it improves validation robustness and does not degrade key safety/coverage contracts; thresholds require evidence. No test data in these experiments.

### 9.3 Coverage and weekly window safeguards

- Preserve MF-04.2 `dataThroughDate` semantics: daily zero-fill only to coverage watermark; NULL fallback unchanged; watermark earlier than last transaction remains invalid; weekly partial-week default unchanged.
- Future offline runner may optionally accept per-product coverage watermark mapping using `backtesting/preprocessing.py` optional parameter; historical Phase 36 post-audit outputs remain unchanged and were generated without watermark. Do not compare results across different partial-week/watermark windows without documenting it.

---

## 10. Risks and Backward Compatibility

| Risk | Description | Mitigation / design position |
|---|---|---|
| Forecast behavior changes | New selection/eligibility can change selected models and forecast outputs | Explicit policy mode/version; `robust_v2` shadow/dry-run only until approved; production rollback targets `legacy_production`; keep formulas unchanged initially |
| Production mode confusion | Production might mistakenly adopt `legacy_phase36` (offline Phase 36) instead of current production behavior | Mandatory three-mode separation; production remains `legacy_production` throughout transition; separate golden suites; explicit mode labels in outputs/logs |
| Daily static registry bypass | Products in `daily_validation_selection.csv` use pinned legacy selections and skip adaptive selection | Preserve existing CSV/records unchanged in `legacy_production`; shadow robust policy only; promote via new versioned registry/approved rollout; document per-product state |
| Existing persistent selections | `ForecastModelSelection` rows have strategy/evaluationVersion/dataVersion semantics | Preserve current legacy_production persistence/currentness unchanged; plan version-aware robust_v2 invalidation/rollback for selection records; preserve additive API contract; no DB schema changes unless separately approved |
| Dependency leakage / circular imports | Pure selector could accidentally import DB/FastAPI/forecast_service/persistence or adapters could create cycles | Enforce pure dependency architecture (Section 7.1), dependency injection, import-direction tests; adapters own I/O only |
| Overfit to validation period | New policy/thresholds may overfit to same historical validation window | Pre-registered validation-only experiments, multiple folds/origins, uncertainty checks, avoid test tuning, evaluate on independent future window if possible |
| False exclusion/eligibility risk | SBA/demand-pattern gates may exclude useful models on sparse data | Conservative validation-only thresholds, Naive fallback, shadow measurement of excluded vs included, no global ban from Phase 36 test alone |
| Runtime cost | More folds/candidates (Prophet/SARIMA) increase CPU/time | Measure runtime in validation pilot; caching/cap candidate set explicitly; preserve latency budgets |
| Preprocessing/dataset drift | Coverage watermark or weekly partial rule changes can confound comparisons | Keep shared preprocessing; record configuration; never compare pre/post weekly windows directly; new versioned evaluation artifacts |
| Historical artifact unintended modification | Phase 36 artifacts are evidence baseline | Immutable; new output directory/version; tests must not write to historical paths |
| Bias safeguard misapplied | Bias correction or biased gate could hurt accuracy | Diagnostics first; compare against Naive and demand scale; hard gate only after validation-only calibration; no global bias correction; preserve current formulas |
| Weekly static registry | Currently disabled due ISO incompatibility | Keep disabled; do not enable based on MF-04.4 selection changes without ISO-compatible recalculation and approval |
| Test leakage | Final test set could tempt threshold tuning | Explicit policy freeze, test access control, documentation, acceptance check; test evaluated once after freeze |

**Backward compatibility requirements:** keep existing `ForecastResult`/API metadata and additive fields (`lastActualDate`, `lastTransactionDate`, `dataThroughDate`, selection view) intact; preserve existing model runner/model defaults; preserve `legacy_production` behavior identically (candidate registry, WAPE-first ordering, two validation horizons, fallback, daily static registry, persistence semantics); preserve `legacy_phase36` offline Phase 36 import/API compatibility separately; preserve MF-04.2 upload/watermark behavior; no Prisma schema/migration changes expected for this selection design.

---

## 11. Implementation Phases (after separate approval only)

1. **Phase 0 — Validation-only experiment harness and baseline freeze.**
   - Add pure experiment/selector scaffolding in an isolated branch/module; implement **separate** golden regression suites for `legacy_phase36` (offline reproduction) and `legacy_production` (current production parity); run validation-only comparison matrix; production default remains `legacy_production`.
   - Output: validation report, selected proposed `robust_v2` policy/config (thresholds justified only from validation), risks.
2. **Phase 1 — Shared canonical selector and adapters.**
   - Implement pure shared selector/registry/fold specification (no DB/Prisma/FastAPI/forecast_service/persistence imports); keep `legacy_phase36` offline adapter and `legacy_production` production adapter behavior identical; expose `robust_v2` behind explicit mode/version; add import-direction, parity, fallback, tie-break, insufficient-history, candidate-failure tests.
3. **Phase 2 — SBA eligibility/bias safeguards for robust_v2.**
   - Implement frequency/pattern/history eligibility and validation bias/scale diagnostics first (compare against Naive and demand scale); any hard bias/eligibility gate only after approved Phase 0 validation evidence; keep formulas unchanged; test false-exclusion/fallback behavior.
4. **Phase 3 — Versioned offline evaluation runner and artifact provenance.**
   - Add new versioned runner/output path using shared selector; optional MF-04.2 coverage watermark plumbing; metadata includes SHA/seeds/input hash; do not modify historical Phase 36 files.
5. **Phase 4 — Production rollout with shadow/rollback.**
   - Policy version/cache invalidation handling for `robust_v2` selection records, daily static registry compatibility strategy, additive metrics/observability; staged shadow rollout; production remains `legacy_production` until approved switch; rollback to `legacy_production`.
6. **Phase 5 — Final independent evaluation (only after policy freeze/approval).**
   - Run final test once on frozen `robust_v2` policy; document results, limitations, and go/no-go; no post-test tuning.

Implementation of any phase requires separate explicit approval; this document only approves the design basis.

---

## 12. Acceptance Criteria

1. **`legacy_phase36` golden reproduction:** separately tested offline against frozen Phase 36 fixtures; reproduces Phase 36 daily/weekly selection lists, model counts, validation metrics/reasons/fallback, candidate eligibility, and output schema within strict tolerance; historical artifacts untouched; `select_validation_models`/Phase 36 script behavior remains compatible unless explicitly versioned.
2. **`legacy_production` golden reproduction:** separately tested against current production behavior with deterministic/fake histories and persistence fakes; reproduces candidate registry and conditional availability, WAPE-first ordering, last-two-horizon validation/min history, Naive fallback/status/runtime fallback, daily static registry and `static-registry-v1`, disabled weekly static registry, `ADAPTIVE_EVALUATION_VERSION="adaptive-iso-week-v2"`, data fingerprint/age/growth currentness, and `ForecastModelSelection` persistence semantics identically. `legacy_phase36` tests cannot substitute for these.
3. **Transition rule:** production remains `legacy_production` throughout transition; `legacy_phase36` is never a production default/mode; `robust_v2` requires separate validation evidence and approval.
4. **Canonical pure selector:** shared selector is pure and has no dependency on DB/Prisma, FastAPI routes, `forecast_service`, `selection_service` persistence, or artifact writers; production/offline are adapters; dependency direction and circular-import avoidance are enforced by import-direction tests; parity tests cover both adapters for `robust_v2`.
5. **No test-set tuning:** documented policy/config/threshold construction uses training/validation data only; final test is evaluated once after policy freeze; test data cannot alter thresholds, gates, or model choices.
6. **Validation robustness:** robust validation aggregates multiple folds/origins with explicit minimum coverage; selection decision exposes fold stability and candidate failure reasons; insufficient history/failed candidates fallback deterministically to Naive with explicit status.
7. **SBA safeguards:** SBA remains supported; `robust_v2` eligibility/safeguards are frequency-specific and validation-evidence-based; tests cover erratic/intermittent/sparse/high-volume and boundary histories; no global SBA exclusion based solely on Phase 36 test.
8. **Bias safeguards:** bias diagnostics are emitted first, compared against Naive and demand scale, and any hard gate is tested/calibrated with validation data only; no global bias correction is applied; weekly positive-bias risk is surfaced in selection metadata/logs.
9. **Policy version/cache invalidation:** selection version/strategy, evaluation version, data fingerprint, registry/eligibility version, static registry strategy, stale-selection reevaluation, and rollback behavior are explicit and tested; legacy_production currentness rules remain unchanged; legacy_phase36 remains frozen offline.
10. **Daily static registry compatibility:** existing CSV and `legacy_production` static decisions remain readable/unchanged; robust_v2 rollout has explicit per-product versioning/shadow comparison and a rollback path; weekly static registry remains disabled until specifically approved.
11. **Offline/production parity report:** discrepancy matrix is resolved or explicitly documented per field (candidate list, min history, validation window, metric order, tie-break, fallback, static registry, watermark); production selector behavior is measurable against offline validation without mixing legacy modes.
12. **MF-04.1/MF-04.2 regression protection:** existing weekly ISO/partial-week behavior, coverage watermark semantics, API additive fields, upload/retry behavior, and existing tests pass; no schema/migration change.
13. **Performance and observability:** validation runtime/candidate failures are measured within acceptable operational limits; logs/metadata include policy mode/version and candidate diagnostics needed for audit/rollback.
14. **Documentation/artifact integrity:** design/evaluation reports include sample sizes, measured facts vs hypotheses, limitations, and provenance (code SHA/input hash/seeds); historical Phase 36 files are not overwritten.

---

## 13. Explicit List of Files Expected to Change in Implementation

> This is an expected implementation map, not authorization to change them now. Exact module names may be adjusted during implementation while preserving the same boundaries and compatibility requirements.

### Production selection/runtime files (likely)
- `ai-service/app/services/forecasting_v2/adaptive_selection/validation.py` — shared/canonical candidate evaluation, fold aggregation, metric/bias/stability interface or `legacy_production` adapter.
- `ai-service/app/services/forecasting_v2/adaptive_selection/evaluator.py` — policy mode result metadata (`legacy_production`/`robust_v2`, selection reason, diagnostics) with `legacy_production` behavior preserved.
- `ai-service/app/services/forecasting_v2/adaptive_selection/selection_service.py` — policy version/cache invalidation/static-registry compatibility, persistence/reload/currentness handling; legacy production semantics unchanged until rollout.
- `ai-service/app/services/forecasting_v2/selection_policy.py` — evaluation version/policy version constants if required; existing legacy_production constants preserved.
- `ai-service/app/services/forecasting_v2/model_registry.py` — canonical candidate metadata/supported models/static registry version handling (old CSV untouched unless separate versioned registry added).
- `ai-service/app/services/forecasting_v2/model_runner.py` — only if canonical model factory/default metadata needs centralization; forecasting formulas unchanged.
- `ai-service/app/services/forecasting_v2/forecast_service.py` / `saved_forecast_context.py` — only additive selection/policy metadata wiring if needed; preserve API/coverage behavior.
- `ai-service/app/services/backtesting/validation_selection.py` — preserve `legacy_phase36` API/mode; adapter or canonical delegation for robust_v2; do not couple to production persistence.
- `ai-service/app/services/backtesting/preprocessing.py` — only if optional coverage-watermark plumbing is added to future offline runner (existing optional parameter already present; no behavior change required for MF-04.4 core).
- New pure shared module likely under `ai-service/app/services/forecasting_v2/adaptive_selection/` (e.g. `selection_core.py` or equivalent) with no DB/Prisma/FastAPI/forecast_service/persistence dependencies; pure domain contracts may be extracted to a low-level module if needed to prevent circular imports.

### Offline evaluation scripts/artifacts
- New versioned runner script(s), e.g. `ai-service/scripts/run_phase37_validation.py` / `run_phase37_test.py` or `run_robust_selection_validation.py` / `run_robust_selection_test.py` (names TBD) writing to a new versioned output directory; **do not overwrite** `ai-service/backtesting_results/phase36` or existing post-audit artifacts.
- Existing `ai-service/scripts/run_phase36_validation.py`, `run_phase36_test.py` may remain unchanged; if adapted, only add optional legacy-compatible policy selection and golden-verify byte-equivalent legacy outputs.

### Tests
- `ai-service/app/tests/test_selection_service.py`
- `ai-service/app/tests/test_forecasting_robustness.py`
- `ai-service/tests/forecasting_v2/test_model_runner.py`
- `ai-service/tests/backtesting/test_validation_selection.py`
- `ai-service/tests/forecasting_v2/test_forecast_service.py` / existing policy tests as relevant
- New tests likely: `test_selection_policy_parity.py`, `test_legacy_phase36_reproduction.py` (offline golden), `test_legacy_production_reproduction.py` (production parity golden, separate from Phase 36), `test_selection_dependency_direction.py`, `test_selection_policy_versioning.py`, `test_robust_v2_selection.py`, `test_sba_eligibility.py`, `test_selection_bias_diagnostics.py` (names TBD).

### Documentation
- `docs/mf04-4-forecast-selection-design.md` (this document).
- Later approved phase implementation/validation report under `docs/` (new file; do not modify MF-04.3 analysis or historical artifacts).

### Explicitly not expected to change in this initial design implementation scope
- `ai-service/app/services/backtesting/models/*` formulas (unless separately approved later).
- `ai-service/app/services/forecasting_v2/prediction_repository.py` coverage/preprocessing semantics unless a specific additive bugfix is approved; MF-04.2 behavior must remain unchanged.
- Prisma schema/migrations; database data; production configuration.
- Historical Phase 36 artifacts and `docs/mf04-3-forecast-performance-analysis.md`.

---

## Appendix — Key Reference Evidence (MF-04.3 Summary)

- Daily test: 31 products / 2,856 paired obs; pooled selected MAE `0.539635` vs Naive `0.567577`; RMSE `1.066577` vs `1.351548`; WAPE `150.0679%` vs `157.8384%`; bias `+0.069414` vs `+0.115896`; MAE wins/ties/losses `11/9/11` (non-Naive `11/11`).
- Weekly test: 25 products / 328 paired obs; pooled selected MAE `2.460805` vs Naive `2.362805`; RMSE `4.529357` vs `4.524661`; WAPE `92.6686%` vs `88.9782%`; bias `+0.733383` vs `+0.210366`; MAE wins/ties/losses `10/5/10` (non-Naive `10/10`).
- Weekly SBA: locked 10/30, evaluated 9, `1 win / 8 losses`, mean ΔMAE `+0.6367`, mean bias `+1.3948`, positive bias contribution `174.34/240.55` unit share `72.5%`, squared error delta `+340.86` (net test delta `+13.95`).
- Validation→test: daily selected MAE advantage `16.05% → 4.92%`; weekly `19.29% better → 4.15% worse`; validation-test rank correlation daily `−0.151`, weekly `−0.166`.
- Weekly horizon steps 1–4: selected prediction mean `3.395/3.391/3.387/3.383`, actual mean `3.134/3.159/2.378/1.951`, selected bias `+0.261/+0.232/+1.009/+1.432`.
- Evidence artifact root: `C:\Users\user\AppData\Local\Temp\opencode\mf04_phase36_post_audit_20261219\backtesting_results\phase36`; raw dataset `ai-service/data/olist_dataset_final.csv`; full caveats and metric details in `docs/mf04-3-forecast-performance-analysis.md`.
