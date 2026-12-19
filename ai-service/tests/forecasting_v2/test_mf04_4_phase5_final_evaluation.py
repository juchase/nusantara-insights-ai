"""MF-04.4 Phase 5 final evaluation runner tests (synthetic data only)."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

try:
    from scripts import mf04_4_phase5_final_evaluation as phase5
except ImportError:  # pragma: no cover
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from scripts import mf04_4_phase5_final_evaluation as phase5

from app.services.forecasting_v2 import model_registry
from app.services.forecasting_v2.adaptive_selection import (
    shadow_evaluation,
    validation as adaptive_validation,
)
from app.services.forecasting_v2.adaptive_selection import selection_core as core


def fake_forecast_runner(model_name, y_train, horizon, frequency):
    value = float(y_train[-1])
    return np.full(horizon, max(0.0, value), dtype=float)


def failing_selected_forecast_runner(model_name, y_train, horizon, frequency):
    if model_name == "sma":
        raise RuntimeError("forced short-run failure")
    return fake_forecast_runner(model_name, y_train, horizon, frequency)


def make_synthetic_dataset(path: Path, *, include_partial_product: bool = True) -> Path:
    dates = pd.date_range("2024-01-01", periods=224, freq="D")
    rows = []
    for product_id, base in (("SYN-PRODUCT-A", 5.0), ("SYN-PRODUCT-B", 3.0)):
        for index, date_value in enumerate(dates):
            rows.append(
                {
                    "product": product_id,
                    "date": date_value.strftime("%Y-%m-%d"),
                    "sales": base + float(index % 3),
                }
            )
    if include_partial_product:
        for index, date_value in enumerate(dates[:20]):
            rows.append(
                {
                    "product": "SYN-PRODUCT-C",
                    "date": date_value.strftime("%Y-%m-%d"),
                    "sales": 1.0,
                }
            )
    pd.DataFrame(rows).to_csv(path, index=False)
    return path


def run_synthetic_pipeline(tmp_path, monkeypatch, *, name="artifact"):
    dataset_path = make_synthetic_dataset(tmp_path / "synthetic_raw.csv")
    output_dir = tmp_path / name
    monkeypatch.setattr(
        adaptive_validation,
        "run_forecast_model",
        fake_forecast_runner,
    )
    monkeypatch.setattr(model_registry, "get_daily_model", lambda product_id: None)
    phase5.freeze_artifacts(
        dataset_path=dataset_path,
        output_dir=output_dir,
        expected_split_metadata={},
        protected_snapshot={},
    )
    results = phase5.run_final_evaluation(
        dataset_path=dataset_path,
        output_dir=output_dir,
        expected_split_metadata={},
        protected_snapshot={},
        forecast_runner=fake_forecast_runner,
    )
    return dataset_path, output_dir, results


def test_freeze_records_policy_without_reading_dataset_and_protects_output(
    tmp_path, monkeypatch
):
    dataset_path = tmp_path / "dataset_not_read.csv"
    dataset_path.write_bytes(b"placeholder-not-opened-before-freeze")
    output_dir = tmp_path / "freeze_only"
    original_sha = phase5.sha256_file

    def guarded_sha(path):
        if Path(path).resolve() == dataset_path.resolve():
            raise AssertionError("Dataset content must not be read before freeze")
        return original_sha(path)

    monkeypatch.setattr(phase5, "sha256_file", guarded_sha)
    manifest = phase5.freeze_artifacts(
        dataset_path=dataset_path,
        output_dir=output_dir,
        expected_split_metadata={},
        protected_snapshot={},
    )
    assert (output_dir / phase5.FREEZE_MANIFEST_NAME).is_file()
    assert manifest["policy_freeze"]["production_default"] == "legacy_production"
    assert manifest["policy_freeze"]["auto_rollout_authorized"] is False
    for code in ("D", "W"):
        config = manifest["configuration"]["robust_v2"]["configs"][code]
        assert config["sba_min_history_observations"] is None
        assert config["sba_min_positive_demand_events"] is None
        assert config["sba_allowed_demand_patterns"] is None
        assert config["sba_min_complete_folds"] is None
        assert config["min_fold_improvement_fraction"] is None
        assert config["min_mean_relative_improvement"] is None
        assert config["max_positive_bias_relative_to_scale"] is None
        assert config["max_positive_bias_excess_vs_naive"] is None
        assert config["evidence"] is None
    assert manifest["data_source"]["identity"]["size_bytes"] == dataset_path.stat().st_size
    assert manifest["data_source"]["identity"]["content_read_before_freeze"] is False
    assert manifest["source_hashes"]

    manifest_bytes = (output_dir / phase5.FREEZE_MANIFEST_NAME).read_bytes()
    with pytest.raises(phase5.ArtifactExistsError, match="already exists|not empty"):
        phase5.freeze_artifacts(
            dataset_path=dataset_path,
            output_dir=output_dir,
            expected_split_metadata={},
            protected_snapshot={},
        )
    assert (output_dir / phase5.FREEZE_MANIFEST_NAME).read_bytes() == manifest_bytes

    with pytest.raises(ValueError, match="protected directory"):
        phase5.freeze_artifacts(
            dataset_path=dataset_path,
            output_dir=phase5.PHASE36_DIR / "forbidden_phase5",
            expected_split_metadata={},
            protected_snapshot={},
        )
    assert not (phase5.PHASE36_DIR / "forbidden_phase5").exists()


def test_evaluation_requires_verified_freeze_and_refuses_overwrite(
    tmp_path, monkeypatch
):
    dataset_path = make_synthetic_dataset(tmp_path / "synthetic.csv")
    output_dir = tmp_path / "no_freeze"
    monkeypatch.setattr(adaptive_validation, "run_forecast_model", fake_forecast_runner)
    monkeypatch.setattr(model_registry, "get_daily_model", lambda product_id: None)
    with pytest.raises(phase5.FreezeVerificationError):
        phase5.run_final_evaluation(
            dataset_path=dataset_path,
            output_dir=output_dir,
            expected_split_metadata={},
            protected_snapshot={},
            forecast_runner=fake_forecast_runner,
        )
    assert not (output_dir / phase5.RESULTS_NAME).exists()

    _, output_dir, first = run_synthetic_pipeline(tmp_path, monkeypatch, name="overwrite")
    results_bytes = (output_dir / phase5.RESULTS_NAME).read_bytes()
    with pytest.raises(phase5.ArtifactExistsError, match="already exists"):
        phase5.run_final_evaluation(
            dataset_path=dataset_path,
            output_dir=output_dir,
            expected_split_metadata={},
            protected_snapshot={},
            forecast_runner=fake_forecast_runner,
        )
    assert (output_dir / phase5.RESULTS_NAME).read_bytes() == results_bytes
    assert first["decision"]["category"] == "INSUFFICIENT_EVIDENCE"


def test_final_evaluation_synthetic_daily_weekly_policies_and_artifacts(
    tmp_path, monkeypatch
):
    dataset_path, output_dir, results = run_synthetic_pipeline(
        tmp_path, monkeypatch, name="full"
    )
    assert results["dataset"]["sha256_before"] == results["dataset"]["sha256_after"]
    assert results["dataset"]["sha256_after"] == phase5.sha256_file(dataset_path)
    for frequency in ("daily", "weekly"):
        assert results["policies"]["legacy_production"][frequency]["product_universe_count"] == 3
        assert results["policies"]["robust_v2"][frequency]["product_universe_count"] == 3
        legacy_agg = results["policies"]["legacy_production"][frequency]["aggregate"]
        robust_agg = results["policies"]["robust_v2"][frequency]["aggregate"]
        assert legacy_agg["products_total"] == 3
        assert legacy_agg["products_eligible"] == 2
        assert legacy_agg["products_skipped"] == 1
        assert legacy_agg["products_skipped"] == robust_agg["products_skipped"]
        assert legacy_agg["paired_success_product_count"] == 2
        assert legacy_agg["pooled_selected_metrics"] is not None
        assert legacy_agg["pooled_selected_metrics"]["n_observations"] > 0
        assert robust_agg["insufficient_evidence_product_count"] == 2
        assert robust_agg["fallback_count"] == 2
        assert robust_agg["selected_model_counts"] == {"naive": 2}
        assert robust_agg["pooled_selected_metrics"]["wape"] is not None
        comparison = results["policies"]["robust_v2"][frequency][
            "comparison_robust_v2_vs_legacy_production"
        ]
        assert comparison["paired_success_product_count"] == 2
        skipped = results["policies"]["legacy_production"][frequency]["products"][
            "SYN-PRODUCT-C"
        ]
        assert skipped["eligible_for_final_evaluation"] is False
        assert skipped["skip_reasons"]

        robust_products = results["policies"]["robust_v2"][frequency]["products"]
        for product_id in ("SYN-PRODUCT-A", "SYN-PRODUCT-B"):
            selection = robust_products[product_id]["robust_v2"]["selection"]
            assert selection["evaluation_status"] == "insufficient_evidence"
            assert selection["selected_model"] == "naive"
            assert selection["insufficient_evidence"] is True
            assert selection["assessments"]
            assert any(
                item["eligibility"]["status"] == "insufficient_evidence"
                for item in selection["assessments"]
            )
            test_forecast = robust_products[product_id]["robust_v2"]["test_forecast"]
            assert test_forecast["selected_model_result"]["status"] == "success"
            assert test_forecast["selected_model_result"]["metrics"] is not None
            assert (
                test_forecast["stability_vs_naive"]["status"]
                == "identical_to_naive"
            )

    assert results["decision"]["status"] == "PASS"
    assert results["decision"]["category"] == "INSUFFICIENT_EVIDENCE"
    assert results["decision"]["rollout_authorized"] is False
    results_text = (output_dir / phase5.RESULTS_NAME).read_text(encoding="utf-8")
    assert '"y_true"' not in results_text
    assert '"y_pred"' not in results_text
    assert "_internal_arrays" not in results_text
    assert (output_dir / phase5.REPORT_NAME).is_file()
    assert (output_dir / phase5.PROVENANCE_NAME).is_file()

    integrity = phase5.audit_final_evaluation(
        dataset_path=dataset_path,
        output_dir=output_dir,
        expected_split_metadata={},
        protected_snapshot={},
    )
    assert integrity["evaluation_status"] == "VALID"
    assert integrity["all_checks_passed"] is True
    check_names = {item["name"] for item in integrity["checks"]}
    assert {
        "freeze_manifest_exists",
        "source_hashes_match_freeze",
        "historical_artifacts_unchanged",
        "dataset_identity_matches_freeze",
        "dataset_hash_matches_results_and_provenance",
        "freeze_manifest_hash_matches_results_and_provenance",
        "frozen_policy_and_production_default_unchanged",
        "shadow_default_off",
        "both_policies_daily_weekly_present",
        "coverage_and_skip_reasons_recorded",
        "missing_metrics_not_recorded_as_zero",
        "artifact_hashes_match_provenance",
    } <= check_names
    assert (output_dir / phase5.INTEGRITY_NAME).is_file()
    provenance = json.loads(
        (output_dir / phase5.PROVENANCE_NAME).read_text(encoding="utf-8")
    )
    assert provenance["production_default"] == "legacy_production"
    assert provenance["shadow_default_enabled"] is False
    assert provenance["final_test_access_after_freeze_only"] is True


def test_final_evaluation_is_deterministic_for_identical_frozen_inputs(
    tmp_path, monkeypatch
):
    _, _, first = run_synthetic_pipeline(tmp_path, monkeypatch, name="det1")
    _, _, second = run_synthetic_pipeline(tmp_path, monkeypatch, name="det2")
    for key in ("run_id", "timestamp", "evaluation_started_at", "evaluation_completed_at", "freeze_manifest_hash"):
        first.pop(key, None)
        second.pop(key, None)
    assert first["policies"] == second["policies"]
    assert first["decision"] == second["decision"]


def test_missing_selected_metrics_are_null_not_zero():
    history = pd.DataFrame(
        {
            "ds": pd.date_range("2024-01-01", periods=28, freq="D"),
            "y": [5.0] * 28,
        }
    )
    test_frame = pd.DataFrame(
        {
            "ds": pd.date_range("2024-01-29", periods=14, freq="D"),
            "y": [5.0] * 14,
        }
    )
    result = phase5.evaluate_model_on_test(
        selected_model="sma",
        history_df=history,
        test_df=test_frame,
        frequency="daily",
        horizon=7,
        min_train_size=28,
        forecast_runner=failing_selected_forecast_runner,
    )
    assert result["selected_model_result"]["status"] == "incomplete_or_failed"
    assert result["selected_model_result"]["metrics"] is None
    assert result["selected_model_result"]["missing_metric_reason"]
    assert result["naive_result"]["status"] == "success"
    assert result["naive_result"]["metrics"] is not None
    assert result["paired_vs_naive"]["paired_available"] is False
    assert result["paired_vs_naive"]["selected_minus_naive_mae"] is None


def test_audit_detects_tampered_evaluation_artifact(tmp_path, monkeypatch):
    dataset_path, output_dir, _ = run_synthetic_pipeline(
        tmp_path, monkeypatch, name="tamper"
    )
    results_path = output_dir / phase5.RESULTS_NAME
    payload = json.loads(results_path.read_text(encoding="utf-8"))
    payload["policies"]["robust_v2"]["daily"]["aggregate"]["products_total"] = 999
    results_path.write_text(json.dumps(payload), encoding="utf-8")
    integrity = phase5.audit_final_evaluation(
        dataset_path=dataset_path,
        output_dir=output_dir,
        expected_split_metadata={},
        protected_snapshot={},
    )
    assert integrity["evaluation_status"] == "INVALIDATED"
    assert integrity["all_checks_passed"] is False
    assert any(
        item["name"] == "artifact_hashes_match_provenance" and not item["passed"]
        for item in integrity["checks"]
    )
    assert not (output_dir / phase5.INTEGRITY_NAME).exists()


def test_freeze_policy_and_shadow_remain_unchanged_defaults():
    assert core.PRODUCTION_DEFAULT_POLICY_MODE == "legacy_production"
    assert core.resolve_policy_metadata("legacy_production").production_default is True
    assert core.resolve_policy_metadata("robust_v2").production_default is False
    assert shadow_evaluation.shadow_flag_state({}) == (
        False,
        "shadow_disabled_default",
    )
    assert shadow_evaluation.shadow_flag_state(
        {shadow_evaluation.SHADOW_ENABLED_ENV: "true"}
    )[0] is True
