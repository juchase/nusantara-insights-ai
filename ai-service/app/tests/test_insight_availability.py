import importlib.util
from decimal import Decimal
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]


def load_source_module(name: str, relative_path: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


availability = load_source_module("insight_availability_under_test", "app/services/insight_availability.py")
health_service = load_source_module("health_score_under_test", "app/services/health_score_service.py")


class InsightAvailabilityTests(unittest.TestCase):
    def test_sales_only_is_unavailable_instead_of_zero_percent(self):
        result = availability.sentiment_snapshot({
            "scope": "SALES_ONLY",
            "sentiment_available": False,
            "positive_percentage": None,
            "negative_percentage": None,
            "neutral_percentage": None,
        })

        self.assertEqual(result, {
            "available": False,
            "positive": None,
            "negative": None,
            "neutral": None,
        })

    def test_zero_positive_is_valid_when_canonical_reviews_exist(self):
        result = availability.sentiment_snapshot({
            "scope": "MAPPED_COMBINED",
            "sentiment_available": True,
            "positive_percentage": 0,
            "negative_percentage": 100,
            "neutral_percentage": 0,
        })

        self.assertEqual(result, {
            "available": True,
            "positive": 0.0,
            "negative": 100.0,
            "neutral": 0.0,
        })

    def test_malformed_or_non_finite_metrics_are_unavailable(self):
        for metrics in (
            None,
            {"scope": "MAPPED_COMBINED", "sentiment_available": True},
            {"scope": "MAPPED_COMBINED", "sentiment_available": True, "positive_percentage": float("nan"),
             "negative_percentage": 0, "neutral_percentage": 0},
            {"scope": "MAPPED_COMBINED", "sentiment_available": True, "positive_percentage": 10,
             "negative_percentage": 10, "neutral_percentage": 10},
            {"scope": "MAPPED_COMBINED", "sentiment_available": True, "positive_percentage": 101,
             "negative_percentage": 0, "neutral_percentage": 0},
        ):
            with self.subTest(metrics=metrics):
                self.assertFalse(availability.sentiment_snapshot(metrics)["available"])

    def test_sales_only_cannot_claim_sentiment_even_if_flag_or_legacy_score_is_set(self):
        result = availability.sentiment_snapshot({
            "scope": "SALES_ONLY",
            "sentiment_available": True,
            "positive_percentage": 0,
            "negative_percentage": 100,
            "neutral_percentage": 0,
            "sentimentScore": 0,
        })
        self.assertFalse(result["available"])

    def test_unavailable_sentiment_does_not_call_health_calculator(self):
        def must_not_run(*_args):
            self.fail("health score must not be calculated without valid sentiment")

        result = availability.health_score_context(
            {"available": False, "positive": None, "negative": None, "neutral": None},
            growth=12,
            calculate_score=must_not_run,
            get_label=must_not_run,
        )

        self.assertEqual(result, {
            "available": False,
            "basis": "unavailable",
            "score": None,
            "label": "Belum tersedia",
            "risk_level": "unavailable",
        })

    def test_valid_zero_positive_uses_existing_score_and_risk_formula(self):
        sentiment = {"available": True, "positive": 0, "negative": 100, "neutral": 0}
        result = availability.health_score_context(
            sentiment,
            growth=0,
            calculate_score=health_service.calculate_health_score,
            get_label=health_service.get_health_label,
        )

        self.assertTrue(result["available"])
        self.assertEqual(result["basis"], "SENTIMENT_AND_SALES")
        self.assertEqual(result["score"], 30)
        self.assertEqual(result["risk_level"], "high")

    def test_unavailable_or_invalid_growth_does_not_create_a_combined_score_or_risk(self):
        sentiment = {"available": True, "positive": 60, "negative": 20, "neutral": 20}

        def must_not_run(*_args):
            self.fail("health score must require valid Sales growth")

        for growth in (None, float("nan"), float("inf"), True, "0"):
            with self.subTest(growth=growth):
                result = availability.health_score_context(sentiment, growth, must_not_run, must_not_run)
                self.assertFalse(result["available"])
                self.assertIsNone(result["score"])
                self.assertEqual(result["risk_level"], "unavailable")

    def test_health_score_rejects_inconsistent_sentiment_distribution(self):
        def must_not_run(*_args):
            self.fail("health score must not use malformed sentiment percentages")

        result = availability.health_score_context(
            {"available": True, "positive": 0, "negative": 0, "neutral": 0},
            0,
            must_not_run,
            must_not_run,
        )
        self.assertFalse(result["available"])
        self.assertIsNone(result["score"])
        self.assertEqual(result["risk_level"], "unavailable")

    def test_valid_zero_growth_is_not_treated_as_unavailable(self):
        sentiment = {"available": True, "positive": 60, "negative": 20, "neutral": 20}
        result = availability.health_score_context(
            sentiment,
            0,
            health_service.calculate_health_score,
            health_service.get_health_label,
        )
        self.assertTrue(result["available"])
        self.assertEqual(result["basis"], "SENTIMENT_AND_SALES")
        self.assertEqual(availability.valid_growth_value(Decimal("0")), 0.0)

if __name__ == "__main__":
    unittest.main()
