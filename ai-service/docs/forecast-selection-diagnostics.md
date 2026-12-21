# Forecast selection diagnostics

Forecast V2 responses now expose audit-only candidate diagnostics when an adaptive evaluation is executed during the current request. The diagnostics do not participate in model ranking, the Naive fold-consistency guard, persistence decisions, forecast generation, or shadow evaluation.

## Response fields

- `selection_diagnostics_status`: `available` when this request performed adaptive evaluation; `cached` when a saved adaptive decision was reused without reevaluation; `not_applicable` for static-registry selection; `unavailable` when an adaptive evaluation ran but produced no candidate diagnostics.
- `selection_diagnostics`: one record per production candidate considered by that evaluation.
- `candidate_name`: candidate model identifier.
- `evaluation_status`: `success` or `failed`.
- `failure_reason`: exception class and bounded message for failed candidates.
- `pooled_mae`, `pooled_rmse`, `pooled_wape`, `n_predictions`: pooled validation metrics for successful candidates. WAPE can be null when its denominator is zero.
- `fold_mae`: MAE for each successful validation fold.
- `beats_naive_all_folds`: whether a non-Naive candidate strictly beat Naive in every comparable fold; null when comparison is unavailable.
- `rejection_reason`: why a candidate was not selected, or null for the selected candidate.

## Availability and retention

Diagnostics are returned only for a live adaptive evaluation. Static registry selections return `not_applicable`; cached adaptive selections return `cached`. Both have an empty diagnostics list because candidate-level diagnostics are not stored in `ForecastModelSelection`. If an adaptive evaluation runs but has no candidate diagnostics (for example, insufficient history), the status is `unavailable`. This is additive and does not require a database migration or change the existing persistence schema.

## Compatibility and policy boundary

The existing three-item `evaluate_candidates` unpacking contract is preserved. Candidate diagnostics are observational only. The production policy remains `legacy_production`; model candidates, ranking, validation folds, the Naive guard, fallback behavior, and evaluation version are unchanged.
