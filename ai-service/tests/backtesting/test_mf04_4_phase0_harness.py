"""MF-04.4 Phase 0/0.1 validation harness fixture/provenance/safety tests."""

from __future__ import annotations

import copy
import json
import math
from pathlib import Path

import pandas as pd
import pytest

try:
    from scripts import mf04_4_phase0_validation_harness as harness
except ImportError:  # pragma: no cover - supports invocation from repository root
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from scripts import mf04_4_phase0_validation_harness as harness

from app.services.forecasting_v2.adaptive_selection.validation import (
    get_candidate_models,
)

REQUIRED_SOURCE_PATHS = [
    "ai-service/scripts/run_phase36_validation.py",
    "ai-service/app/services/backtesting/validation_selection.py",
    "ai-service/app/services/backtesting/holdout_backtest_engine.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/validation.py",
    "ai-service/app/services/forecasting_v2/adaptive_selection/evaluator.py",
    "ai-service/app/services/forecasting_v2/selection_policy.py",
    "ai-service/tests/backtesting/test_mf04_4_phase0_legacy_phase36_golden.py",
    "ai-service/app/tests/test_mf04_4_phase0_legacy_production_golden.py",
    "ai-service/tests/backtesting/test_mf04_4_phase0_harness.py",
    "ai-service/scripts/mf04_4_phase0_validation_harness.py",
    "ai-service/tests/fixtures/mf04_4_phase0_validation_histories.json",
]


def load_base_fixture():
    return copy.deepcopy(harness.load_validation_fixture(harness.DEFAULT_FIXTURE))


def write_fixture_variant(tmp_path, payload):
    path = tmp_path / "fixture_variant.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def stub_comparators(monkeypatch):
    monkeypatch.setattr(
        harness,
        "run_phase36_offline_comparator",
        lambda fixture: {"daily": {"stub": True}, "weekly": {"stub": True}},
    )
    monkeypatch.setattr(
        harness,
        "run_production_adaptive_comparator",
        lambda fixture: {"daily": {"stub": True}, "weekly": {"stub": True}},
    )


def test_validation_fixture_contains_only_train_and_validation_histories():
    fixture = harness.load_validation_fixture(harness.DEFAULT_FIXTURE)
    assert fixture["fixture_version"] == "mf04-4-phase0-v1"
    for frequency in ("daily", "weekly"):
        assert set(fixture[frequency]) == {"frequency", "horizon", "products"}
        for product_id, product in fixture[frequency]["products"].items():
            assert set(product) == {"train", "validation"}, product_id
    assert "test" not in json.dumps(
        {k: v for k, v in fixture.items() if k != "description"}
    ).lower()


def test_fixture_validation_rejects_invalid_values(tmp_path):
    for invalid in (-1, math.nan, math.inf, "1", True, None):
        payload = load_base_fixture()
        payload["daily"]["products"]["fixture-daily-a"]["train"]["y"][0] = invalid
        with pytest.raises(ValueError, match="y|numeric|finite|non-negative"):
            harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))


def test_fixture_validation_rejects_invalid_and_non_monotonic_dates(tmp_path):
    for invalid_dates in (
        ["not-a-date"] + load_base_fixture()["daily"]["products"]["fixture-daily-a"]["train"]["dates"][1:],
        load_base_fixture()["daily"]["products"]["fixture-daily-a"]["train"]["dates"][:2]
        + [load_base_fixture()["daily"]["products"]["fixture-daily-a"]["train"]["dates"][0]]
        + load_base_fixture()["daily"]["products"]["fixture-daily-a"]["train"]["dates"][3:],
        list(reversed(load_base_fixture()["daily"]["products"]["fixture-daily-a"]["train"]["dates"])),
    ):
        payload = load_base_fixture()
        payload["daily"]["products"]["fixture-daily-a"]["train"]["dates"] = invalid_dates
        with pytest.raises(ValueError, match="date|monotonic|duplicate"):
            harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))


def test_fixture_validation_rejects_overlap_interval_and_structure_errors(tmp_path):
    # Train/validation overlap.
    payload = load_base_fixture()
    product = payload["daily"]["products"]["fixture-daily-a"]
    product["validation"]["dates"][0] = product["train"]["dates"][-1]
    with pytest.raises(ValueError, match="overlap|monotonic|duplicate"):
        harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))

    # Daily non-consecutive interval (gap between train and validation).
    payload = load_base_fixture()
    payload["daily"]["products"]["fixture-daily-a"]["validation"]["dates"] = [
        timestamp.strftime("%Y-%m-%d")
        for timestamp in pd.date_range("2024-01-31", periods=14, freq="D")
    ]
    with pytest.raises(ValueError, match="Daily dates|monotonic|overlap"):
        harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))

    # Weekly non-Monday date and non-seven-day interval.
    payload = load_base_fixture()
    payload["weekly"]["products"]["fixture-weekly-a"]["validation"]["dates"][0] = "2024-03-26"
    with pytest.raises(ValueError, match="Monday|seven-day|monotonic"):
        harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))

    payload = load_base_fixture()
    payload["weekly"]["products"]["fixture-weekly-a"]["validation"]["dates"] = [
        timestamp.strftime("%Y-%m-%d")
        for timestamp in pd.date_range("2024-04-08", periods=8, freq="7D")
    ]
    with pytest.raises(ValueError, match="seven-day|Monday|monotonic"):
        harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))

    # No test split allowed and dates/y length must match.
    payload = load_base_fixture()
    payload["daily"]["products"]["fixture-daily-a"]["test"] = {"dates": [], "y": []}
    with pytest.raises(ValueError, match="train/validation|test"):
        harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))

    payload = load_base_fixture()
    payload["daily"]["products"]["fixture-daily-a"]["train"]["y"].pop()
    with pytest.raises(ValueError, match="length mismatch"):
        harness.load_validation_fixture(write_fixture_variant(tmp_path, payload))


def test_harness_refuses_to_write_into_historical_phase36_artifacts(tmp_path):
    historical_child = harness.HISTORICAL_PHASE36_DIR / "phase0_forbidden_output"
    with pytest.raises(ValueError, match="phase36"):
        harness.assert_safe_output_dir(historical_child)
    with pytest.raises(ValueError, match="phase36"):
        harness.run_harness(
            fixture_path=harness.DEFAULT_FIXTURE,
            output_dir=historical_child,
            force=True,
        )
    assert not historical_child.exists()
    assert not (historical_child / "provenance.json").exists()
    safe = harness.assert_safe_output_dir(tmp_path / "baseline_v1")
    assert safe == (tmp_path / "baseline_v1").resolve()


def test_production_parity_fixtures_capture_current_registry_contract():
    parity = harness.build_production_parity_fixtures()
    assert parity["horizons"] == {"D": 7, "W": 4}
    assert parity["evaluation_versions"] == {
        "adaptive": "adaptive-iso-week-v2",
        "static_registry": "static-registry-v1",
    }
    assert parity["weekly_static_registry_enabled"] is False
    assert parity["candidate_registry"]["D:34"] == get_candidate_models("D", 34)
    assert parity["candidate_registry"]["D:35"] == get_candidate_models("D", 35)
    assert parity["candidate_registry"]["D:50"] == get_candidate_models("D", 50)
    assert parity["candidate_registry"]["W:50"] == get_candidate_models("W", 50)
    sample = parity["daily_static_registry_sample"]
    assert sample["product_id"] == "06edb72f1e0c64b14c5b79353f7abea3"
    assert sample["model_name"] == "sma"


def test_source_hashes_cover_required_sources_and_report_missing_explicitly():
    hashes = harness.collect_source_hashes()
    for relative_path in REQUIRED_SOURCE_PATHS:
        assert relative_path in harness.SOURCE_FILE_PATHS
        assert relative_path in hashes
        assert not Path(relative_path).is_absolute()
        details = hashes[relative_path]
        assert details["status"] == "present"
        assert details["sha256"] == harness.sha256_file(
            harness.REPO_ROOT / relative_path
        )
        assert len(details["sha256"]) == 64

    missing = harness.collect_source_hashes(
        ("ai-service/does_not_exist_phase0_source.py",)
    )
    assert missing == {
        "ai-service/does_not_exist_phase0_source.py": {
            "sha256": None,
            "status": "missing",
        }
    }


def test_harness_writes_versioned_provenance_without_loading_dataset(
    monkeypatch,
    tmp_path,
):
    stub_comparators(monkeypatch)
    output_dir = tmp_path / "mf04_4_phase0_baseline_v1"
    results = harness.run_harness(
        fixture_path=harness.DEFAULT_FIXTURE,
        output_dir=output_dir,
        test_results={"command": "fixture-test", "passed": True},
    )
    output_path = output_dir / "provenance.json"
    assert output_path.exists()
    saved = json.loads(output_path.read_text(encoding="utf-8"))
    assert saved == json.loads(json.dumps(harness.json_safe(results)))
    provenance = saved["provenance"]
    assert provenance["phase"] == "mf04-4-phase0"
    assert provenance["baseline_version"] == "mf04_4_phase0_baseline_v1"
    assert provenance["inputs"]["dataset_used"] is False
    assert provenance["inputs"]["dataset_sha256"] is None
    assert provenance["inputs"]["fixture_sha256"] == harness.sha256_file(
        harness.DEFAULT_FIXTURE
    )
    assert provenance["inputs"]["random_seed"] is None
    assert provenance["test_results"] == {"command": "fixture-test", "passed": True}
    assert provenance["final_test_access"] is False
    assert provenance["database_access"] is False
    assert provenance["historical_phase36_artifacts_modified"] is False
    assert provenance["output_artifact_paths"] == [str(output_path.resolve())]
    assert "legacy_phase36" in provenance["candidate_configuration"]
    assert "legacy_production" in provenance["candidate_configuration"]
    assert provenance["missing_source_files"] == []
    assert "not replace" in provenance["source_hash_note"]
    for relative_path in REQUIRED_SOURCE_PATHS:
        assert provenance["source_hashes"][relative_path]["status"] == "present"


def test_harness_integration_runs_actual_comparators_on_fixture(
    monkeypatch,
    tmp_path,
):
    original_read_csv = pd.read_csv

    def guarded_read_csv(filepath_or_buffer, *args, **kwargs):
        path_text = str(filepath_or_buffer)
        if "olist_dataset_final.csv" in path_text or "phase36" in path_text:
            raise AssertionError(f"Unexpected dataset/historical read: {path_text}")
        return original_read_csv(filepath_or_buffer, *args, **kwargs)

    monkeypatch.setattr(pd, "read_csv", guarded_read_csv)
    output_dir = tmp_path / "integration_baseline_v1"
    results = harness.run_harness(
        fixture_path=harness.DEFAULT_FIXTURE,
        output_dir=output_dir,
        test_results={"marker": "actual-comparator-integration"},
    )

    comparators = results["comparators"]
    phase36 = comparators["legacy_phase36_offline_protocol"]
    production = comparators["legacy_production_adaptive_behavior"]
    parity = comparators["production_parity_fixtures"]
    assert set(phase36) == {"daily", "weekly"}
    assert set(production) == {"daily", "weekly"}
    assert phase36["daily"]["products"]["fixture-daily-a"]["selection"]["selected_model"] is not None
    assert phase36["weekly"]["products"]["fixture-weekly-a"]["selection"]["selected_model"] is not None
    assert production["daily"]["fixture-daily-a"]["selected_model"] is not None
    assert production["weekly"]["fixture-weekly-a"]["selected_model"] is not None
    assert production["daily"]["fixture-daily-a"]["evaluation_status"] == "success"
    assert production["weekly"]["fixture-weekly-a"]["evaluation_status"] == "success"
    assert len(phase36["daily"]["candidate_models"]) == 11
    assert len(phase36["weekly"]["candidate_models"]) == 10
    assert parity["weekly_static_registry_enabled"] is False

    provenance = results["provenance"]
    assert provenance["candidate_configuration"]["legacy_phase36"]["daily"]["candidate_models"]
    assert provenance["candidate_configuration"]["legacy_phase36"]["weekly"]["candidate_models"]
    assert provenance["candidate_configuration"]["legacy_production"]
    assert provenance["source_hashes"]
    for relative_path in REQUIRED_SOURCE_PATHS:
        assert provenance["source_hashes"][relative_path]["status"] == "present"
        assert provenance["source_hashes"][relative_path]["sha256"] == harness.sha256_file(
            harness.REPO_ROOT / relative_path
        )
    assert provenance["final_test_access"] is False
    assert provenance["database_access"] is False
    assert provenance["historical_phase36_artifacts_modified"] is False
    assert provenance["inputs"]["dataset_used"] is False
    assert provenance["test_results"] == {"marker": "actual-comparator-integration"}
    assert (output_dir / "provenance.json").exists()
    assert not harness.HISTORICAL_PHASE36_DIR.joinpath("phase0_forbidden_output").exists()


def test_existing_baseline_requires_explicit_force_and_is_unchanged(
    monkeypatch,
    tmp_path,
    capsys,
):
    stub_comparators(monkeypatch)
    output_dir = tmp_path / "baseline"
    harness.run_harness(
        fixture_path=harness.DEFAULT_FIXTURE,
        output_dir=output_dir,
        test_results={"version": 1},
    )
    baseline = output_dir / "provenance.json"
    before = baseline.read_bytes()

    monkeypatch.setattr(
        harness,
        "run_phase36_offline_comparator",
        lambda fixture: (_ for _ in ()).throw(AssertionError("must not run before existence check")),
    )
    with pytest.raises(harness.BaselineExistsError, match="--force"):
        harness.run_harness(
            fixture_path=harness.DEFAULT_FIXTURE,
            output_dir=output_dir,
        )
    assert baseline.read_bytes() == before
    assert not list(output_dir.glob(".provenance.json.*.tmp"))

    exit_code = harness.main(["--output-dir", str(output_dir)])
    captured = capsys.readouterr()
    assert exit_code == 1
    assert "--force" in captured.err
    assert baseline.read_bytes() == before
    assert harness.parse_args([]).force is False
    assert harness.parse_args(["--force"]).force is True


def test_force_explicitly_regenerates_baseline_atomically(monkeypatch, tmp_path):
    stub_comparators(monkeypatch)
    output_dir = tmp_path / "baseline"
    harness.run_harness(
        fixture_path=harness.DEFAULT_FIXTURE,
        output_dir=output_dir,
        test_results={"version": 1},
    )
    baseline = output_dir / "provenance.json"
    before = baseline.read_bytes()

    results = harness.run_harness(
        fixture_path=harness.DEFAULT_FIXTURE,
        output_dir=output_dir,
        test_results={"version": 2},
        force=True,
    )
    assert results["provenance"]["test_results"] == {"version": 2}
    saved = json.loads(baseline.read_text(encoding="utf-8"))
    assert saved["provenance"]["test_results"] == {"version": 2}
    assert baseline.read_bytes() != before
    assert not list(output_dir.glob(".provenance.json.*.tmp"))


def test_failure_before_write_preserves_existing_baseline_and_creates_no_partial_file(
    monkeypatch,
    tmp_path,
):
    stub_comparators(monkeypatch)
    output_dir = tmp_path / "baseline"
    harness.run_harness(
        fixture_path=harness.DEFAULT_FIXTURE,
        output_dir=output_dir,
        test_results={"version": 1},
    )
    baseline = output_dir / "provenance.json"
    before = baseline.read_bytes()

    monkeypatch.setattr(
        harness,
        "run_production_adaptive_comparator",
        lambda fixture: (_ for _ in ()).throw(RuntimeError("forced comparator failure")),
    )
    with pytest.raises(RuntimeError, match="forced comparator failure"):
        harness.run_harness(
            fixture_path=harness.DEFAULT_FIXTURE,
            output_dir=output_dir,
            force=True,
            test_results={"version": 2},
        )
    assert baseline.read_bytes() == before
    assert not list(output_dir.glob(".provenance.json.*.tmp"))

    new_output = tmp_path / "new_baseline"
    with pytest.raises(RuntimeError, match="forced comparator failure"):
        harness.run_harness(
            fixture_path=harness.DEFAULT_FIXTURE,
            output_dir=new_output,
            test_results={"version": 2},
        )
    assert not (new_output / "provenance.json").exists()
    assert not new_output.exists()


def test_atomic_replace_failure_keeps_previous_baseline_and_cleans_temp_file(
    monkeypatch,
    tmp_path,
):
    stub_comparators(monkeypatch)
    output_dir = tmp_path / "baseline"
    harness.run_harness(
        fixture_path=harness.DEFAULT_FIXTURE,
        output_dir=output_dir,
        test_results={"version": 1},
    )
    baseline = output_dir / "provenance.json"
    before = baseline.read_bytes()

    monkeypatch.setattr(
        harness.os,
        "replace",
        lambda _source, _target: (_ for _ in ()).throw(OSError("forced replace failure")),
    )
    with pytest.raises(OSError, match="forced replace failure"):
        harness.run_harness(
            fixture_path=harness.DEFAULT_FIXTURE,
            output_dir=output_dir,
            force=True,
            test_results={"version": 2},
        )
    assert baseline.read_bytes() == before
    assert not list(output_dir.glob(".provenance.json.*.tmp"))
