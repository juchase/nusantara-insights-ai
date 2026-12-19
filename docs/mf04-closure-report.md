# MF04 Closure Report — Phase 3/4 Review Applied; Final Closure Decision

**Status:** Phase 3 documentation finalization complete; Phase 4 independent closure report review **APPROVED WITH NOTES** and minimal clarifications applied; MF04.1–MF04.4 **CLOSED WITH ACCEPTED LIMITATIONS** as recorded in Section 8 (decision date 2026-12-19).
**Scope:** Documentation audit and closure summary for MF04.1–MF04.4. This document does not authorize rollout, threshold changes, production migration, or rerunning final evaluation.
**Repository:** `C:/skripsi/worktrees/main`, branch `main`, HEAD `36cd655cf69f3c73bf28d8859aa400cc7b28def6` at review time.
**Date:** 2026-12-19.

> **Non-negotiable decisions:** Production forecasting default remains `legacy_production`; `robust_v2` remains evaluation/shadow-only and is not a production default; shadow mode is OFF by default; the MF04.4 Phase 5 final decision remains `INSUFFICIENT_EVIDENCE`; no rollout or automatic rollout is authorized. The frozen final evaluation must not be rerun or used for tuning, calibration, threshold selection, or policy changes.

---

## 1. Documentation Inventory

### Existing MF04 documentation

| File | Role | Audit assessment |
|---|---|---|
| `docs/mf04-2-data-coverage-watermark.md` | MF04.2 implementation report and test record | **Valid as historical Phase 2 report.** Covers watermark storage, upload validation/provenance/retry, daily/weekly preprocessing, saved context, fingerprint, and API/UI changes. Test counts in the report belong to that execution and are not claimed as current regression totals. |
| `docs/mf04-3-forecast-performance-analysis.md` | MF04.3 historical Phase 36 analysis | **Valid as historical analysis.** Separates measured facts/hypotheses, documents post-audit versus old tracked artifacts, and does not change production selector. |
| `docs/mf04-4-forecast-selection-design.md` | Approved design basis for MF04.4 | **Historical design document; do not treat every proposed phase as implemented.** It describes a future rollout phase and unselected thresholds; implementation reality is shadow-only/opt-in, no rollout, and no approved thresholds. Keep unchanged as design basis. |
| `docs/mf04-4-phase0-baseline-report.md` | Phase 0 baseline freeze and harness report | **Valid historical report.** Statements such as “no final test evaluation was run” described Phase 0 and were later superseded by Phase 5. |
| `docs/mf04-4-phase4-shadow-rollback.md` | Phase 4 shadow/rollback runbook | **Current operational documentation for shadow**: default OFF, enable/disable/rollback via environment variables, no migration required, observability fields, and limitation that shadow ON is synchronous. |
| `docs/mf04-closure-report.md` | This closure report | New Phase 3 documentation; Phase 4 review verdict APPROVED WITH NOTES and minimal clarifications applied; final MF04 closure decision recorded in Section 8 (CLOSED WITH ACCEPTED LIMITATIONS; 2026-12-19). |

### Existing MF04 artifacts/supporting evidence (not under `docs/`)

- `ai-service/backtesting_results/mf04_4_phase0_baseline_v1/provenance.json` — Phase 0 validation-only baseline.
- `ai-service/backtesting_results/mf04_4_phase3_validation_v1/validation_results.json` — Phase 3 versioned offline validation comparison.
- `ai-service/backtesting_results/mf04_4_phase5_final_v1/freeze_manifest.json` — frozen policy/source/config/data metadata.
- `ai-service/backtesting_results/mf04_4_phase5_final_v1/final_evaluation_results.json` — Phase 5 final evaluation results.
- `ai-service/backtesting_results/mf04_4_phase5_final_v1/final_comparison_report.md` — Phase 5 report rendered from final results.
- `ai-service/backtesting_results/mf04_4_phase5_final_v1/provenance.json` — Phase 5 provenance.
- `ai-service/backtesting_results/mf04_4_phase5_final_v1/integrity_report.json` — Phase 5 integrity audit (`VALID`).
- `ai-service/tests/fixtures/mf04_4_phase0_validation_histories.json` — validation-only synthetic fixture.
- `ai-service/scripts/mf04_4_phase0_validation_harness.py` — Phase 0 harness.
- `ai-service/scripts/mf04_4_phase3_validation_runner.py` — Phase 3 versioned validation runner.
- `ai-service/scripts/mf04_4_phase5_final_evaluation.py` — Phase 5 freeze/evaluate/audit runner.

### Missing or incomplete documentation

- **No standalone MF04.1 implementation/contract report** was found. MF04.1 is evidenced by Prisma schema/migrations (`20261204124000_mf04_prediction_frequency_enum`, `20261207120000_mf04_forecast_generation_contract`), forecast persistence/selection-view code, and tests, but its scope is not documented as clearly as MF04.2–MF04.4.
- No separate narrative docs exist for Phase 1–3/Phase 5; their evidence is in tests and versioned artifacts (plus this closure summary). The Phase 5 report lives in its artifact directory.
- Historical docs contain old test counts and phase-specific conclusions; they remain valid as point-in-time records and should not be silently rewritten. This closure report records the reconciliation.

---

## 2. Implementation Map

### MF04.1 — Forecast frequency and generation contract foundation

- `prisma/schema.prisma`: `ForecastFrequency` (`D`, `W`), `Prediction.freq`, `ForecastModelSelection` (legacy fallback metadata), `ForecastGeneration`, `ForecastGenerationCounter`.
- Migrations:
  - `prisma/migrations/20261204124000_mf04_prediction_frequency_enum/migration.sql` — converts `Prediction.freq` to `ForecastFrequency`, installs unique `Prediction_product_freq_date_key`.
  - `prisma/migrations/20261207120000_mf04_forecast_generation_contract/migration.sql` — generation identity/counter/immutability triggers and nullable prediction provenance columns.
- Runtime persistence: `ai-service/app/services/forecasting_v2/prediction_repository.py` (`save_predictions` writes `Prediction.freq`), `prediction_lock.py` (advisory generation lock).
- API/UI selection metadata: `lib/forecast-selection-view.mjs`, `lib/forecast-reliability.ts`; supports generation snapshot when `forecastGenerationId` is present and falls back to `ForecastModelSelection` when it is `NULL`.
- **Known limitation:** direct `/forecast/v2` / `run_forecast_v2` does not create a `ForecastGeneration` row; `Prediction.forecastGenerationId` and related provenance fields remain `NULL` on the direct path. The DB constraint explicitly allows all provenance fields `NULL`. The generation producer for the intended future runtime stage is not present in this repository.

### MF04.2 — Data coverage watermark

- Upload/validation: `app/api/upload-dataset/route.ts`, `lib/sales-upload-validation.mjs`.
- Storage: `Dataset.dataThroughDate` in `prisma/schema.prisma` and `prisma/migrations/20261219000000_add_dataset_data_through_date/migration.sql`.
- Preprocessing/history: `prediction_repository.get_daily_sales_history` → `prepare_daily_history` (watermark zero-fill); `aggregate_weekly_history` ISO Monday–Sunday with partial-edge-week default unchanged.
- Production flow: `forecast_service.run_forecast_v2` reads `Dataset.dataThroughDate`, passes it to daily history, and passes `dates=history["ds"]` into `resolve_selection`; `selection_service._data_fingerprint` includes dates so watermark zero-fill changes `dataVersion`.
- Saved context/API/UI: `saved_forecast_context.py` uses the same watermark; predictions/datasets routes and dashboard upload/forecast/dashboard consume additive `lastTransactionDate`/`dataThroughDate` metadata while retaining `lastActualDate`.
- `backtesting/preprocessing.py` accepts optional watermark for validation/backtesting callers; historical Phase 36 artifacts remain unchanged and were evaluated without watermark.

### MF04.3 — Historical forecasting evaluation

- Primary analysis: `docs/mf04-3-forecast-performance-analysis.md`.
- Preserves the frozen Phase 36 final-test evidence distinction (post-audit versus old tracked artifact); analysis-only, not a production runtime dependency.
- No production selector or formula changes were introduced by MF04.3; historical Phase 36 artifacts and Phase 0 baseline remain untouched.

### MF04.4 — Canonical selection, safeguards, validation, shadow, final evaluation

- Canonical pure selector: `ai-service/app/services/forecasting_v2/adaptive_selection/selection_core.py`.
- Production adapter: `adaptive_selection/validation.py` delegates candidate registry/folds/metrics/legacy production ranking to the canonical core; `adaptive_selection/selection_service.py` preserves `legacy_production` static daily registry and adaptive weekly behavior.
- Offline Phase 36 adapter: `backtesting/validation_selection.py` delegates Phase 36 ranking/fallback to `select_phase36_candidate`.
- Policy versions: `selection_policy.py` (`adaptive-iso-week-v2`, `static-registry-v1`, `robust-v2`); `PRODUCTION_DEFAULT_POLICY_MODE == "legacy_production"`.
- Phase 2 safeguards: SBA eligibility, bias diagnostics, fold stability, deterministic Naive fallback, explicit `insufficient_evidence` when thresholds/evidence are absent; `RobustV2PolicyConfig` thresholds default to `None`.
- Phase 3 validation runner/artifact: `scripts/mf04_4_phase3_validation_runner.py`, `backtesting_results/mf04_4_phase3_validation_v1/validation_results.json`.
- Phase 4 shadow/rollback: `adaptive_selection/shadow_evaluation.py`, invoked from `forecast_service.run_forecast_v2` after `db.commit()` in an exception-isolated block; environment opt-in (`FORECASTING_V2_ROBUST_V2_SHADOW_ENABLED`) defaults OFF; logs only, no production persistence/response changes; runbook `docs/mf04-4-phase4-shadow-rollback.md`.
- Phase 5 final independent evaluation: `scripts/mf04_4_phase5_final_evaluation.py` and `backtesting_results/mf04_4_phase5_final_v1/`; frozen config has all robust thresholds/evidence `None`, so `robust_v2` reported `insufficient_evidence` and Naive fallback for every eligible product. Final decision: `INSUFFICIENT_EVIDENCE`; no rollout authorized.

---

## 3. Final Policy and Safety Decisions

- **Production selector/default:** `legacy_production` only; `PRODUCTION_DEFAULT_POLICY_MODE == "legacy_production"`.
- **`robust_v2`:** evaluation/shadow-only, opt-in; never production default; no rollout authorized.
- **Shadow default:** OFF (`shadow_flag_state({}) == (False, "shadow_disabled_default")`); enable/disable via documented environment flags; disabling requires no database migration or artifact change.
- **Safeguards:** `robust_v2` thresholds/evidence remain unset (`None`) until a separately approved validation-only calibration package exists; `insufficient_evidence` is preserved rather than fabricating thresholds.
- **Phase 5 final evaluation:** completed as a frozen evaluation with `VALID` integrity audit and decision `INSUFFICIENT_EVIDENCE`; final test results must not be reused for tuning, threshold selection, calibration, or policy changes. The Phase 5 runner/artifacts must not be rerun/altered for policy iteration.
- **Formulas/registry/persistence/API:** no production formula, model parameter, eligibility threshold, fallback policy, model registry, API contract, or persistence behavior was changed during closure/review work.
- **Schema/migration clarification:** schema and migration MF04 did change during the earlier MF04 implementation (notably MF04.1 and MF04.2). No schema or migration was changed during Phase 1–4 closure/review work.

---

## 4. Validation Evidence

### Explicit validation status summary

| Validation item | Status | Evidence scope |
|---|---|---|
| Phase 1 Integration Audit | **PASS** | Repository-level audit of MF04.1–MF04.4 |
| Phase 2 non-database regression | **PASS** | **398 tests + 43 subtests**, 0 FAIL, 0 SKIP, run in Codex Phase 2 session |
| PostgreSQL integration tests | **PASS — external prior execution reported by user: 22 passed** | Run previously by user; **not rerun in Codex Phase 2** |
| PostgreSQL integration rerun by Codex Phase 2 | **NOT RUN / BLOCKED** | `MF04_TEST_DATABASE_URL` not available in Codex Phase 2 process environment |
| Manual PostgreSQL schema smoke test | **NOT VERIFIED** | No separate Codex-executed schema smoke evidence; integration tests are distinct external evidence |
| Live staging shadow ON and latency | **NOT VERIFIED** | Shadow default OFF and unit/mock isolation verified; live staging shadow ON/latency not executed |
| End-to-end production smoke test | **NOT RUN** | No live upload → watermark → forecast → persistence → API smoke test executed in Codex Phase 2 |
| Phase 5 final artifact integrity | **VALID** | Read-only verification of `integrity_report.json` and artifact hashes |

### Phase 1 — Integration audit (recorded outcome: PASS repository-level)

- Mapped MF04.1–MF04.4 and inspected production/watermark/shadow/data/API flows.
- Codex-session read-only audit tests recorded: **107 Python tests + 9 subtests passed**, **43 Node tests passed**.
- Finding recorded: no proven integration blocker; caveats were MF04.1 `ForecastGeneration` runtime producer absence/direct-path nullable provenance and DB runtime verification.

### Phase 2 — Production regression and smoke validation

**Codex-session non-database regression (rerun):**

| Suite | Result |
|---|---|
| Python suite A — selector, safeguards, shadow, backtesting, legacy production | **140 passed, 7 subtests passed, 3 warnings** |
| Python suite B — production forecasting, watermark, selection, persistence, daily/weekly | **158 passed, 36 subtests passed, 6 warnings** |
| Node suite — upload/watermark, migration contract, forecast API/UI/selection view | **100 passed** |
| **Total non-database regression** | **398 tests and 43 subtests PASS, 0 FAIL, 0 SKIP** |

Warnings were existing non-fatal statsmodels/pandas/numpy warnings; no failures.

**PostgreSQL integration evidence (external prior execution reported by user; not rerun in the Phase 2 Codex session):**

- `test_prediction_frequency_migration_postgres.py`, `test_prediction_generation_lock_postgres.py`, `test_repository_postgres.py`: **22 passed** in the reported execution.
- Test infrastructure fix already present in working tree: `test_prediction_frequency_migration_postgres.py` restores session-level `search_path` in `finally` using `set_config(..., false)` and includes `test_apply_migration_restores_initial_search_path`.
- Limitation: during the Phase 2 Codex validation session `MF04_TEST_DATABASE_URL` was not available in the Codex process environment and `.env` was not used; therefore these PostgreSQL tests were **not independently rerun** in that session. PostgreSQL target was reported as `127.0.0.1:5433`, database `nusantarainsight_ai_mf04_pgtest_01`, user `nusantara_mf04_pgtest`.

### Phase 5 artifact integrity

- `ai-service/backtesting_results/mf04_4_phase5_final_v1/integrity_report.json`: `evaluation_status=VALID`, `all_checks_passed=true`, `decision_category=INSUFFICIENT_EVIDENCE`.
- Artifact hashes remained unchanged through audit/closure validation:
  - `freeze_manifest.json` — `26880ebdd3db0d13e2afc7942f1cda12221eaeb96660b6d8f365ab231be8bbc4`
  - `final_evaluation_results.json` — `32af270860378ec9d3cd211e1ec05885c4791619ea3c1867c605cc3494866829`
  - `final_comparison_report.md` — `eeacdc32a4589c6b83984efd4c40848c275d4bea12ec2b897b8b38e65407d330`
  - `provenance.json` — `ff49fe3c502550ae782b9856da50b0d75652359cae521f7999beade1c8551f66`
  - `integrity_report.json` — `d4217ff1d8047f104e94468aaa2e4d9c189a30036cffe26423a6116cfff50474`

---

## 5. Working Tree Status

Status at the last closure review check (no closure step staged, committed, pushed, reset, cleaned, or deleted files):

- **Branch:** `main`
- **HEAD:** `36cd655cf69f3c73bf28d8859aa400cc7b28def6`
- **Tracked modified files (5):**
  - `ai-service/app/services/backtesting/validation_selection.py`
  - `ai-service/app/services/forecasting_v2/adaptive_selection/validation.py`
  - `ai-service/app/services/forecasting_v2/forecast_service.py`
  - `ai-service/app/services/forecasting_v2/selection_policy.py`
  - `ai-service/tests/forecasting_v2/integration/test_prediction_frequency_migration_postgres.py`
- **Untracked files/artifacts:** retained in the working tree, including Phase 0–5 support files/artifacts, `docs/mf04-closure-report.md`, and pre-existing untracked audit files.
- **Staged changes:** empty at the last check.
- **Closure/review operations:** no commit, push, reset, clean, delete, or Phase 5 artifact regeneration occurred during closure review.

---

## 6. Remaining Limitations and Risks

1. **`ForecastGeneration` runtime producer gap:** `Prediction.forecastGenerationId` and related provenance fields are nullable and remain `NULL` for direct `/forecast/v2`; generation snapshots are supported by UI/reliability fallback only when a generation row exists. Decide separately whether a future runtime producer is required; do not infer production behavior change from DB contract alone.
2. **PostgreSQL integration external evidence:** 22-pass PostgreSQL integration result was reported from a prior execution; it was not rerun in the Phase 2 Codex session due unavailable test URL in the process environment. Preserve this distinction in closure sign-off.
3. **Shadow ON staging verification:** Shadow default OFF and unit/mock isolation are verified; shadow ON against an isolated staging environment (including latency measurement and end-to-end response/persistence observation) was not independently verified. Do not enable shadow in production.
4. **MF04.1 documentation traceability:** No standalone MF04.1 documentation report exists; contract details are derived from schema/migrations/tests and this closure summary. If formal audit traceability requires it, add a separate MF04.1 contract note later without rewriting historical docs.
5. **Final-test independence limitation:** Phase 36 final test artifacts existed and were analyzed in MF04.3; Phase 5 records limited independence. No test-based tuning or threshold selection was performed in closure, and the final evaluation must not be rerun for tuning.
6. **Historical docs remain point-in-time:** Old phase reports retain old test counts/status statements (for example Phase 0 “no final evaluation yet”). Do not modify historical docs retroactively; use this closure report for reconciliation.
7. **Manual schema smoke / live end-to-end smoke evidence:** Manual PostgreSQL schema smoke test is NOT VERIFIED and end-to-end production smoke test is NOT RUN in the Codex Phase 2 session; do not treat external PostgreSQL integration evidence as covering those unexecuted checks.
8. **Working tree remains uncommitted:** tracked modifications and untracked files/artifacts remain; any review/commit decision is separate from this documentation finalization and must not reset/clean artifacts.

---

## 7. Closure Recommendation

- **Phase 3 (this report):** Documentation finalization complete; Phase 4 independent review verdict was **APPROVED WITH NOTES**, and the minimal clarifications from that review have been applied. The final MF04 closure decision is recorded in Section 8.
- **Production status:** `legacy_production` remains production default; `robust_v2` evaluation/shadow-only; shadow default OFF; Phase 5 decision `INSUFFICIENT_EVIDENCE`; no rollout authorized.
- **Final evaluation:** Phase 5 final evaluation must not be rerun, tuned, calibrated, or used for threshold selection. No production code, schema/migration, final evaluation artifact, or historical artifact was changed during this closure documentation revision.

---

## 8. Final Closure Decision

- **Scope:** MF04.1–MF04.4.
- **Decision:** **CLOSED WITH ACCEPTED LIMITATIONS**.
- **Decision date:** 2026-12-19.
- **Production default:** `legacy_production` (unchanged).
- **`robust_v2`:** evaluation/shadow-only; no rollout authorization (`rollout_authorized=false`).
- **Shadow:** OFF by default; no production shadow activation.
- **Phase 5 final decision:** `INSUFFICIENT_EVIDENCE`; the frozen final evaluation must not be rerun for tuning, calibration, or threshold selection.
- **Basis:** Phase 1 Integration Audit PASS; Phase 2 non-database regression **398 tests + 43 subtests PASS**; PostgreSQL integration **22 passed** based on a prior execution reported by the user (not rerun in the Phase 2 Codex session); Phase 3 Documentation COMPLETE; Phase 4 Independent Review **APPROVED WITH NOTES**; closure report revised and all review notes applied.
- **Accepted residual limitations:**
  - `ForecastGeneration` runtime producer for the direct `/forecast/v2` path is not implemented; nullable `Prediction` provenance remains valid and UI falls back to `ForecastModelSelection`.
  - PostgreSQL integration result (22 passed) is external prior evidence, not a Phase 2 Codex rerun; manual PostgreSQL schema smoke test remains NOT VERIFIED and end-to-end production smoke remains NOT RUN in the Codex Phase 2 session.
  - Live staging shadow ON verification and latency measurement remain NOT VERIFIED; shadow remains OFF by default and is not enabled in production.
  - Final-test independence is limited because Phase 36 final-test artifacts existed and were analyzed in MF04.3; no test-based tuning or calibration was performed during closure.
  - Standalone MF04.1 documentation and working-tree commit decisions remain separate follow-up items; historical docs remain point-in-time records.
- **Future backlog (requires separate approval; not authorized by this closure):** validation-only calibration and any new evaluation for `robust_v2`; decision/implementation of a runtime `ForecastGeneration` producer if required; isolated staging shadow ON/latency and end-to-end production smoke validation; standalone MF04.1 contract documentation; review/commit decision for the uncommitted working tree.
- **Closure clarification:** `CLOSED WITH ACCEPTED LIMITATIONS` does **not** mean all residual limitations have been implemented or verified. It records acceptance of those documented limitations for closure; it does not authorize rollout, threshold selection, policy changes, or claiming unexecuted checks passed.

**Final status:** MF04.1–MF04.4 are closed with accepted limitations on 2026-12-19. Production remains on `legacy_production`; `robust_v2` remains evaluation/shadow-only with no rollout authorization; shadow remains OFF by default; Phase 5 remains `INSUFFICIENT_EVIDENCE`.
