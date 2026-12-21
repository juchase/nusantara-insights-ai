# MF04.7 untracked documentation inventory

Audit basis: 16 uploaded Markdown patch notes. This inventory does not claim to audit unuploaded source files, test logs, MF04.6 experiment outputs, or current repository state.

| Uploaded file | Phase | Classification | Recommended handling |
|---|---|---|---|
| `README-MF04-7-2-4-EMPTY-ARRAY-FIX.md` | MF04.7.2.4 | Applied-fix note | Keep as historical patch record; merge its root cause and regression detail into canonical runtime documentation. |
| `README-MF04-7-2-6-PATCH.md` | MF04.7.2.6 | Runtime startup/readiness patch note | Keep as historical patch record; startup logging, readiness, rollback and process ownership belong in canonical runtime documentation. |
| `README-MF04-7-2-7-finalization-diagnostics.md` | MF04.7.2.7 | Follow-up patch note | Keep as historical patch record; it supersedes the unsafe success-path log rewrite behavior described in 7.2.6. |
| `README-MF04-7-2-DIAGNOSTICS-PATCH.md` | MF04.7.2.4 | Preparation diagnostics patch note | Keep as historical patch record; combine with the empty-array fix in the canonical preparation section. |
| `README-MF04-7-2-PATCH.md` | MF04.7.2 | Runtime safety patch note | Keep as historical patch record; contains fail-closed cleanup, exact DB guard and controlled shutdown rules. |
| `README-MF04-7-3-1-PATCH.md` | MF04.7.3.1–7.3.2 | Service connectivity test note | Keep as historical patch record; records opt-in loopback and internal-auth integration coverage. |
| `README-MF04-7-3-3-PATCH.md` | MF04.7.3.3 | Dataset integration test note | Keep as historical patch record; records upload lifecycle, stage creation and fixture cleanup boundaries. |
| `README-MF04-7-3-4-PATCH.md` | MF04.7.3.4 | Forecast integration test note | Keep as historical patch record; manual D/W forecast path; explicitly does not prove queued worker execution. |
| `README-MF04-7-3-5-DIAGNOSTIC.md` | MF04.7.3.5 | Diagnostic-only patch note | Historical diagnostic patch; not the final fix. Retain only as provenance or archive separately, do not treat as current implementation instructions. |
| `README-MF04-7-3-5-PATCH.md` | MF04.7.3.5 | Insight integration test note | Primary test-scope note for the final Insight integration test; read together with provisioning note. |
| `README-MF04-7-3-5-PROVISIONING.md` | MF04.7.3.5 | Disposable DB provisioning note | Keep as operational evidence/instructions; helper functions are restricted to the exact disposable DB target. |
| `README-MF04-7-3-6-DAILY-SALES-CONTEXT.md` | MF04.7.3.6 | Daily/weekly context availability fix | Keep as implementation history; preserve validated mapping provenance constraint. |
| `README-MF04-7-3-6-DASHBOARD-PATCH.md` | MF04.7.3.6 | Dashboard context race patch | Keep as implementation history; includes stated 42-test expectation, not proof of current full regression. |
| `README-MF04-7-3-6-GENERATE-BUTTON-LABEL.md` | MF04.7.3.6 | Earlier button-label patch | Superseded by GENERATION-BUTTON-FIX; retain only as historical note, not as current apply instruction. |
| `README-MF04-7-3-6-GENERATION-BUTTON-FIX.md` | MF04.7.3.6 | Follow-up button-label fix | Use as the current consolidated explanation of persisted-vs-synthetic context detection and both UI entry points. |
| `README-MF04-7-3-6-INSIGHT-RESPONSE-CONTRACT.md` | MF04.7.3.6 | Insight response contract fix | Keep as implementation history; response must expose persisted row id, frequency and mapping context. |

## Main overlaps / supersession

- **MF04.7.2:** the preparation diagnostics and empty-array notes are focused follow-ups; the 7.2.6 startup/readiness patch is further refined by 7.2.7. Keep the latest behavior as canonical and the earlier files as history.
- **MF04.7.3.5:** the upstream diagnostic note explicitly says diagnostic-only. The integration-test note and disposable provisioning note describe the later end-to-end test and its DB prerequisites.
- **MF04.7.3.6:** the earlier button-label patch is superseded by the later generation-button fix, which covers both Dashboard entry points and distinguishes synthetic from persisted contexts.
- **MF04.7.3.6 dashboard:** the dashboard context-race patch and daily SALES_ONLY availability fix address different issues; retain both in the consolidated explanation.

## Not supplied in this upload

The following requested work inputs are still missing, so MF04.6 archival/finalization cannot yet be completed:
- `docs/` contents and current README
- `experiments/` and `artifacts/` actual files
- `backtesting_results/mf04_6_zero_fill_policy_v1/` reports and metrics
- MF04.6 runner scripts and tests
- current `git status --short` and current source files for path/implementation verification

No files have been deleted, renamed in the user's repository, staged, committed, or pushed by this audit.
