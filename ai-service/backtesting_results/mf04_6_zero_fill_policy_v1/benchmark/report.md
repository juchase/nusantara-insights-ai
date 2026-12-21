# MF04.6 — Policy A/B Zero-Fill Benchmark Report

- Generated (UTC): `2026-12-19T20:13:34.088858Z`
- Output directory: `C:\skripsi\worktrees\main\ai-service\backtesting_results\mf04_6_zero_fill_policy_v1\benchmark`
- Policy A: `ZERO_FILL_THROUGH_CUTOFF`
- Policy B: `EXCLUDE_TRAILING_ZERO_PERIODS`
- Policy A/B benchmark executed: **YES**
- Production changes / DB access: **NO**
- Policy winner claimed: **NO** (descriptive paired results only)

## Frozen Universe and Folds

- Products: `40`
- Fold counts: `{"daily": 423, "weekly": 94}`
- Total folds: `517`
- Primary origins rows: `1034`
- Primary prediction rows: `6674`
- Failures: `0`

## Primary Aggregate Metrics

| frequency | policy | expected_origins | successful_origins | failed_origins | products_with_predictions | n_observations | mae | rmse | wape | bias | zero_forecast_rate | actual_zero_rate | all_zero_horizon_rate | forecast_all_zero_horizon_rate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| daily | ZERO_FILL_THROUGH_CUTOFF | 423 | 423 | 0 | 40 | 2961 | 0.674126 | 1.127818 | 128.946150 | 0.053194 | 0.387707 | 0.674434 | 0.189125 | 0.387707 |
| daily | EXCLUDE_TRAILING_ZERO_PERIODS | 423 | 423 | 0 | 40 | 2961 | 0.955133 | 1.280219 | 182.696987 | 0.545319 | 0.000000 | 0.674434 | 0.189125 | 0.000000 |
| weekly | ZERO_FILL_THROUGH_CUTOFF | 94 | 94 | 0 | 40 | 376 | 2.693447 | 5.047834 | 70.969591 | -0.102646 | 0.095745 | 0.151596 | 0.042553 | 0.095745 |
| weekly | EXCLUDE_TRAILING_ZERO_PERIODS | 94 | 94 | 0 | 40 | 376 | 2.732760 | 5.062037 | 72.005458 | 0.274193 | 0.000000 | 0.151596 | 0.042553 | 0.000000 |

## Separate MAE-First Sensitivity Aggregate

| frequency | policy | expected_origins | successful_origins | failed_origins | products_with_predictions | n_observations | mae | rmse | wape | bias | zero_forecast_rate | actual_zero_rate | all_zero_horizon_rate | forecast_all_zero_horizon_rate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| daily | ZERO_FILL_THROUGH_CUTOFF | 423 | 423 | 0 | None | 2961 | 0.674126 | 1.127818 | 128.946150 | 0.053194 | 0.387707 | 0.674434 | 0.189125 | 0.000000 |
| daily | EXCLUDE_TRAILING_ZERO_PERIODS | 423 | 423 | 0 | None | 2961 | 0.955133 | 1.280219 | 182.696987 | 0.545319 | 0.000000 | 0.674434 | 0.189125 | 0.000000 |
| weekly | ZERO_FILL_THROUGH_CUTOFF | 94 | 94 | 0 | None | 376 | 2.693447 | 5.047834 | 70.969591 | -0.102646 | 0.095745 | 0.151596 | 0.042553 | 0.000000 |
| weekly | EXCLUDE_TRAILING_ZERO_PERIODS | 94 | 94 | 0 | None | 376 | 2.732760 | 5.062037 | 72.005458 | 0.274193 | 0.000000 | 0.151596 | 0.042553 | 0.000000 |

## Failures

- Failure rows: `0`

## Limitations

- Benchmark uses per-product validation rolling-origin folds only; final 20% chronological test holdout is not used for training, model selection, or evaluation.
- Per-origin models are selected using internal last-two-complete-horizon walk-forward validation from the policy-specific training history only.
- Candidate set is fixed to eight production base models; seasonal/ARIMA extensions are excluded for tractability.
- No policy winner is claimed automatically; inspect paired results and limitations before interpretation.
