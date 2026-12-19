# MF-04.4 Phase 0 — Baseline Freeze & Experiment Harness Report

**Status:** Phase 0 completed — design baseline frozen; no `robust_v2` selection implementation.
**Branch / HEAD:** `main` / `36cd655cf69f3c73bf28d8859aa400cc7b28def6` (`36cd655c`).

---

## 1. Git State Before / After

### Before Phase 0

Branch `main` at `36cd655cf69f3c73bf28d8859aa400cc7b28def6`; `git diff --name-only` and `git diff --cached --name-only` empty. Existing untracked files:

- `ai-service/database-usage-audit.txt`
- `ai-service/database-usage-production.txt`
- `docs/mf04-3-forecast-performance-analysis.md`
- `docs/mf04-4-forecast-selection-design.md`
- `mf02-function-definitions.txt`
- `mf02-functions-install.sql`
- `public_functions.csv`
- `public_functions_acl.csv`
- `script/provision-mf02-test-role.local.sql`
- `script/provision-mf02-test-role.local.sql.bak`

### After Phase 0

All pre-existing untracked files preserved. New untracked Phase 0 files:

- `ai-service/tests/fixtures/mf04_4_phase0_validation_histories.json`
- `ai-service/tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py`
- `ai-service/app/tests/test_mf04_4_phase0_legacy_production_golden.py`
- `ai-service/tests/backtesting/test_mf04_4_phase0_harness.py`
- `ai-service/scripts/mf04_4_phase0_validation_harness.py`
- `ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json`
- `docs/mf04-4-phase0-baseline-report.md` (this report)

Tracked diff remains empty; staged diff remains empty. No commit or push performed.

---

## 2. Files Changed

### Added test/fixture files
- `ai-service/tests/fixtures/mf04_4_phase0_validation_histories.json` — deterministic synthetic train/validation-only fixture for daily and weekly frequencies; contains no test split and no Olist data.
- `ai-service/tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py` — `legacy_phase36` offline golden suite (10 tests).
- `ai-service/app/tests/test_mf04_4_phase0_legacy_production_golden.py` — `legacy_production` golden suite (17 tests), separate from Phase 36.
- `ai-service/tests/backtesting/test_mf04_4_phase0_harness.py` — fixture/provenance/safety tests for validation harness (4 tests).

### Added harness and versioned baseline artifact
- `ai-service/scripts/mf04_4_phase0_validation_harness.py` — validation-only comparator harness and provenance writer.
- `ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json` — versioned baseline output containing provenance, candidate configuration, comparator results, production parity snapshots, and test results.

### Added documentation
- `docs/mf04-4-phase0-baseline-report.md` — this Phase 0 report.

### Production code / artifacts
No tracked application, forecasting, model, database, schema, migration, API, configuration, static registry, or historical Phase 36 artifact files were modified.

---

## 3. Baseline Inventory

### 3.1 Offline Phase 36 validation selection (current measured behavior)

- Entry/config: `ai-service/scripts/run_phase36_validation.py:48-139`.
  - **Daily:** horizon `7`, minimum training size `28`, 11 candidates in order: `naive, sma, wma, ses, holt, holt_winters_7, prophet, sarima_7, croston, sba, tsb`.
  - **Weekly:** horizon `4`, minimum training size `12`, 10 candidates in order: `naive, sma, wma, ses, holt, prophet, arima, croston, sba, tsb`.
- Split: `app/services/backtesting/temporal_split.py:73-121` splits chronologically on shared unique dates with 60/20/20 train/validation/test ratios.
- Validation protocol: `run_phase36_validation.py:150-450`; `holdout_backtest_engine.py:154-250` uses expanding-window rolling-origin evaluation with `step_size = horizon` and strict pre-origin history update.
- Complete-coverage eligibility: `run_phase36_validation.py:282-309`; a model is eligible only if every expected fold succeeds and every expected observation/date is predicted. Failed models (e.g., SARIMA failures) remain in execution metrics with `eligible_for_selection=False` but excluded from selection.
- Selection: `app/services/backtesting/validation_selection.py:20-60,68-76,158-195` calculates per-product metrics and ranks **MAE → RMSE → WAPE → model name**. Naive fallback: if best non-Naive MAE `>=` Naive MAE, select Naive with `selection_reason="naive_baseline_fallback"` and `fallback_applied=True`. If Naive is best directly, `best_validation_mae` with `fallback_applied=False`. Missing Naive gives `selected_model=None`, `selection_reason="naive_unavailable"`.
- Output selection schema: `product_id, frequency, selected_model, selection_reason, fallback_applied, validation_mae, validation_rmse, validation_wape, n_predictions`.
- This mode is **offline Phase 36 compatibility only**; not production default.

### 3.2 Current production adaptive selection (`legacy_production` behavior)

- Candidate registry: `app/services/forecasting_v2/adaptive_selection/validation.py:41-48`.
  - Base list (order): `naive, sma, wma, ses, holt, croston, sba, tsb`.
  - Daily `n_points >= 35`: append `holt_winters_7`, `sarima_7`.
  - Any frequency `n_points >= 50`: append `arima`.
  - Prophet is never included in the production adaptive candidate list.
- Minimum history/folds: `validation.py:12-13`; `MIN_TRAIN_POINTS = {"D": 21, "W": 8}`, `MIN_VALIDATION_FOLDS = 2`; required history `D=35` / `W=16` points.
- Validation window: `validation.py:52-96`; evaluates only the **last two complete horizons** of available history (`first_validation_start = len(values) - folds * horizon`).
- Metric ordering: `validation.py:99-137`; sorts **WAPE (if defined) → MAE → RMSE → model name**; when all WAPE are undefined, sorts **MAE → RMSE → model name** with reason `wape_undefined_selected_by_mae_then_rmse`; when finite WAPE exists, reason `lowest_walk_forward_wape_then_mae_rmse`.
- Insufficient history/all failure: `evaluator.py` returns selected `naive` with `evaluation_status="insufficient_data"` or `"failed"` (`selection_reason` starts `insufficient_history:` or `all_candidate_models_failed`), no metrics/predictions/folds. Runtime selected-model failure falls back to Naive in `forecast_engine.py` (`model_used="naive"`, `strategy="runtime_fallback"`, `fallback_used=True`).
- Daily static registry: `model_registry.py` loads `ai-service/app/services/forecasting_v2/model_selection/daily_validation_selection.csv` (35 rows; counts `naive 11, sma 9, wma 7, sba 4, sarima_7 1, tsb 1, holt_winters_7 1, ses 1`). Present product uses static source of truth persisted as `strategy="static_registry"`, `evaluationVersion="static-registry-v1"`.
- Weekly static registry: disabled by `WEEKLY_REGISTRY_ISO_WEEK_COMPATIBLE = False`; weekly uses adaptive selection (`selection_service._get_static_selection("...", "W")` returns `None`).
- Persistence/currentness: `selection_service.py`:
  - `ForecastModelSelection` upsert stores selected model/reason, validation metrics, `n_predictions`, status, evaluation version, `dataPoints`, `dataVersion`, `strategy`, `evaluatedAt`, `updatedAt`; reload reconstructs `SelectionResolution`.
  - `_data_fingerprint(history, dates=None)` hashes prepared history values and optional dates.
  - `_should_reevaluate(saved, current_points, current_fingerprint)`: strategy/version mismatch triggers reevaluation; non-null saved fingerprint mismatch triggers reevaluation; age expiry `RE_EVALUATION_DAYS=30`; data growth threshold `max(8, int(previous_points * 0.20))`; legacy `dataVersion=None` remains compatible with existing age/growth logic.
- Constants: `ADAPTIVE_EVALUATION_VERSION="adaptive-iso-week-v2"`, `STATIC_REGISTRY_EVALUATION_VERSION="static-registry-v1"`; horizons `D=7`, `W=4`.
- This mode is the **production default during transition**; Phase 0 preserved it unchanged.

### 3.3 Known architectural differences confirmed by audit

| Area | `legacy_phase36` offline | `legacy_production` current production |
|---|---|---|
| Candidate list | Daily 11 / weekly 10 incl. Prophet | Base 8 + conditional daily Holt-Winters/SARIMA_7 + conditional ARIMA; no Prophet adaptive |
| Validation folds | Dedicated validation split, all validation folds, complete coverage | Last two complete horizons of current history |
| Selection order | MAE → RMSE → WAPE → model name | WAPE → MAE → RMSE → model name |
| Naive fallback | Strict non-Naive MAE improvement gate; tie/fallback | Naive candidate; explicit fallback on insufficient/all failure; no margin gate |
| Static registry | Offline decision-lock output only | Daily static CSV source of truth; weekly static disabled |
| Evaluation version | Phase 36 artifact schema | `adaptive-iso-week-v2` / `static-registry-v1` |

These differing behaviors are intentionally tested in separate golden suites; no attempt was made to make one legacy mode imitate the other.

---

## 4. Golden Tests: Phase 36 (`legacy_phase36`)

File: `ai-service/tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py`
Command: `python -m pytest -q tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py`
Result: **10 passed**.

Coverage:
- Exact daily 11 / weekly 10 candidate lists, ordering, horizons (7/4), and minimum training sizes (28/12).
- Selection output schema and exact metric values via `select_validation_models` / `evaluate_forecast`.
- Metric ordering and Naive fallback cases: model-name tie-break, RMSE/WAPE ordering, non-Naive tie against Naive (`naive_baseline_fallback`, `fallback_applied=True`), Naive already best (`best_validation_mae`, fallback false), Naive unavailable.
- Expanding rolling-origin validation on deterministic fixture: two folds, train sizes `[28, 35]`, step 7, complete 14 prediction dates for a working model, failure isolation for a failing model.
- Full `run_frequency` integration (daily and weekly) using deterministic injected forecasters, with `OUTPUT_DIR` redirected to pytest `tmp_path` (never `backtesting_results/phase36`).
  - Verifies output selection schema, skipped empty, metadata horizon/min_train/expected models, selected models/reasons/metrics, all output files.
  - Daily SARIMA failure exclusion: `sarima_7` on `P2` has `successful_folds=0`, `failed_folds=1`, `prediction_observations=0`, `eligible_for_selection=False`; excluded from selection metrics.
- Fixture loaded from `tests/fixtures/mf04_4_phase0_validation_histories.json`; no historical Phase 36 directory read as test input or output.

No discrepancy between expected legacy Phase 36 behavior and tests was found.

---

## 5. Golden Tests: Production (`legacy_production`)

File: `ai-service/app/tests/test_mf04_4_phase0_legacy_production_golden.py`
Command: `python -m pytest -q app/tests/test_mf04_4_phase0_legacy_production_golden.py`
Result: **17 passed**.

Coverage:
- Candidate registry exact lists/order and threshold behavior:
  - `D:34` base 8; `D:35`/`D:49` add `holt_winters_7, sarima_7`; `D:50` add `arima`.
  - `W:49` base 8; `W:50` base 8 + `arima`.
  - `prophet` absent at all tested lengths/frequencies; weekly never adds Holt-Winters/SARIMA_7.
- WAPE-first ordering with finite WAPE; tie checks through MAE, RMSE, model name; WAPE-undefined ordering by MAE then RMSE (reason `wape_undefined_selected_by_mae_then_rmse`); zero-actual total yields undefined WAPE.
- Last-two-complete-horizon validation: daily train lengths `[21, 28]` horizon 7; weekly `[8, 12]` horizon 4; folds=2, n_predictions=2*horizon.
- Insufficient history explicit naive fallback status/reason for daily<35 and weekly<16.
- All-candidate failure returns naive with `evaluation_status="failed"`, reason `all_candidate_models_failed`.
- Runtime model failure falls back to Naive with `strategy="runtime_fallback"`, `model_used="naive"`, preserved selected model/metrics.
- Daily static registry sample product (`06edb72f...`) returns `sma`, `best_validation_mae`, expected metrics/n=112; unknown daily product returns None; weekly static registry disabled flag and `_get_static_selection("...","W") is None` even if weekly lookup is patched to fail.
- Daily static `resolve_selection` persists `strategy="static_registry"`, `evaluationVersion="static-registry-v1"`, data fingerprint; reload semantics.
- Weekly disabled static uses adaptive persistence (`adaptive_selection`, `adaptive-iso-week-v2`) with fingerprint/dataPoints.
- Version constants and currentness policy exact values/stale combinations.
- Fingerprint values/dates sensitivity; age expiry at 30 days; growth threshold `max(8, 20%)` boundaries (`27` false, `28` true); legacy `dataVersion=None` compatibility; strategy/version mismatch reevaluation.
- Persistence/upsert/reload/currentness with fake persistence: first adaptive save, fresh matching reload skips reevaluation, changed history fingerprint triggers reevaluation/update; persistence failure raises and does not hide.

No discrepancy between expected current production behavior and tests was found.

---

## 6. Validation Harness

Script: `ai-service/scripts/mf04_4_phase0_validation_harness.py`
Fixture: `ai-service/tests/fixtures/mf04_4_phase0_validation_histories.json`
Fixture SHA-256: `6dae43aee5557b21ed4a8959dfaa21ffe7ee02c6e4eb7debd9e595061c975690`
Output: `ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json`

Harness design:
- Loads only the synthetic validation fixture containing `train` and `validation` histories for one daily product (`fixture-daily-a`) and one weekly product (`fixture-weekly-a`); fixture validation rejects any `test` key, overlapping train/validation, non-monotonic dates, horizon mismatch, or unexpected top-level/product keys.
- Never loads `data/olist_dataset_final.csv`, final Phase 36 test split, or historical `backtesting_results/phase36`; output path guard rejects any path inside `backtesting_results/phase36`.
- Runs three comparator sections:
  1. **Legacy Phase 36 offline protocol:** actual Phase 36 `CONFIGS` candidate models, `run_holdout_rolling_origin_backtest` on fixture train→validation (no test split), complete-coverage eligibility, `select_validation_models`.
     - Daily fixture selected `sarima_7` (`best_validation_mae`, MAE `0.865386`, n=14).
     - Weekly fixture selected `prophet` (`best_validation_mae`, MAE `1.101659`, n=8).
  2. **Legacy production adaptive behavior:** actual `run_adaptive_evaluation` on train+validation fixture values only (no test), actual candidate registry/thresholds, last-two-horizon walk-forward, WAPE-first ordering and Naive fallback logic.
     - Daily fixture (`n=42`) candidates base8 + `holt_winters_7, sarima_7`; selected `sarima_7`, reason `lowest_walk_forward_wape_then_mae_rmse`, MAE `0.865386`, WAPE `67.3078`, n=14, folds=2.
     - Weekly fixture (`n=20`) candidates base8 (no ARIMA until n≥50); selected `holt`, same reason, MAE `1.121941`, WAPE `69.0425`, n=8, folds=2.
  3. **Production parity fixtures:** snapshot candidate lists at `D/W` thresholds 34/35/49/50, horizons D7/W4, evaluation versions `adaptive-iso-week-v2`/`static-registry-v1`, weekly static flag `false`, and daily static registry sample (`06edb72f...` → `sma`).
- Writes only `provenance.json` under the version-separated output directory; no historical artifact write.
- Harness tests (`test_mf04_4_phase0_harness.py`): 4 passed — fixture contains only train/validation, output guard rejects Phase 36 path, parity snapshots match current registry/constants, provenance output schema/flags/candidate config/hash verified using stubbed comparators.

No `robust_v2` threshold was defined or tuned.

---

## 7. Test Commands and Results

All commands run from `ai-service` with `PYTHONPATH=.` and `AI_DATABASE_URL=postgresql://test:test@127.0.0.1:5432/nusantarainsight_ai_test` (no DB connection made by these tests).

| Command | Result |
|---|---|
| `python -m pytest -q tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py` | **10 passed in 7.84s** |
| `python -m pytest -q app/tests/test_mf04_4_phase0_legacy_production_golden.py` | **17 passed in 2.57s** |
| `python -m pytest -q tests/backtesting/test_mf04_4_phase0_harness.py` | **4 passed in 7.70s** |
| `python -m pytest -q tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py app/tests/test_mf04_4_phase0_legacy_production_golden.py tests/backtesting/test_mf04_4_phase0_harness.py` | **31 passed in 7.98s** |
| `python -m pytest -q tests/backtesting/test_validation_selection.py tests/backtesting/test_holdout_backtest_engine.py tests/backtesting/test_metrics_regression.py tests/backtesting/test_model_formula_regression.py app/tests/test_forecasting_robustness.py app/tests/test_selection_service.py app/tests/test_adaptive_validation.py tests/forecasting_v2/test_model_runner.py tests/forecasting_v2/test_policy.py tests/forecasting_v2/test_forecast_service.py tests/forecasting_v2/test_selection_service_registry.py` | **93 passed, 26 subtests passed, 3 warnings in 9.41s** |
| `python -m pytest -q app/tests/test_data_coverage_watermark.py app/tests/test_saved_forecast_context.py app/tests/test_weekly_periods.py app/tests/test_prediction_writer_compatibility.py` | **45 passed, 2 subtests passed in 2.75s** |

Warnings: existing pandas date-parsing UserWarning and statsmodels ConvergenceWarning; harness emits non-fatal `Prophet` plotly import notice and statsmodels ConvergenceWarning during actual fitted-model comparator runs. No test failures.

Harness execution command:

```text
python scripts/mf04_4_phase0_validation_harness.py --test-results-json C:\Users\user\AppData\Local\Temp\opencode\mf04_4_phase0_test_results.json
```

Output: `ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json`.

---

## 8. Provenance

Recorded in `ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json`:

- **Git:** branch `main`, commit `36cd655cf69f3c73bf28d8859aa400cc7b28def6`, dirty=`true` (uncommitted untracked Phase 0 files + existing untracked files).
- **Python:** `3.14.2` (Windows, `Windows-10-10.0.19045-SP0`), executable path `C:\Users\user\AppData\Local\Python\pythoncore-3.14-64\python.exe`.
- **Packages:** numpy `2.4.0`, pandas `2.3.3`, statsmodels `0.15.0`, prophet `1.6.0`, scipy `1.18.1`, pytest `9.2.0`; scikit-learn metadata unavailable (`null`, not used in these tests).
- **Inputs:** synthetic fixture path; fixture version `mf04-4-phase0-v1`; fixture SHA-256 `6dae43aee5557b21ed4a8959dfaa21ffe7ee02c6e4eb7debd9e595061c975690`; `dataset_used=false`, `dataset_sha256=null`; `random_seed=null` (deterministic fixture, no RNG); no final test split/DB access.
- **Command:** `python scripts/mf04_4_phase0_validation_harness.py --test-results-json ...` (full argv in JSON).
- **Candidate config:** Phase 36 daily 11 / weekly 10 configs; production candidate lists at fixture lengths; horizons and minimum points in JSON.
- **Output artifact path:** `ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json`.
- **Test results:** all six commands above with actual counts/exit code and warnings note embedded under `test_results`.
- **Flags:** `final_test_access=false`, `database_access=false`, `historical_phase36_artifacts_modified=false`.

---

## 9. Production Behavior Compatibility Evidence

- No production source file was changed: `git diff --name-only` empty; `git diff --cached --name-only` empty.
- Production selection modules, model_runner/model formulas, static daily registry CSV, constants, configuration, schema/migrations, and API contracts untouched.
- Separate `legacy_production` golden suite passed 17 tests covering candidate registry/thresholds, WAPE-first ordering, two-horizon validation, WAPE undefined, fallback/status, runtime fallback, daily static registry, weekly static disabled, evaluation versions, fingerprint/age/growth, persistence/reload/currentness.
- Existing relevant suites passed (93 tests + 26 subtests; 45 tests + 2 subtests including MF-04.2 watermark/saved context/weekly period compatibility).
- Historical Phase 36 artifacts were not written; new output is isolated under `mf04_4_phase0_baseline_v1`.

---

## 10. Remaining Gaps / Limitations

- `legacy_phase36` and `legacy_production` are now verified baseline behaviors/golden suites; Phase 0 does **not** implement explicit runtime policy-mode switches or canonical selector extraction. Production remains current behavior; `robust_v2` not implemented.
- Production golden tests use deterministic histories and fake persistence; no live PostgreSQL/Prisma persistence or HTTP API integration was exercised (database access intentionally avoided; no schema/DB change).
- Phase 36 integration test uses monkeypatched deterministic forecasters for full `run_frequency` orchestration; actual fitted model numeric parity is covered by existing model/formula tests and the validation harness comparator on synthetic fixture, not by historical artifact reproduction or full fitted 11-model fixture assertion.
- Harness uses synthetic validation-only fixture, not the Olist dataset or Phase 36 final test split; dataset hash is `null` by design, and synthetic fixture comparator results are baseline observations rather than golden test assertions. Actual model fitting can emit statsmodels/Prophet warnings.
- No final test evaluation was run (per constraint) and no `robust_v2` threshold/decision was selected.
- New Phase 0 files remain untracked for user review; no commit/push.

---

## 11. PASS / FAIL per Acceptance Criterion

| # | Acceptance criterion | Result | Evidence |
|---|---|---|---|
| 1 | Kedua legacy golden suites berjalan terpisah | **PASS** | `legacy_phase36` 10 passed; `legacy_production` 17 passed in separate files/commands; combined 31 passed |
| 2 | `legacy_phase36` behavior tereproduksi | **PASS** | Candidate lists, selection order/fallback, holdout expansion/coverage, SARIMA exclusion, output schema/metrics; no discrepancies found |
| 3 | `legacy_production` behavior tereproduksi | **PASS** | Candidate thresholds, no Prophet, last-two-horizon, WAPE-first/undefined, fallback/runtime fallback, static registry, constants, fingerprint/currentness/persistence tests passed |
| 4 | Tidak ada production selection behavior yang berubah | **PASS** | No tracked production code changed; existing suites 93+45 passed; separate production golden suite passed |
| 5 | Tidak ada historical artifact yang dimodifikasi | **PASS** | No tracked diff; test output redirected to `tmp_path`; harness output isolated to `mf04_4_phase0_baseline_v1`; provenance flag false |
| 6 | Tidak ada test-set tuning | **PASS** | Fixture has only train/validation, harness rejects/does not load test/artifacts; no final test access; flags false in provenance |
| 7 | Baseline provenance tersedia | **PASS** | Versioned `provenance.json` with SHA, packages, fixture hash, command, candidate config, horizons, output path, test results, flags |
| 8 | Test results dan limitations dilaporkan secara eksplisit | **PASS** | Sections 7, 10, 11 of this report and `test_results`/limitations in provenance/report |
