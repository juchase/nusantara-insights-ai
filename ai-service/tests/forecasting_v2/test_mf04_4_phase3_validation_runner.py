"""MF-04.4 Phase 3 versioned offline validation runner tests."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

try:
    from scripts import mf04_4_phase3_validation_runner as runner
except ImportError:  # pragma: no cover - supports invocation from repository root
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from scripts import mf04_4_phase3_validation_runner as runner


def deterministic_forecaster(model_name, y_train, horizon, frequency):
    offsets = {
        "naive": 0.0,
        "sma": 0.2,
        "wma": 0.4,
        "ses": 0.3,
        "holt": 0.5,
        "holt_winters_7": 0.6,
        "sarima_7": 0.7,
        "arima": 0.8,
        "croston": 0.1,
        "sba": 0.15,
        "tsb": 0.25,
        "prophet": 0.9,
    }
    value = max(0.0, float(y_train[-1]) + offsets.get(model_name, 0.0))
    return np.full(horizon, value, dtype=float)


def improving_forecaster(model_name, y_train, horizon, frequency):
    if model_name == "naive":
        value = float(y_train[-1])
    else:
        value = float(np.mean(y_train[-min(4, len(y_train)):]))
    return np.full(horizon, max(0.0, value), dtype=float)


def failing_sarima_forecaster(model_name, y_train, horizon, frequency):
    if model_name == "sarima_7":
        raise RuntimeError("forced deterministic sarima failure")
    return deterministic_forecaster(model_name, y_train, horizon, frequency)


def all_failing_forecaster(model_name, y_train, horizon, frequency):
    raise RuntimeError(f"forced failure for {model_name}")


def synthetic_robust_configs():
    evidence = {
        "source_data": "synthetic validation-only Phase 3 runner fixture",
        "sample_products": 1,
        "validation_folds": 2,
        "false_exclusion_count": 0,
        "fallback_impact": "test-only evidence; no production default",
    }
    base = {
        "sba_min_history_observations": 1,
        "sba_min_positive_demand_events": 1,
        "sba_allowed_demand_patterns": [
            "smooth",
            "intermittent",
            "erratic",
            "lumpy",
            "no_demand",
        ],
        "sba_min_complete_folds": 1,
        "min_fold_improvement_fraction": 0.0,
        "min_mean_relative_improvement": 0.0,
        "max_positive_bias_relative_to_scale": 100.0,
        "max_positive_bias_excess_vs_naive": 100.0,
        "evidence": evidence,
    }
    return {"D": dict(base), "W": dict(base)}


def test_runner_evaluates_all_three_policies_for_daily_and_weekly(tmp_path):
    output_dir = tmp_path / "phase3_v1"
    payload = runner.run_validation_runner(
        output_dir=output_dir,
        forecast_runner=deterministic_forecaster,
    )
    assert set(payload["policies"]) == {"legacy_phase36", "legacy_production", "robust_v2"}
    for policy in ("legacy_phase36", "legacy_production", "robust_v2"):
        assert set(payload["policies"][policy]) == {"daily", "weekly"}
        for frequency, code, horizon in (
            ("daily", "D", 7),
            ("weekly", "W", 4),
        ):
            frequency_result = payload["policies"][policy][frequency]
            assert frequency_result["frequency"] == frequency
            assert frequency_result["code"] == code
            assert frequency_result["horizon"] == horizon
            assert set(frequency_result["products"]) == {
                "fixture-daily-a" if frequency == "daily" else "fixture-weekly-a"
            }
            assert frequency_result["aggregate"]["product_count"] == 1
            product = frequency_result["products"][
                "fixture-daily-a" if frequency == "daily" else "fixture-weekly-a"
            ]
            assert product["candidate_count"] == len(product["candidates"])
            assert product["selection_reason"]
            assert product["selection_status"]
            assert frequency_result["aggregate"]["candidate_count"] == product["candidate_count"]

    phase36_daily = payload["policies"]["legacy_phase36"]["daily"]
    assert phase36_daily["products"]["fixture-daily-a"]["candidate_count"] == 11
    assert payload["policies"]["legacy_phase36"]["weekly"]["products"]["fixture-weekly-a"]["candidate_count"] == 10
    assert payload["policies"]["legacy_production"]["daily"]["products"]["fixture-daily-a"]["n_folds"] == 2

    provenance = payload["provenance"]
    assert provenance["policy_modes"] == ["legacy_phase36", "legacy_production", "robust_v2"]
    assert provenance["production_default"] == "legacy_production"
    assert provenance["robust_v2_evaluation_only"] is True
    assert provenance["final_test_access"] is False
    assert provenance["database_access"] is False
    assert provenance["historical_phase36_artifacts_modified"] is False
    assert provenance["inputs"]["dataset_used"] is False
    assert provenance["inputs"]["fixture_sha256"] == runner.sha256_file(runner.DEFAULT_FIXTURE)
    assert len(provenance["source_hashes"]) == len(runner.PHASE3_SOURCE_PATHS)
    assert provenance["missing_source_files"] == []
    for path, details in provenance["source_hashes"].items():
        assert details["status"] == "present"
        assert details["sha256"] == runner.sha256_file(runner.REPO_ROOT / path)
    artifact = output_dir / runner.ARTIFACT_NAME
    assert artifact.exists()
    saved = json.loads(artifact.read_text(encoding="utf-8"))
    assert saved["run"]["run_id"] == payload["run"]["run_id"]
    assert saved["provenance"]["inputs"]["fixture_sha256"] == provenance["inputs"]["fixture_sha256"]
    assert saved["policies"].keys() == payload["policies"].keys()


def test_runner_records_eligibility_rejection_bias_stability_and_fallback(tmp_path):
    payload = runner.run_validation_runner(
        output_dir=tmp_path / "rejections",
        forecast_runner=failing_sarima_forecaster,
    )
    for policy in ("legacy_phase36", "legacy_production", "robust_v2"):
        for frequency in ("daily", "weekly"):
            product = next(
                iter(payload["policies"][policy][frequency]["products"].values())
            )
            candidates = {item["model_name"]: item for item in product["candidates"]}
            if frequency == "daily":
                rejected = candidates["sarima_7"]
                assert rejected["eligible"] is False
                assert rejected["status"] in {"ineligible", "failed"}
                assert rejected["reasons"]
                assert rejected["pooled_metrics"] is None
            for candidate in product["candidates"]:
                if candidate["eligible"]:
                    assert candidate["pooled_metrics"] is not None
                    assert candidate["bias_diagnostics"] is not None
                    assert candidate["folds"]
                    assert candidate["folds"][0]["fold_index"] in {0, 1}

    robust_product = payload["policies"]["robust_v2"]["daily"]["products"]["fixture-daily-a"]
    assert robust_product["selection_status"] == "insufficient_evidence"
    assert robust_product["selected_model"] == "naive"
    assert robust_product["fallback_applied"] is True
    assert robust_product["fallback_reason"]
    assessments = [
        item for item in robust_product["candidates"] if item["model_name"] != "naive"
    ]
    assert any(
        item["eligibility"]["status"] == "insufficient_evidence"
        or item["status"] == "insufficient_evidence"
        for item in assessments
    )
    assert all(item["eligibility"] is not None for item in assessments if item["eligible"])
    assert any(
        "threshold_evidence_missing" in (item["rejection_reasons"] or [])
        or "sba_policy_threshold_missing:sba_min_history_observations" in (item["reasons"] or [])
        for item in assessments
    )
    sba_record = next(
        item for item in robust_product["candidates"] if item["model_name"] == "sba"
    )
    assert sba_record["eligibility"]["status"] == "insufficient_evidence"
    assert sba_record["bias_risk"] is not None or sba_record["status"] in {"ineligible", "insufficient_evidence"}


def test_runner_explicit_robust_v2_config_and_child_eligibility_status(tmp_path):
    payload = runner.run_validation_runner(
        output_dir=tmp_path / "explicit",
        forecast_runner=improving_forecaster,
        robust_v2_configs=synthetic_robust_configs(),
    )
    robust_daily = payload["policies"]["robust_v2"]["daily"]["products"]["fixture-daily-a"]
    robust_weekly = payload["policies"]["robust_v2"]["weekly"]["products"]["fixture-weekly-a"]
    assert robust_daily["selection_status"] == "selected"
    assert robust_weekly["selection_status"] == "selected"
    assert robust_daily["fallback_applied"] is False
    assert robust_weekly["fallback_applied"] is False
    assert robust_daily["policy_mode"] == "robust_v2"
    assert robust_daily["policy_version"] == "robust-v2"
    sba_daily = next(
        item for item in robust_daily["candidates"] if item["model_name"] == "sba"
    )
    assert sba_daily["eligibility"]["status"] == "eligible"
    assert sba_daily["stability"]["status"] == "ok"
    assert sba_daily["bias_risk"]["status"] == "ok"
    config = payload["provenance"]["policy_configuration"]["robust_v2"]["configs"]["D"]
    assert config["evidence"]["source_data"].startswith("synthetic")
    assert config["max_positive_bias_relative_to_scale"] == 100.0


def test_runner_all_candidate_failures_are_reported_not_zero_or_pass(tmp_path):
    payload = runner.run_validation_runner(
        output_dir=tmp_path / "all_failed",
        forecast_runner=all_failing_forecaster,
    )
    for frequency in ("daily", "weekly"):
        phase36_product = next(
            iter(payload["policies"]["legacy_phase36"][frequency]["products"].values())
        )
        assert phase36_product["selection_status"] == "insufficient_evidence"
        assert phase36_product["selected_model"] is None
        assert all(
            candidate["pooled_metrics"] is None
            for candidate in phase36_product["candidates"]
        )
        production_product = next(
            iter(payload["policies"]["legacy_production"][frequency]["products"].values())
        )
        assert production_product["selection_status"] == "failed"
        assert production_product["fallback_applied"] is True
        assert all(
            candidate["pooled_metrics"] is None
            for candidate in production_product["candidates"]
        )
        robust_product = next(
            iter(payload["policies"]["robust_v2"][frequency]["products"].values())
        )
        assert robust_product["selection_status"] == "insufficient_evidence"
        assert robust_product["fallback_applied"] is True
        assert all(
            candidate["pooled_metrics"] is None
            for candidate in robust_product["candidates"]
        )


def test_runner_is_deterministic_except_run_metadata(tmp_path):
    output_dir = tmp_path / "deterministic"
    first = runner.run_validation_runner(
        output_dir=output_dir,
        forecast_runner=deterministic_forecaster,
    )
    first_saved = json.loads((output_dir / runner.ARTIFACT_NAME).read_text(encoding="utf-8"))
    second = runner.run_validation_runner(
        output_dir=output_dir,
        forecast_runner=deterministic_forecaster,
        force=True,
    )
    second_saved = json.loads((output_dir / runner.ARTIFACT_NAME).read_text(encoding="utf-8"))
    assert first["run"]["run_id"] == second["run"]["run_id"]
    first_saved.pop("run")
    second_saved.pop("run")
    assert first_saved == second_saved
    assert first["policies"] == second["policies"]


def test_runner_overwrite_protection_force_and_failure_safety(tmp_path, monkeypatch, capsys):
    output_dir = tmp_path / "protected"
    runner.run_validation_runner(
        output_dir=output_dir,
        forecast_runner=deterministic_forecaster,
    )
    artifact = output_dir / runner.ARTIFACT_NAME
    before = artifact.read_bytes()
    with pytest.raises(runner.ArtifactExistsError, match="--force"):
        runner.run_validation_runner(
            output_dir=output_dir,
            forecast_runner=deterministic_forecaster,
        )
    assert artifact.read_bytes() == before
    assert not list(output_dir.glob(".*.tmp"))

    exit_code = runner.main(["--output-dir", str(output_dir)])
    captured = capsys.readouterr()
    assert exit_code == 1
    assert "--force" in captured.err
    assert artifact.read_bytes() == before

    monkeypatch.setattr(
        runner,
        "_evaluate_all",
        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("forced eval failure")),
    )
    with pytest.raises(RuntimeError, match="forced eval failure"):
        runner.run_validation_runner(
            output_dir=output_dir,
            forecast_runner=deterministic_forecaster,
            force=True,
        )
    assert artifact.read_bytes() == before
    assert not list(output_dir.glob(".*.tmp"))

    new_dir = tmp_path / "new_failed"
    with pytest.raises(RuntimeError, match="forced eval failure"):
        runner.run_validation_runner(
            output_dir=new_dir,
            forecast_runner=deterministic_forecaster,
        )
    assert not (new_dir / runner.ARTIFACT_NAME).exists()
    assert not new_dir.exists()

    forbidden = runner.PHASE36_DIR / "phase3_forbidden_output"
    with pytest.raises(ValueError, match="must not be written"):
        runner.run_validation_runner(
            output_dir=forbidden,
            forecast_runner=deterministic_forecaster,
            force=True,
        )
    assert not forbidden.exists()

    monkeypatch.setattr(
        runner,
        "_evaluate_all",
        lambda fixture, *, forecast_runner, robust_v2_configs: {
            "legacy_phase36": {"daily": {"stub": 1}, "weekly": {}},
            "legacy_production": {"daily": {}, "weekly": {}},
            "robust_v2": {"daily": {}, "weekly": {}},
        },
    )
    regenerated = runner.run_validation_runner(
        output_dir=output_dir,
        forecast_runner=deterministic_forecaster,
        force=True,
    )
    assert regenerated["policies"]["legacy_phase36"]["daily"] == {"stub": 1}
    assert artifact.read_bytes() != before
