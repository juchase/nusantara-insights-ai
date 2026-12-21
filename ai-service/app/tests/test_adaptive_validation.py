import unittest
import numpy as np
from app.services.forecasting_v2.adaptive_selection.validation import evaluate_candidates


class AdaptiveValidationTests(unittest.TestCase):
    def test_daily_history_below_minimum_is_rejected_without_selection(self):
        best, results, reason = evaluate_candidates(np.ones(34), "D")
        self.assertIsNone(best)
        self.assertEqual(results, [])
        self.assertTrue(reason.startswith("insufficient_history"))

    def test_weekly_history_below_minimum_is_rejected_without_selection(self):
        best, results, reason = evaluate_candidates(np.ones(15), "W")
        self.assertIsNone(best)
        self.assertEqual(results, [])
        self.assertTrue(reason.startswith("insufficient_history"))


if __name__ == "__main__":
    unittest.main()


def test_pooled_ranking_can_select_candidate_that_loses_one_validation_fold(monkeypatch):
    from app.services.forecasting_v2.adaptive_selection.selection_core import ModelEvaluation
    from app.services.forecasting_v2.adaptive_selection import validation

    metrics = {
        # Pooled WAPE is the production ranking metric; fold results remain diagnostic.
        "wma": ModelEvaluation("wma", 2.0, 2.5, 80.0, 14, 2, (0.5, 3.5)),
        "naive": ModelEvaluation("naive", 2.2, 2.6, 90.0, 14, 2, (1.0, 3.0)),
        "tsb": ModelEvaluation("tsb", 2.4, 2.8, 95.0, 14, 2, (1.5, 3.3)),
    }
    monkeypatch.setattr(validation, "get_candidate_models", lambda *_: ["wma", "naive", "tsb"])
    monkeypatch.setattr(validation, "evaluate_model", lambda name, *_: metrics[name])

    best, _ranked, reason = validation.evaluate_candidates(np.ones(35), "D")

    assert best.model_name == "wma"
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"


def test_non_naive_candidate_wins_using_pooled_ranking(monkeypatch):
    from app.services.forecasting_v2.adaptive_selection.selection_core import ModelEvaluation
    from app.services.forecasting_v2.adaptive_selection import validation

    metrics = {
        "wma": ModelEvaluation("wma", 1.5, 2.0, 70.0, 14, 2, (1.0, 2.0)),
        "naive": ModelEvaluation("naive", 2.0, 2.5, 90.0, 14, 2, (1.5, 2.5)),
    }
    monkeypatch.setattr(validation, "get_candidate_models", lambda *_: ["wma", "naive"])
    monkeypatch.setattr(validation, "evaluate_model", lambda name, *_: metrics[name])

    best, _ranked, reason = validation.evaluate_candidates(np.ones(35), "D")

    assert best.model_name == "wma"
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"


def test_candidate_diagnostics_are_observational_and_include_failures(monkeypatch):
    from app.services.forecasting_v2.adaptive_selection import validation
    from app.services.forecasting_v2.adaptive_selection.selection_core import ModelEvaluation

    metrics = {
        "naive": ModelEvaluation("naive", 2.0, 2.5, 90.0, 14, 2, (1.0, 3.0)),
        "wma": ModelEvaluation("wma", 1.8, 2.2, 80.0, 14, 2, (0.5, 3.1)),
    }

    def evaluate(name, *_args):
        if name == "sma":
            raise RuntimeError("fixture model failure")
        return metrics[name]

    monkeypatch.setattr(validation, "get_candidate_models", lambda *_: ["naive", "wma", "sma"])
    monkeypatch.setattr(validation, "evaluate_model", evaluate)

    best, _ranked, reason, diagnostics = validation.evaluate_candidates_with_diagnostics(
        np.ones(35), "D"
    )

    assert best.model_name == "wma"
    assert reason == "lowest_walk_forward_wape_then_mae_rmse"
    by_name = {item["candidate_name"]: item for item in diagnostics}
    assert by_name["naive"]["evaluation_status"] == "success"
    assert by_name["wma"]["beats_naive_all_folds"] is False
    # Losing one fold is reported, but does not veto pooled-ranking selection.
    assert by_name["wma"]["rejection_reason"] is None
    assert by_name["sma"]["evaluation_status"] == "failed"
    assert "fixture model failure" in by_name["sma"]["failure_reason"]


def test_legacy_evaluate_candidates_contract_remains_three_values(monkeypatch):
    from app.services.forecasting_v2.adaptive_selection import validation
    from app.services.forecasting_v2.adaptive_selection.selection_core import ModelEvaluation

    monkeypatch.setattr(validation, "get_candidate_models", lambda *_: ["naive"])
    monkeypatch.setattr(
        validation,
        "evaluate_model",
        lambda *_: ModelEvaluation("naive", 1.0, 1.0, 10.0, 14, 2, (1.0, 1.0)),
    )

    result = validation.evaluate_candidates(np.ones(35), "D")
    assert len(result) == 3
    assert result[0].model_name == "naive"


def test_naive_diagnostic_is_marked_as_baseline_not_as_beating_itself(monkeypatch):
    from app.services.forecasting_v2.adaptive_selection import validation
    from app.services.forecasting_v2.adaptive_selection.selection_core import ModelEvaluation

    metrics = {
        "naive": ModelEvaluation("naive", 2.0, 2.5, 90.0, 14, 2, (1.0, 3.0)),
        "wma": ModelEvaluation("wma", 2.2, 2.6, 95.0, 14, 2, (1.5, 3.3)),
    }
    monkeypatch.setattr(validation, "get_candidate_models", lambda *_: ["naive", "wma"])
    monkeypatch.setattr(validation, "evaluate_model", lambda name, *_: metrics[name])

    _best, _ranked, _reason, diagnostics = validation.evaluate_candidates_with_diagnostics(
        np.ones(35), "D"
    )
    by_name = {item["candidate_name"]: item for item in diagnostics}
    assert by_name["naive"]["beats_naive_all_folds"] is None
    assert by_name["wma"]["beats_naive_all_folds"] is False
