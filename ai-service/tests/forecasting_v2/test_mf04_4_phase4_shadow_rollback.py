"""MF-04.4 Phase 4 production shadow evaluation and rollback tests."""

from __future__ import annotations

import ast
import json
import logging
from datetime import date, datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np
import pandas as pd

from app.services.forecasting_v2 import forecast_service
from app.services.forecasting_v2.adaptive_selection import selection_core as core
from app.services.forecasting_v2.adaptive_selection import shadow_evaluation
from app.services.forecasting_v2.adaptive_selection.selection_service import (
    SelectionResolution,
)
from app.services.forecasting_v2.forecast_engine import ForecastResult
from app.services.forecasting_v2.model_registry import ModelSelection
from app.services.forecasting_v2.selection_policy import (
    ADAPTIVE_EVALUATION_VERSION,
    ROBUST_V2_EVALUATION_VERSION,
)

PREFIX = "forecast_shadow_evaluation="


def constant_last_forecaster(model_name, y_train, horizon, frequency):
    return np.full(horizon, float(y_train[-1]), dtype=float)


def failing_forecaster(model_name, y_train, horizon, frequency):
    raise RuntimeError("SECRET-CREDENTIAL-TOKEN in model failure")


def shadow_records(caplog) -> list[dict]:
    records = []
    for record in caplog.records:
        message = record.getMessage()
        if message.startswith(PREFIX):
            records.append(json.loads(message[len(PREFIX) :]))
    return records


def explicit_policy_entry() -> dict:
    return {
        "sba_min_history_observations": 0,
        "sba_min_positive_demand_events": 0,
        "sba_allowed_demand_patterns": [
            "smooth",
            "intermittent",
            "erratic",
            "lumpy",
            "no_demand",
        ],
        "sba_min_complete_folds": 0,
        "min_fold_improvement_fraction": 0.0,
        "min_mean_relative_improvement": 0.0,
        "max_positive_bias_relative_to_scale": 0.0,
        "max_positive_bias_excess_vs_naive": 0.0,
        "evidence": {
            "source_data": "synthetic Phase 4 shadow test fixture",
            "sample_products": 1,
            "validation_folds": 2,
            "false_exclusion_count": 0,
            "fallback_impact": "test-only; no production threshold approval",
        },
    }


def write_shadow_config(path: Path) -> Path:
    path.write_text(
        json.dumps(
            {
                "D": explicit_policy_entry(),
                "W": explicit_policy_entry(),
            }
        ),
        encoding="utf-8",
    )
    return path


def build_resolution(
    *,
    selected_model: str,
    fallback_required: bool = False,
    evaluation_status: str = "success",
    strategy: str = "adaptive_selection",
    selection_reason: str = "legacy-selection-reason",
) -> SelectionResolution:
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    return SelectionResolution(
        selection=ModelSelection(
            "product-1",
            "daily",
            selected_model,
            selection_reason,
            1.0,
            2.0,
            10.0,
            14,
        ),
        strategy=strategy,
        fallback_required=fallback_required,
        evaluation_status=evaluation_status,
        selection_reason=selection_reason,
        validation_mae=1.0,
        validation_rmse=2.0,
        validation_wape=10.0,
        n_predictions=14,
        evaluation_version=ADAPTIVE_EVALUATION_VERSION,
        evaluated_at=now,
        decision_recorded_at=now,
    )


def run_service_forecast(
    monkeypatch,
    *,
    shadow_enabled: bool,
    config_path: Path | None = None,
    values: list[float] | None = None,
    selected_model: str = "wma",
    fallback_required: bool = False,
    evaluation_status: str = "success",
    strategy: str = "adaptive_selection",
):
    monkeypatch.setenv(
        shadow_evaluation.SHADOW_ENABLED_ENV,
        "true" if shadow_enabled else "false",
    )
    if config_path is None:
        monkeypatch.delenv(shadow_evaluation.SHADOW_CONFIG_PATH_ENV, raising=False)
    else:
        monkeypatch.setenv(
            shadow_evaluation.SHADOW_CONFIG_PATH_ENV,
            str(config_path),
        )
    history_values = values or [10.0] * 35
    history = pd.DataFrame(
        {
            "ds": pd.date_range("2024-01-01", periods=len(history_values), freq="D"),
            "y": history_values,
        }
    )
    resolution = build_resolution(
        selected_model=selected_model,
        fallback_required=fallback_required,
        evaluation_status=evaluation_status,
        strategy=strategy,
    )
    forecast = ForecastResult(
        "product-1",
        "D",
        selected_model,
        "naive" if fallback_required else selected_model,
        strategy,
        fallback_required,
        tuple([4.0] * 7),
        resolution.selection_reason,
        evaluation_status,
        1.0,
        2.0,
        10.0,
        14,
    )
    dates = [date(2024, 2, day) for day in range(1, 8)]
    db = MagicMock()
    with patch.object(forecast_service, "SessionLocal", return_value=db), patch.object(
        forecast_service,
        "get_daily_sales_history",
        return_value=history,
    ), patch.object(
        forecast_service,
        "resolve_selection",
        return_value=resolution,
    ), patch.object(
        forecast_service,
        "generate_forecast",
        return_value=forecast,
    ), patch.object(
        forecast_service,
        "build_forecast_dates",
        return_value=dates,
    ), patch.object(
        forecast_service,
        "save_predictions",
        return_value=7,
    ) as save_mock:
        payload = forecast_service.run_forecast_v2("product-1", "D")
    return payload, SimpleNamespace(
        db=db,
        save=save_mock,
        resolution=resolution,
        forecast=forecast,
        dates=dates,
    )


def test_shadow_default_config_is_off_and_no_production_thresholds(monkeypatch):
    monkeypatch.delenv(shadow_evaluation.SHADOW_ENABLED_ENV, raising=False)
    monkeypatch.delenv(shadow_evaluation.SHADOW_CONFIG_PATH_ENV, raising=False)
    assert shadow_evaluation.shadow_flag_state({}) == (
        False,
        "shadow_disabled_default",
    )
    assert shadow_evaluation.shadow_flag_state(
        {shadow_evaluation.SHADOW_ENABLED_ENV: "TRUE"}
    ) == (True, "shadow_enabled")
    assert shadow_evaluation.shadow_flag_state(
        {shadow_evaluation.SHADOW_ENABLED_ENV: "0"}
    ) == (False, "shadow_disabled")
    assert shadow_evaluation.shadow_flag_state(
        {shadow_evaluation.SHADOW_ENABLED_ENV: "maybe"}
    ) == (False, "shadow_disabled_invalid_flag")

    config = shadow_evaluation.load_shadow_policy_config("D", environ={})
    assert config.frequency == "D"
    for field_name in (
        "sba_min_history_observations",
        "sba_min_positive_demand_events",
        "sba_allowed_demand_patterns",
        "sba_min_complete_folds",
        "min_fold_improvement_fraction",
        "min_mean_relative_improvement",
        "max_positive_bias_relative_to_scale",
        "max_positive_bias_excess_vs_naive",
        "evidence",
    ):
        assert getattr(config, field_name) is None
    assert core.PRODUCTION_DEFAULT_POLICY_MODE == "legacy_production"
    assert core.resolve_policy_metadata("legacy_production").production_default is True
    assert core.resolve_policy_metadata("robust_v2").production_default is False


def test_shadow_off_does_not_evaluate_robust_v2_and_logs_skipped(
    monkeypatch, caplog
):
    caplog.clear()
    spy = MagicMock(side_effect=AssertionError("robust_v2 must not run when OFF"))
    monkeypatch.setattr(shadow_evaluation, "evaluate_shadow_candidates", spy)
    with caplog.at_level(logging.INFO, logger=shadow_evaluation.__name__):
        record = shadow_evaluation.run_shadow_evaluation(
            product_id="SENSITIVE-REVIEW-CUSTOMER-999",
            frequency="D",
            values=[10.0] * 35,
            production_policy_version=ADAPTIVE_EVALUATION_VERSION,
            production_selected_model="wma",
            production_strategy="adaptive_selection",
            environ={},
        )
    spy.assert_not_called()
    assert record["shadow_status"] == "skipped"
    assert record["shadow_selection_reason"] == "shadow_disabled_default"
    assert record["shadow_selected_model"] is None
    logs = shadow_records(caplog)
    assert len(logs) == 1
    logged = logs[0]
    assert logged["shadow_status"] == "skipped"
    assert logged["production_policy_mode"] == "legacy_production"
    assert logged["production_policy_version"] == ADAPTIVE_EVALUATION_VERSION
    assert logged["production_selected_model"] == "wma"
    assert logged["shadow_policy_mode"] == "robust_v2"
    assert logged["shadow_policy_version"] == ROBUST_V2_EVALUATION_VERSION
    assert logged["timestamp"].endswith("Z")
    assert logged["correlation_id"]
    assert logged["product_ref"].startswith("product_sha256:")
    assert "SENSITIVE-REVIEW-CUSTOMER-999" not in caplog.text
    assert logged["duration_ms"] is not None


def test_shadow_on_runs_separately_without_changing_production_result_or_persistence(
    monkeypatch, tmp_path, caplog
):
    config_path = write_shadow_config(tmp_path / "shadow_config.json")
    monkeypatch.setattr(
        shadow_evaluation,
        "run_forecast_model",
        constant_last_forecaster,
    )
    caplog.clear()
    with caplog.at_level(logging.INFO, logger=shadow_evaluation.__name__):
        off_payload, off = run_service_forecast(
            monkeypatch,
            shadow_enabled=False,
            values=[10.0] * 35,
        )
    with caplog.at_level(logging.INFO, logger=shadow_evaluation.__name__):
        on_payload, on = run_service_forecast(
            monkeypatch,
            shadow_enabled=True,
            config_path=config_path,
            values=[10.0] * 35,
        )
    assert on_payload == off_payload
    assert on_payload["model_selected"] == "wma"
    assert on_payload["evaluation_version"] == ADAPTIVE_EVALUATION_VERSION
    assert "shadow" not in json.dumps(on_payload).lower()
    assert "robust_v2" not in json.dumps(on_payload).lower()
    body_without_shadow_model = json.dumps(on_payload)

    assert off.save.call_count == 1
    assert on.save.call_count == 1
    off_save = off.save.call_args.args
    on_save = on.save.call_args.args
    assert on_save[1:] == off_save[1:]
    assert on_save[4] == "forecasting_v2:D:wma"
    assert on.db.commit.call_count == 1
    assert off.db.commit.call_count == 1
    assert [call[0] for call in on.db.method_calls] == [
        call[0] for call in off.db.method_calls
    ]

    records = shadow_records(caplog)
    completed = [item for item in records if item["shadow_status"] == "completed"]
    skipped = [item for item in records if item["shadow_status"] == "skipped"]
    assert len(completed) == 1
    assert len(skipped) == 1
    record = completed[0]
    assert record["production_policy_version"] == ADAPTIVE_EVALUATION_VERSION
    assert record["production_selected_model"] == "wma"
    assert record["production_selection_reason"] == "legacy-selection-reason"
    assert record["production_fallback_required"] is False
    assert record["production_evaluation_status"] == "success"
    assert record["shadow_policy_mode"] == "robust_v2"
    assert record["shadow_policy_version"] == ROBUST_V2_EVALUATION_VERSION
    assert record["shadow_selected_model"] != "wma"
    assert record["shadow_selected_model"] not in body_without_shadow_model.lower()
    assert record["shadow_fallback_applied"] is False
    assert record["shadow_selection_reason"] == "robust_v2_selected_after_safeguards"
    assert record["assessments"]
    first_assessment = record["assessments"][0]
    assert {"eligibility", "stability", "bias_risk", "rejection_reasons"} <= set(
        first_assessment
    )
    assert record["shadow_policy_config"]["evidence_present"] is True
    assert record["duration_ms"] >= 0
    assert record["product_ref"].startswith("product_sha256:")
    assert "product-1" not in caplog.text


def test_shadow_on_without_threshold_evidence_reports_insufficient_evidence(
    monkeypatch, caplog
):
    monkeypatch.setattr(
        shadow_evaluation,
        "run_forecast_model",
        constant_last_forecaster,
    )
    caplog.clear()
    with caplog.at_level(logging.INFO, logger=shadow_evaluation.__name__):
        record = shadow_evaluation.run_shadow_evaluation(
            product_id="SENSITIVE-PRODUCT-42",
            frequency="W",
            values=[10.0] * 16,
            production_policy_version=ADAPTIVE_EVALUATION_VERSION,
            production_selected_model="holt",
            production_strategy="adaptive_selection",
            environ={shadow_evaluation.SHADOW_ENABLED_ENV: "true"},
        )
    assert record["shadow_status"] == "insufficient_evidence"
    assert record["shadow_selected_model"] == "naive"
    assert record["shadow_fallback_applied"] is True
    assert record["shadow_fallback_reason"] is not None
    assert "threshold_missing" in record["shadow_fallback_reason"] or (
        "threshold_evidence_missing" in record["shadow_fallback_reason"]
    )
    assert record["shadow_policy_config"]["evidence_present"] is False
    assert record["shadow_training_diagnostics"]["demand_pattern"] == "smooth"
    assessments = {item["model_name"]: item for item in record["assessments"]}
    assert "sba" in assessments
    assert assessments["sba"]["eligibility"]["status"] == "insufficient_evidence"
    assert assessments["sba"]["stability"]["status"] == "insufficient_evidence"
    assert assessments["sba"]["bias_risk"]["status"] == "insufficient_evidence"
    assert assessments["sba"]["eligibility"]["reasons"]
    logs = shadow_records(caplog)
    assert logs[-1]["shadow_status"] == "insufficient_evidence"
    assert "SENSITIVE-PRODUCT-42" not in caplog.text


def test_shadow_exception_is_isolated_from_production_forecast(monkeypatch, caplog):
    monkeypatch.setattr(
        shadow_evaluation,
        "run_forecast_model",
        failing_forecaster,
    )
    caplog.clear()
    with caplog.at_level(logging.INFO, logger=shadow_evaluation.__name__):
        payload, context = run_service_forecast(
            monkeypatch,
            shadow_enabled=True,
            values=[10.0] * 35,
            selected_model="wma",
        )
    assert payload["status"] == "success"
    assert payload["model_selected"] == "wma"
    assert payload["model_used"] == "wma"
    assert context.db.commit.call_count == 1
    assert context.save.call_count == 1
    records = shadow_records(caplog)
    assert records
    record = records[-1]
    assert record["shadow_status"] == "failed"
    assert record["error_category"] == "all_candidate_models_failed"
    assert record["candidate_failures"]
    assert all(
        item["error_category"] == "RuntimeError"
        for item in record["candidate_failures"]
    )
    assert "SECRET-CREDENTIAL-TOKEN" not in caplog.text

    monkeypatch.setattr(
        forecast_service,
        "run_shadow_evaluation",
        MagicMock(side_effect=RuntimeError("SECRET-CREDENTIAL-TOKEN")),
    )
    caplog.clear()
    with caplog.at_level(logging.INFO, logger=forecast_service.__name__):
        payload, context = run_service_forecast(
            monkeypatch,
            shadow_enabled=True,
            values=[10.0] * 35,
        )
    assert payload["status"] == "success"
    assert context.db.commit.call_count == 1
    assert context.save.call_count == 1
    assert "forecast_shadow_evaluation_unavailable" in caplog.text
    assert "SECRET-CREDENTIAL-TOKEN" not in caplog.text


def test_shadow_outer_evaluation_exception_is_logged_without_sensitive_message(
    monkeypatch, caplog
):
    monkeypatch.setattr(
        shadow_evaluation,
        "evaluate_shadow_candidates",
        MagicMock(side_effect=RuntimeError("SECRET-CREDENTIAL-TOKEN")),
    )
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=shadow_evaluation.__name__):
        record = shadow_evaluation.run_shadow_evaluation(
            product_id="SENSITIVE-PRODUCT-77",
            frequency="D",
            values=[10.0] * 35,
            production_policy_version=ADAPTIVE_EVALUATION_VERSION,
            production_selected_model="sma",
            production_strategy="adaptive_selection",
            environ={shadow_evaluation.SHADOW_ENABLED_ENV: "true"},
        )
    assert record["shadow_status"] == "failed"
    assert record["error_category"] == "evaluation_exception"
    assert record["error_type"] == "RuntimeError"
    assert "SECRET-CREDENTIAL-TOKEN" not in caplog.text
    assert "SENSITIVE-PRODUCT-77" not in caplog.text
    assert "secret" not in {key.lower() for key in record}
    assert "values" not in record and "history" not in record


def test_shadow_does_not_change_legacy_fallback_result(monkeypatch, tmp_path, caplog):
    config_path = write_shadow_config(tmp_path / "shadow_config.json")
    monkeypatch.setattr(
        shadow_evaluation,
        "run_forecast_model",
        constant_last_forecaster,
    )
    caplog.clear()
    with caplog.at_level(logging.INFO, logger=shadow_evaluation.__name__):
        off_payload, _ = run_service_forecast(
            monkeypatch,
            shadow_enabled=False,
            values=[10.0] * 35,
            selected_model="naive",
            fallback_required=True,
            evaluation_status="insufficient_data",
            strategy="naive_fallback",
        )
        on_payload, _ = run_service_forecast(
            monkeypatch,
            shadow_enabled=True,
            config_path=config_path,
            values=[10.0] * 35,
            selected_model="naive",
            fallback_required=True,
            evaluation_status="insufficient_data",
            strategy="naive_fallback",
        )
    assert on_payload == off_payload
    assert on_payload["model_selected"] == "naive"
    assert on_payload["fallback_used"] is True
    assert on_payload["evaluation_status"] == "insufficient_data"
    completed = [
        item
        for item in shadow_records(caplog)
        if item["shadow_status"] == "completed"
    ]
    assert completed
    assert completed[-1]["shadow_selected_model"] != "naive"


def test_disable_shadow_immediately_returns_to_legacy_only(monkeypatch, caplog):
    monkeypatch.setattr(
        shadow_evaluation,
        "run_forecast_model",
        constant_last_forecaster,
    )
    original = shadow_evaluation.evaluate_shadow_candidates
    calls = []

    def spy(*args, **kwargs):
        calls.append(1)
        return original(*args, **kwargs)

    monkeypatch.setattr(shadow_evaluation, "evaluate_shadow_candidates", spy)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger=shadow_evaluation.__name__):
        enabled = shadow_evaluation.run_shadow_evaluation(
            product_id="product-1",
            frequency="W",
            values=[10.0] * 16,
            production_policy_version=ADAPTIVE_EVALUATION_VERSION,
            production_selected_model="holt",
            production_strategy="adaptive_selection",
            environ={shadow_evaluation.SHADOW_ENABLED_ENV: "true"},
        )
        disabled = shadow_evaluation.run_shadow_evaluation(
            product_id="product-1",
            frequency="W",
            values=[10.0] * 16,
            production_policy_version=ADAPTIVE_EVALUATION_VERSION,
            production_selected_model="holt",
            production_strategy="adaptive_selection",
            environ={shadow_evaluation.SHADOW_ENABLED_ENV: "false"},
        )
    assert enabled["shadow_status"] == "insufficient_evidence"
    assert disabled["shadow_status"] == "skipped"
    assert disabled["shadow_selection_reason"] == "shadow_disabled"
    assert len(calls) == 1


def test_shadow_config_file_and_invalid_config_are_isolated(
    monkeypatch, tmp_path, caplog
):
    valid_path = write_shadow_config(tmp_path / "valid.json")
    config = shadow_evaluation.load_shadow_policy_config(
        "D",
        environ={shadow_evaluation.SHADOW_CONFIG_PATH_ENV: str(valid_path)},
    )
    assert config.evidence is not None
    assert config.evidence.source_data.startswith("synthetic")
    assert config.sba_allowed_demand_patterns == (
        "smooth",
        "intermittent",
        "erratic",
        "lumpy",
        "no_demand",
    )

    broken_path = tmp_path / "broken.json"
    broken_path.write_text("{not-json", encoding="utf-8")
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=shadow_evaluation.__name__):
        record = shadow_evaluation.run_shadow_evaluation(
            product_id="product-1",
            frequency="D",
            values=[10.0] * 35,
            production_policy_version=ADAPTIVE_EVALUATION_VERSION,
            production_selected_model="wma",
            production_strategy="adaptive_selection",
            environ={
                shadow_evaluation.SHADOW_ENABLED_ENV: "true",
                shadow_evaluation.SHADOW_CONFIG_PATH_ENV: str(broken_path),
            },
        )
    assert record["shadow_status"] == "failed"
    assert record["error_category"] == "configuration_error"
    assert record["error_type"] == "JSONDecodeError"
    assert "not-json" not in caplog.text


def test_shadow_module_has_no_persistence_or_api_imports():
    source = Path(shadow_evaluation.__file__).read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.append(node.module)
    forbidden = (
        "sqlalchemy",
        "prisma",
        "fastapi",
        "forecast_service",
        "prediction_repository",
        "selection_service",
    )
    for module_name in imported:
        assert not any(token in module_name for token in forbidden), module_name
