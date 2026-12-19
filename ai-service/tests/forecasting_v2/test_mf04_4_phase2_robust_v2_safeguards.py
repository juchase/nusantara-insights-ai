"""MF-04.4 Phase 2 robust_v2 SBA eligibility and bias safeguard tests."""

from __future__ import annotations

from dataclasses import replace

import pytest

from app.services.forecasting_v2.adaptive_selection import selection_core as core


def synthetic_evidence(**overrides) -> core.ThresholdEvidence:
    data = {
        "source_data": "synthetic validation-only Phase 2 fixture",
        "sample_products": 3,
        "validation_folds": 4,
        "false_exclusion_count": 1,
        "fallback_impact": "synthetic fallback impact documented for tests only",
    }
    data.update(overrides)
    return core.ThresholdEvidence(**data)


def approved_test_config(frequency: str, **overrides) -> core.RobustV2PolicyConfig:
    """Synthetic test-only thresholds; never production defaults."""

    data = {
        "frequency": frequency,
        "sba_min_history_observations": 8,
        "sba_min_positive_demand_events": 4,
        "sba_allowed_demand_patterns": ("smooth", "intermittent", "lumpy"),
        "sba_min_complete_folds": 2,
        "min_fold_improvement_fraction": 0.75,
        "min_mean_relative_improvement": 0.05,
        "max_positive_bias_relative_to_scale": 0.25,
        "max_positive_bias_excess_vs_naive": 0.5,
        "evidence": synthetic_evidence(),
    }
    data.update(overrides)
    return core.RobustV2PolicyConfig(**data)


def history_for_pattern(pattern: str) -> list[float]:
    if pattern == "smooth":
        return [10.0, 11.0, 10.0, 11.0] * 4
    if pattern == "intermittent":
        return [0.0, 0.0, 10.0, 0.0] * 4
    if pattern == "erratic":
        return [1.0, 10.0, 1.0, 10.0] * 4
    if pattern == "lumpy":
        return [0.0, 0.0, 1.0, 0.0, 0.0, 10.0, 0.0, 0.0] * 2
    if pattern == "no_demand":
        return [0.0] * 12
    raise ValueError(pattern)


def make_candidate(
    model_name: str,
    fold_predictions: list[list[float]],
    *,
    actual: float = 10.0,
) -> core.RobustCandidateEvaluation:
    observations = []
    for fold_index, predictions in enumerate(fold_predictions):
        for step, predicted in enumerate(predictions, start=1):
            observations.append(
                core.ForecastObservation(
                    actual=actual,
                    predicted=float(predicted),
                    fold_index=fold_index,
                    horizon_step=step,
                )
            )
    return core.build_candidate_robust_evaluation(model_name, observations)


def test_training_diagnostics_classify_patterns_from_history_only():
    expected = {
        "smooth": "smooth",
        "intermittent": "intermittent",
        "erratic": "erratic",
        "lumpy": "lumpy",
        "no_demand": "no_demand",
    }
    for pattern, expected_pattern in expected.items():
        diagnostics = core.compute_training_history_diagnostics(
            history_for_pattern(pattern)
        )
        assert diagnostics.demand_pattern == expected_pattern
        assert diagnostics.n_observations == len(history_for_pattern(pattern))
        assert diagnostics.positive_demand_events + diagnostics.zero_demand_periods == diagnostics.n_observations
    no_demand = core.compute_training_history_diagnostics([0.0] * 4)
    assert no_demand.adi is None and no_demand.cv2 is None
    with pytest.raises(ValueError):
        core.compute_training_history_diagnostics([1.0, -1.0])
    with pytest.raises(ValueError):
        core.compute_training_history_diagnostics([])


def test_sba_daily_and_weekly_eligibility_are_configurable_separately():
    smooth = core.compute_training_history_diagnostics(history_for_pattern("smooth"))
    intermittent = core.compute_training_history_diagnostics(
        history_for_pattern("intermittent")
    )
    daily = core.evaluate_sba_eligibility(
        frequency="D",
        training_diagnostics=smooth,
        complete_folds=2,
        config=approved_test_config("D", sba_min_history_observations=16),
    )
    weekly = core.evaluate_sba_eligibility(
        frequency="W",
        training_diagnostics=intermittent,
        complete_folds=2,
        config=approved_test_config("W", sba_min_history_observations=16),
    )
    assert daily.eligible is True and daily.status == "eligible"
    assert weekly.eligible is True and weekly.status == "eligible"
    mismatch = core.evaluate_sba_eligibility(
        frequency="W",
        training_diagnostics=intermittent,
        complete_folds=2,
        config=approved_test_config("D"),
    )
    assert mismatch.eligible is False
    assert mismatch.status == "insufficient_evidence"
    assert "policy_frequency_mismatch" in mismatch.reasons


def test_sba_eligibility_short_history_and_insufficient_positive_events():
    short = core.compute_training_history_diagnostics([10.0] * 7)
    short_result = core.evaluate_sba_eligibility(
        frequency="D",
        training_diagnostics=short,
        complete_folds=2,
        config=approved_test_config("D", sba_min_history_observations=8),
    )
    assert short_result.eligible is False
    assert short_result.status == "ineligible"
    assert any(reason.startswith("sba_history_too_short:") for reason in short_result.reasons)

    sparse = core.compute_training_history_diagnostics([0.0] * 12 + [10.0, 10.0])
    sparse_result = core.evaluate_sba_eligibility(
        frequency="W",
        training_diagnostics=sparse,
        complete_folds=2,
        config=approved_test_config("W", sba_min_positive_demand_events=4),
    )
    assert sparse_result.eligible is False
    assert sparse_result.status == "ineligible"
    assert any(
        reason.startswith("sba_positive_demand_events_insufficient:")
        for reason in sparse_result.reasons
    )


@pytest.mark.parametrize("pattern", ["smooth", "intermittent", "lumpy"])
def test_sba_eligibility_allows_configured_patterns(pattern):
    diagnostics = core.compute_training_history_diagnostics(history_for_pattern(pattern))
    result = core.evaluate_sba_eligibility(
        frequency="D",
        training_diagnostics=diagnostics,
        complete_folds=2,
        config=approved_test_config("D"),
    )
    assert result.eligible is True
    assert result.status == "eligible"
    assert result.reasons == ()


def test_sba_eligibility_rejects_erratic_high_cv2_when_not_allowed():
    diagnostics = core.compute_training_history_diagnostics(history_for_pattern("erratic"))
    assert diagnostics.demand_pattern == "erratic"
    assert diagnostics.cv2 is not None and diagnostics.cv2 >= 0.49
    result = core.evaluate_sba_eligibility(
        frequency="W",
        training_diagnostics=diagnostics,
        complete_folds=2,
        config=approved_test_config("W"),
    )
    assert result.eligible is False
    assert result.status == "ineligible"
    assert "sba_demand_pattern_not_allowed:erratic" in result.reasons


def test_sba_eligibility_requires_complete_validation_folds():
    diagnostics = core.compute_training_history_diagnostics(history_for_pattern("smooth"))
    result = core.evaluate_sba_eligibility(
        frequency="D",
        training_diagnostics=diagnostics,
        complete_folds=1,
        config=approved_test_config("D", sba_min_complete_folds=2),
    )
    assert result.eligible is False
    assert result.status == "ineligible"
    assert any(
        reason.startswith("sba_complete_folds_insufficient:")
        for reason in result.reasons
    )


def test_default_policy_has_no_unapproved_thresholds_and_reports_insufficient_evidence():
    default_config = core.RobustV2PolicyConfig(frequency="D")
    for field in (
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
        assert getattr(default_config, field) is None
    diagnostics = core.compute_training_history_diagnostics(history_for_pattern("smooth"))
    eligibility = core.evaluate_sba_eligibility(
        frequency="D",
        training_diagnostics=diagnostics,
        complete_folds=2,
        config=default_config,
    )
    assert eligibility.eligible is False
    assert eligibility.status == "insufficient_evidence"
    assert any(reason.endswith("sba_min_history_observations") for reason in eligibility.reasons)
    assert "threshold_evidence_missing" in eligibility.reasons

    incomplete_evidence = approved_test_config(
        "D", evidence=synthetic_evidence(sample_products=0)
    )
    eligibility = core.evaluate_sba_eligibility(
        frequency="D",
        training_diagnostics=diagnostics,
        complete_folds=2,
        config=incomplete_evidence,
    )
    assert eligibility.status == "insufficient_evidence"
    assert "threshold_evidence_missing" in eligibility.reasons


def test_bias_diagnostics_convention_scale_fold_and_horizon_step():
    observations = [
        core.ForecastObservation(10.0, 12.0, 0, 1),
        core.ForecastObservation(10.0, 12.0, 0, 2),
        core.ForecastObservation(10.0, 14.0, 1, 1),
        core.ForecastObservation(10.0, 14.0, 1, 2),
    ]
    diagnostics = core.compute_bias_diagnostics(observations)
    assert diagnostics.mean_bias == pytest.approx(3.0)
    assert diagnostics.absolute_bias == pytest.approx(3.0)
    assert diagnostics.demand_scale == pytest.approx(10.0)
    assert diagnostics.bias_relative_to_scale == pytest.approx(0.3)
    assert diagnostics.n_observations == 4
    assert diagnostics.n_folds == 2
    assert diagnostics.bias_by_fold == ((0, pytest.approx(2.0)), (1, pytest.approx(4.0)))
    assert diagnostics.observations_by_fold == ((0, 2), (1, 2))
    assert diagnostics.bias_by_horizon_step == (
        (1, pytest.approx(3.0)),
        (2, pytest.approx(3.0)),
    )
    assert diagnostics.observations_by_horizon_step == ((1, 2), (2, 2))

    empty = core.compute_bias_diagnostics([])
    assert empty.mean_bias is None
    assert empty.absolute_bias is None
    assert empty.demand_scale is None
    assert empty.bias_relative_to_scale is None
    assert empty.n_observations == 0 and empty.n_folds == 0


def test_candidate_build_populates_bias_and_fold_metrics():
    candidate = make_candidate("sba", [[12.0, 11.0], [9.0, 8.0]])
    assert candidate.n_predictions == 4
    assert candidate.n_folds == 2
    assert len(candidate.folds) == 2
    assert candidate.bias.mean_bias == pytest.approx(0.0)
    assert candidate.folds[0].bias == pytest.approx(1.5)
    assert candidate.folds[1].bias == pytest.approx(-1.5)
    with pytest.raises(ValueError):
        core.build_candidate_robust_evaluation("sba", [])


def test_positive_bias_compared_to_naive_and_relative_to_demand_scale():
    naive = make_candidate("naive", [[0.0, 0.0], [0.0, 0.0]])
    candidate = make_candidate("sba", [[12.0, 12.0], [12.0, 12.0]])
    config = approved_test_config("D")
    result = core.evaluate_bias_safeguard(candidate, naive, config)
    assert result.status == "positive_bias_risk"
    assert result.persistent_positive_bias is True
    assert result.candidate_mean_bias == pytest.approx(2.0)
    assert result.naive_mean_bias == pytest.approx(-10.0)
    assert result.bias_excess_vs_naive == pytest.approx(12.0)
    assert result.candidate_bias_relative_to_scale == pytest.approx(0.2)
    assert "positive_bias_excess_vs_naive" in result.reasons
    assert "persistent_positive_bias" in result.reasons

    relative_only_config = approved_test_config(
        "D",
        max_positive_bias_relative_to_scale=0.1,
        max_positive_bias_excess_vs_naive=5.0,
    )
    relative = core.evaluate_bias_safeguard(
        make_candidate("sba", [[12.0, 12.0], [12.0, 12.0]]),
        make_candidate("naive", [[10.0, 10.0], [10.0, 10.0]]),
        relative_only_config,
    )
    assert relative.status == "positive_bias_risk"
    assert relative.candidate_bias_relative_to_scale == pytest.approx(0.2)
    assert "positive_bias_relative_to_scale" in relative.reasons
    assert "positive_bias_excess_vs_naive" not in relative.reasons


def test_bias_safeguard_reports_missing_diagnostics_and_thresholds():
    candidate = make_candidate("sba", [[10.0], [10.0]])
    naive = make_candidate("naive", [[12.0], [12.0]])
    missing_bias = replace(candidate, bias=core.compute_bias_diagnostics([]))
    result = core.evaluate_bias_safeguard(
        missing_bias, naive, approved_test_config("D")
    )
    assert result.status == "insufficient_evidence"
    assert "bias_diagnostics_missing" in result.reasons

    default_result = core.evaluate_bias_safeguard(
        candidate, naive, core.RobustV2PolicyConfig(frequency="D")
    )
    assert default_result.status == "insufficient_evidence"
    assert any(
        reason.startswith("bias_policy_threshold_missing:")
        for reason in default_result.reasons
    )
    assert "threshold_evidence_missing" in default_result.reasons


def test_fold_stability_detects_unstable_improvement_and_reports_naive_fallback():
    naive = make_candidate("naive", [[12.0], [12.0]])
    candidate = make_candidate("sba", [[10.0], [15.0]])
    config = approved_test_config(
        "D",
        min_fold_improvement_fraction=0.75,
        min_mean_relative_improvement=0.05,
        max_positive_bias_relative_to_scale=10.0,
        max_positive_bias_excess_vs_naive=10.0,
    )
    stability = core.evaluate_fold_stability(candidate, naive, config)
    assert stability.status == "unstable"
    assert stability.folds_compared == 2
    assert stability.improved_folds == 1
    assert stability.worse_folds == 1
    assert stability.improvement_fraction == pytest.approx(0.5)
    assert stability.mean_relative_improvement == pytest.approx(-0.25)
    assert "fold_improvement_fraction_below_threshold" in stability.reasons
    assert "mean_relative_improvement_below_threshold" in stability.reasons

    result = core.select_robust_v2_candidate(
        [naive, candidate],
        training_diagnostics=core.compute_training_history_diagnostics(
            history_for_pattern("smooth")
        ),
        config=config,
    )
    assert result.selected_model == "naive"
    assert result.fallback_applied is True
    assert result.selection_reason == "naive_fallback_no_eligible_robust_candidate"
    assert result.fallback_reason is not None
    assert "fold_improvement_fraction_below_threshold" in result.fallback_reason
    assert result.policy_mode == "robust_v2"
    assert result.policy_version == "robust-v2"


def test_sba_lower_pooled_mae_does_not_replace_naive_when_bias_risk_fails():
    naive = make_candidate("naive", [[0.0, 0.0], [0.0, 0.0]])
    sba = make_candidate("sba", [[12.0, 12.0], [12.0, 12.0]])
    config = approved_test_config(
        "D",
        max_positive_bias_relative_to_scale=0.1,
        max_positive_bias_excess_vs_naive=0.5,
    )
    assert sba.mae < naive.mae
    result = core.select_robust_v2_candidate(
        [naive, sba],
        training_diagnostics=core.compute_training_history_diagnostics(
            history_for_pattern("smooth")
        ),
        config=config,
    )
    assessment = result.assessments[0]
    assert assessment.model_name == "sba"
    assert assessment.eligibility.eligible is True
    assert assessment.stability.status == "ok"
    assert assessment.bias_risk.status == "positive_bias_risk"
    assert assessment.eligible_for_selection is False
    assert result.selected_model == "naive"
    assert result.fallback_applied is True
    assert result.fallback_reason is not None
    assert "positive_bias" in result.fallback_reason


def test_beneficial_sba_is_not_falsely_excluded_when_safeguards_pass():
    naive = make_candidate("naive", [[12.0, 12.0], [12.0, 12.0]])
    sba = make_candidate("sba", [[10.0, 10.0], [10.0, 10.0]])
    result = core.select_robust_v2_candidate(
        [naive, sba],
        training_diagnostics=core.compute_training_history_diagnostics(
            history_for_pattern("smooth")
        ),
        config=approved_test_config("D"),
    )
    assessment = result.assessments[0]
    assert assessment.model_name == "sba"
    assert assessment.eligibility.eligible is True
    assert assessment.stability.status == "ok"
    assert assessment.bias_risk.status == "ok"
    assert assessment.eligible_for_selection is True
    assert result.selected_model == "sba"
    assert result.selection_reason == "robust_v2_selected_after_safeguards"
    assert result.fallback_applied is False
    assert result.fallback_reason is None


def test_missing_evidence_and_missing_training_diagnostics_fall_back_to_naive():
    naive = make_candidate("naive", [[12.0], [12.0]])
    sba = make_candidate("sba", [[10.0], [10.0]])
    result = core.select_robust_v2_candidate(
        [naive, sba],
        training_diagnostics=None,
        config=approved_test_config("D"),
    )
    assessment = result.assessments[0]
    assert assessment.eligibility.status == "insufficient_evidence"
    assert "training_diagnostics_missing" in assessment.eligibility.reasons
    assert result.selected_model == "naive"
    assert result.fallback_applied is True
    assert "training_diagnostics_missing" in result.fallback_reason

    missing_folds = replace(sba, folds=(), n_folds=0)
    stability = core.evaluate_fold_stability(
        missing_folds, naive, approved_test_config("D")
    )
    assert stability.status == "insufficient_evidence"
    assert "fold_diagnostics_missing" in stability.reasons


def test_robust_v2_selection_is_deterministic_with_model_name_tie_break():
    naive = make_candidate("naive", [[12.0], [12.0]])
    sma = make_candidate("sma", [[10.0], [10.0]])
    wma = make_candidate("wma", [[10.0], [10.0]])
    diagnostics = core.compute_training_history_diagnostics(
        history_for_pattern("smooth")
    )
    config = approved_test_config("D")
    first = core.select_robust_v2_candidate(
        [wma, naive, sma],
        training_diagnostics=diagnostics,
        config=config,
    )
    second = core.select_robust_v2_candidate(
        [sma, wma, naive],
        training_diagnostics=diagnostics,
        config=config,
    )
    assert first.selected_model == "sma"
    assert second.selected_model == "sma"
    assert first == second
    assert first.selection_reason == "robust_v2_selected_after_safeguards"
    assert first.policy_mode == "robust_v2"
    assert first.policy_version == core.ROBUST_V2_EVALUATION_VERSION


def test_explicit_robust_v2_dispatch_and_legacy_policy_metadata_unchanged():
    evaluation = core.ModelEvaluation("naive", 1.0, 1.0, 5.0, 14, 2)
    robust_meta = core.resolve_policy_metadata("robust_v2")
    production_meta = core.resolve_policy_metadata("legacy_production")
    phase36_meta = core.resolve_policy_metadata("legacy_phase36")
    assert robust_meta.production_default is False
    assert robust_meta.mode == "robust_v2"
    assert robust_meta.evaluation_version == "robust-v2"
    assert production_meta.production_default is True
    assert production_meta.evaluation_version == "adaptive-iso-week-v2"
    assert phase36_meta.production_default is False
    assert core.PRODUCTION_DEFAULT_POLICY_MODE == "legacy_production"

    best, reason = core.select_candidate("legacy_production", [evaluation])
    assert best == evaluation
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"
    best, reason = core.select_candidate(
        "robust_v2",
        [evaluation],
        robust_v2_selector=lambda items: (items[0], "robust_v2_shadow_fixture"),
    )
    assert best == evaluation
    assert reason == "robust_v2_shadow_fixture"
    with pytest.raises(ValueError, match="robust_v2 requires"):
        core.select_candidate("robust_v2", [evaluation])


def test_policy_config_rejects_invalid_frequency_and_threshold_values():
    with pytest.raises(ValueError, match="Frequency"):
        core.RobustV2PolicyConfig(frequency="M")
    with pytest.raises(ValueError, match="non-negatif"):
        core.RobustV2PolicyConfig(
            frequency="D", sba_min_history_observations=-1
        )
    with pytest.raises(ValueError, match="tuple"):
        core.RobustV2PolicyConfig(
            frequency="D", sba_allowed_demand_patterns=["smooth"]  # type: ignore[arg-type]
        )
