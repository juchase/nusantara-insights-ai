# MF-04.4 Phase 4 — Production Shadow Evaluation & Rollback Runbook

**Status:** Implemented (Phase 4 only; production remains `legacy_production`).
**Scope:** Opt-in observation of `robust_v2` alongside `legacy_production`; no rollout, no threshold approval, no API/persistence/schema changes.

## Safety properties

- `legacy_production` remains the only production selector and default (`PRODUCTION_DEFAULT_POLICY_MODE` unchanged).
- Shadow evaluation is OFF by default.
- Shadow runs after production selection/persistence commit and is exception-isolated.
- Shadow results are only written to structured application logs; they never enter the API response, `ForecastModelSelection`, prediction persistence, cache, or production forecast output.
- Shadow uses the same prepared history, production candidate registry, horizon, and last two complete validation horizons as legacy production adaptive evaluation.
- Turning shadow off or making shadow fail does not affect production forecasts.
- No database migration or schema change is involved.

## Configuration

Shadow is controlled by two environment variables, read on every production forecast call:

| Variable | Default | Purpose |
|---|---|---|
| `FORECASTING_V2_ROBUST_V2_SHADOW_ENABLED` | unset / false | Explicit opt-in flag. Truthy values: `1`, `true`, `yes`, `on` (case-insensitive). All other values keep shadow OFF. |
| `FORECASTING_V2_ROBUST_V2_SHADOW_CONFIG_PATH` | unset | Optional path to a JSON file containing explicit `robust_v2` policy configs keyed by `D` and/or `W` (also accepts `daily`/`weekly`). If omitted, `RobustV2PolicyConfig` has all thresholds/evidence unset and shadow reports `insufficient_evidence`. |

Example config file (`robust_v2_shadow_config.json`):

```json
{
  "D": {
    "sba_min_history_observations": null,
    "sba_min_positive_demand_events": null,
    "sba_allowed_demand_patterns": null,
    "sba_min_complete_folds": null,
    "min_fold_improvement_fraction": null,
    "min_mean_relative_improvement": null,
    "max_positive_bias_relative_to_scale": null,
    "max_positive_bias_excess_vs_naive": null,
    "evidence": null
  },
  "W": {
    "sba_min_history_observations": null,
    "sba_min_positive_demand_events": null,
    "sba_allowed_demand_patterns": null,
    "sba_min_complete_folds": null,
    "min_fold_improvement_fraction": null,
    "min_mean_relative_improvement": null,
    "max_positive_bias_relative_to_scale": null,
    "max_positive_bias_excess_vs_naive": null,
    "evidence": null
  }
}
```

Do not populate numeric thresholds or `evidence` without approved validation-only evidence. If evidence is incomplete, shadow must report `insufficient_evidence` rather than silently using defaults.

## Enable shadow (explicit opt-in)

1. Ensure a validated config file exists if threshold-based shadow selection is intended. Otherwise leave `FORECASTING_V2_ROBUST_V2_SHADOW_CONFIG_PATH` unset.
2. Set environment variables for the AI service process:

   ```powershell
   $env:FORECASTING_V2_ROBUST_V2_SHADOW_ENABLED = "true"
   # Optional:
   $env:FORECASTING_V2_ROBUST_V2_SHADOW_CONFIG_PATH = "C:\path\to\robust_v2_shadow_config.json"
   ```

3. Restart/redeploy the AI service process so the environment is applied.
4. Verify production responses still contain `legacy_production` versions (`adaptive-iso-week-v2` or `static-registry-v1`) and unchanged forecast fields.
5. Verify structured logs contain `forecast_shadow_evaluation=...` records with `shadow_status` of `completed`, `insufficient_evidence`, or `failed`.

## Disable shadow / immediate rollback

1. Remove the flag or set it to false:

   ```powershell
   Remove-Item Env:FORECASTING_V2_ROBUST_V2_SHADOW_ENABLED -ErrorAction SilentlyContinue
   # or
   $env:FORECASTING_V2_ROBUST_V2_SHADOW_ENABLED = "false"
   ```

2. Restart/redeploy if required by the deployment environment. No database migration, data rollback, schema change, or historical artifact change is needed.
3. Optional: remove `FORECASTING_V2_ROBUST_V2_SHADOW_CONFIG_PATH`.
4. Verify logs show `shadow_status="skipped"` with reason `shadow_disabled`/`shadow_disabled_default` and no `robust_v2` evaluation runs.
5. Verify production selection versions and forecast responses are identical to the `legacy_production` baseline.

## Verification tests

Run from `ai-service` with `PYTHONPATH=.`:

```powershell
python -m pytest -q tests/forecasting_v2/test_mf04_4_phase4_shadow_rollback.py
```

The focused suite proves OFF/ON behavior, production parity, shadow isolation, exception isolation, logging/provenance, sensitive-data exclusion, rollback, and default-OFF configuration. Also re-run Phase 0–3 focused tests, the relevant regression suite, and the MF-04.2 compatibility suite.

## Log record

One JSON log event named `forecast_shadow_evaluation` is emitted per production forecast call. It records timestamp, correlation/run ID, hashed product reference, frequency, production policy/version/selected model/strategy, shadow policy/version/selected model/status, fallback/selection reasons, eligibility/stability/bias assessment summaries, candidate failure categories, training diagnostics, duration, and error category/type. It does not log raw product IDs, raw history values, review text, customer data, credentials, or environment secrets.
