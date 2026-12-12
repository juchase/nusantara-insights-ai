import importlib.util
import math
import types
import unittest
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch


AI_SERVICE_ROOT = Path(__file__).resolve().parents[2]


def _load_module(module_name: str, relative_path: str):
    spec = importlib.util.spec_from_file_location(module_name, AI_SERVICE_ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


aggregation_service = _load_module(
    "aggregation_service_under_test",
    "app/services/aggregation_service.py",
)


class FakeResult:
    def __init__(self, rows=None, scalar=None, one=None):
        self._rows = rows or []
        self._scalar = scalar
        self._one = one

    def fetchall(self):
        return self._rows

    def fetchone(self):
        return self._one

    def scalar(self):
        return self._scalar


class FakeAggregationDB:
    def __init__(
        self,
        *,
        review_rows=None,
        keyword_rows=None,
        last_sale=None,
        avg_prediction_by_freq=None,
        sales_rows=None,
    ):
        self.review_rows = list(review_rows or [])
        self.keyword_rows = list(keyword_rows or [])
        self.last_sale = last_sale
        self.avg_prediction_by_freq = dict(avg_prediction_by_freq or {})
        self.sales_rows = list(sales_rows or [])
        self.queries: list[tuple[str, dict]] = []

    def execute(self, statement, params=None):
        sql = str(statement)
        params = dict(params or {})
        self.queries.append((sql, params))

        if 'FROM "Review"' in sql:
            pid = params.get("pid")
            matching = [r for r in self.review_rows if r[0] == pid]
            if "SELECT COUNT(*)" in sql:
                target = next(
                    (label for label in ("positive", "negative", "neutral") if f"'{label}'" in sql),
                    None,
                )
                return FakeResult(scalar=sum(1 for r in matching if r[1] == target))
            if 'CASE WHEN sentiment IN' in sql:
                canonical = {"positive", "negative", "neutral"}
                return FakeResult(
                    rows=[
                        (r[1] if r[1] in canonical else None, r[2])
                        for r in matching
                    ]
                )
            if "sentiment IN ('positive', 'negative', 'neutral')" in sql:
                canonical = {"positive", "negative", "neutral"}
                return FakeResult(
                    rows=[(r[2], r[1]) for r in matching if r[1] in canonical]
                )
            return FakeResult(rows=[(r[1], r[2]) for r in matching])

        if 'FROM "KeywordSummary"' in sql:
            pid = params.get("pid")
            matching = [k for k in self.keyword_rows if k[0] == pid]
            if "GROUP BY category" in sql:
                if not matching:
                    return FakeResult(one=None)
                totals: dict[str, int] = {}
                for _, _, count, category in matching:
                    totals[category] = totals.get(category, 0) + count
                best_cat, best_total = sorted(totals.items(), key=lambda x: (-x[1], x[0]))[0]
                return FakeResult(one=(best_cat, best_total))
            valid_words = [
                (word, count)
                for _, word, count, _ in matching
                if isinstance(word, str) and word.strip() and count > 0
            ]
            if not valid_words:
                return FakeResult(one=None)
            valid_words.sort(key=lambda x: (-x[1], x[0]))
            return FakeResult(one=valid_words[0])

        if 'FROM "Sales"' in sql:
            if "ORDER BY date DESC LIMIT 1" in sql:
                return FakeResult(scalar=self.last_sale)
            return FakeResult(rows=self.sales_rows)

        if 'FROM "Prediction"' in sql:
            freq = params.get("freq")
            return FakeResult(scalar=self.avg_prediction_by_freq.get(freq))

        raise AssertionError(f"Unexpected SQL executed: {sql}")


class AggregationServiceStage2ATests(unittest.TestCase):
    def test_prediction_frequency_isolation(self):
        db = FakeAggregationDB(
            last_sale=10,
            avg_prediction_by_freq={"D": 15, "W": 8},
        )
        daily = aggregation_service.aggregate_product_metrics(
            "sales-1", db, scope="SALES_ONLY", frequency="D"
        )
        weekly = aggregation_service.aggregate_product_metrics(
            "sales-1", db, scope="SALES_ONLY", frequency="W"
        )

        self.assertEqual(daily["frequency"], "D")
        self.assertEqual(daily["growth_percentage"], 50.0)
        self.assertEqual(daily["forecast_trend"], "up")

        self.assertEqual(weekly["frequency"], "W")
        self.assertEqual(weekly["growth_percentage"], -20.0)
        self.assertEqual(weekly["forecast_trend"], "down")

        pred_queries = [(sql, p) for sql, p in db.queries if 'FROM "Prediction"' in sql]
        self.assertEqual(len(pred_queries), 2)
        for sql, params in pred_queries:
            self.assertIn('"freq" = CAST(:freq AS "ForecastFrequency")', sql)
            self.assertIn(params["freq"], {"D", "W"})

        with self.assertRaises(ValueError):
            aggregation_service.aggregate_product_metrics(
                "sales-1", db, scope="SALES_ONLY", frequency="M"
            )

    def test_growth_and_trend_consistent_with_saved_forecast_context(self):
        db = FakeAggregationDB(
            last_sale=10,
            avg_prediction_by_freq={"D": 999},  # Must NOT be queried when forecast_context is given
        )
        saved_context = {"freq": "W", "growth": Decimal("12.34"), "growth_display": "+12.34%"}
        result = aggregation_service.aggregate_product_metrics(
            "sales-1",
            db,
            scope="SALES_ONLY",
            frequency="W",
            forecast_context=saved_context,
        )

        self.assertEqual(result["frequency"], "W")
        self.assertEqual(result["growth_percentage"], 12.34)
        self.assertEqual(result["forecast_trend"], "up")
        self.assertFalse(any('FROM "Prediction"' in sql or 'FROM "Sales"' in sql for sql, _ in db.queries))

        zero_result = aggregation_service.aggregate_product_metrics(
            "sales-1",
            db,
            scope="SALES_ONLY",
            frequency="D",
            forecast_context={"freq": "D", "growth": 0.0},
        )
        self.assertEqual(zero_result["growth_percentage"], 0.0)
        self.assertEqual(zero_result["forecast_trend"], "stable")

        with self.assertRaises(ValueError):
            aggregation_service.aggregate_product_metrics(
                "sales-1",
                db,
                scope="SALES_ONLY",
                frequency="D",
                forecast_context={"freq": "W", "growth": 10.0},
            )

    def test_insight_route_uses_same_growth_and_trend_across_metrics_rule_engine_and_persistence(self):
        from app.services.canonical_insight_generator import (
            InsightGenerationInput,
            InsightGeneratorDependencies,
            InsightPersistenceResult,
            SqlAlchemyInsightRepository,
            generate_canonical_insight,
        )
        from app.services.insight_generation_identity import build_generation_key

        db = object()
        persisted = []
        captured_rule_kwargs = {}
        captured_exec_kwargs = {}

        class ProductRow(tuple):
            @property
            def _mapping(self):
                return {
                    "id": self[0], "name": self[1], "userId": self[2], "type": self[3],
                    "datasetId": self[4], "joinedDatasetId": self[5], "datasetOwnerUserId": self[6],
                }

        def fake_structured(**kwargs):
            captured_rule_kwargs.update(kwargs)
            return (
                [{"type": "opportunity", "title": "Permintaan Produk Meningkat", "description": "naik", "priority": "MEDIUM"}],
                ["Siapkan stok"],
                ["Permintaan naik."],
            )

        def fake_exec(**kwargs):
            captured_exec_kwargs.update(kwargs)
            return "ringkasan"

        forecast_result = {
            "freq": "W",
            "growth": 18.75,
            "growth_display": "meningkat",
            "model_used": "sma",
            "model_selected": "sma",
            "forecast": [{
                "date": "2026-12-07", "predicted_sales": 20,
                "model_version": "forecasting_v2:W:sma",
            }],
            "confidence": {"score": 82.0, "status": "available", "label": "Reliabilitas tinggi", "message": "ok", "color": "green"},
            "forecast_summary": {"avg": 20.0, "min": 18.0, "max": 22.0},
        }
        mapping = types.SimpleNamespace(
            mapping_id="map-1",
            owner_user_id="owner-1",
            sales_dataset_id="sales-dataset-1",
            review_dataset_id="review-dataset-1",
            version=1,
            validated_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
            review_product_id="review-1",
            sales_product_id="sales-1",
        )
        agg_db = FakeAggregationDB(
            review_rows=[("review-1", "positive", date(2026, 11, 20))] * 4,
            keyword_rows=[("review-1", "lambat", 5, "pengiriman")],
            last_sale=1,
            avg_prediction_by_freq={"W": 999},  # ignored because forecast_context is provided
        )

        def aggregate_with_fake_queries(*, product_id, db, scope, review_product_id, frequency, forecast_context):
            return aggregation_service.aggregate_product_metrics(
                product_id,
                agg_db,
                scope=scope,
                review_product_id=review_product_id,
                frequency=frequency,
                forecast_context=forecast_context,
            )

        repository = types.SimpleNamespace(
            get_sales_product=lambda db, product_id, owner: ProductRow((
                product_id,
                "Produk Uji",
                owner,
                "SALES",
                "sales-dataset-1",
                "sales-dataset-1",
                owner,
                "PROCESSED",
            )),
            selected_mapping_exists=lambda *args: True,
            should_call_llm=lambda *args: False,
        )

        def persist_lifecycle(db, record, *, active_context, generation_snapshot, validate_fingerprint):
            current_snapshot = validate_fingerprint()
            if build_generation_key(current_snapshot) != record["generation_key"]:
                raise AssertionError("lifecycle fingerprint changed unexpectedly")
            persisted.append(record)
            return InsightPersistenceResult(
                record["id"], False, SqlAlchemyInsightRepository()._persisted_record(record),
            )

        repository.persist_lifecycle = persist_lifecycle
        dependencies = InsightGeneratorDependencies(
            load_forecast_context=lambda db, product_id, frequency: {
                **forecast_result,
                "status": "success",
                "product_id": product_id,
                "freq": frequency,
            },
            resolve_mapping=lambda *args, **kwargs: types.SimpleNamespace(status="RESOLVED", mapping=mapping),
            aggregate=aggregate_with_fake_queries,
            sentiment_trend=lambda *args: {"status": "unavailable"},
            calculate_health=lambda positive, negative, growth: 50,
            health_label=lambda score: "Baik",
            structured_insights=fake_structured,
            executive_summary=fake_exec,
            build_prompt=lambda **kwargs: "prompt",
            safe_generate=lambda **kwargs: kwargs["fallback_text"],
            repository=repository,
        )
        response = generate_canonical_insight(
            db,
            InsightGenerationInput("sales-1", "W", "MAPPED_COMBINED", "owner-1", "map-1"),
            dependencies=dependencies,
        ).response

        self.assertEqual(response["metrics"]["growth_percentage"], 18.75)
        self.assertEqual(response["metrics"]["forecast_trend"], "up")
        self.assertEqual(captured_rule_kwargs["growth"], 18.75)
        self.assertEqual(captured_rule_kwargs["trend"], "up")
        self.assertEqual(captured_exec_kwargs["growth"], 18.75)
        self.assertEqual(captured_exec_kwargs["trend"], "up")
        self.assertEqual(persisted[0]["growth"], 18.75)
        self.assertEqual(persisted[0]["trend"], "up")
        self.assertEqual(persisted[0]["freq"], "W")

    def test_sales_only_never_accesses_review_or_keyword_summary(self):
        db = FakeAggregationDB(
            review_rows=[("sales-1", "negative", date(2026, 11, 1))],
            keyword_rows=[("sales-1", "rusak", 10, "kemasan")],
            last_sale=10,
            avg_prediction_by_freq={"D": 10},
        )
        metrics = aggregation_service.aggregate_product_metrics(
            "sales-1", db, scope="SALES_ONLY", frequency="D"
        )
        self.assertFalse(metrics["sentiment_available"])
        self.assertIsNone(metrics["positive_percentage"])
        self.assertIsNone(metrics["negative_percentage"])
        self.assertIsNone(metrics["neutral_percentage"])
        self.assertIsNone(metrics["total_reviews"])
        self.assertIsNone(metrics["top_keyword"])
        self.assertIsNone(metrics["top_category"])
        self.assertFalse(
            any('FROM "Review"' in sql or 'FROM "KeywordSummary"' in sql for sql, _ in db.queries)
        )

        trend = aggregation_service.calculate_sentiment_trend("sales-1", db, review_product_id=None)
        self.assertEqual(trend["status"], "unavailable")
        self.assertFalse(any('FROM "Review"' in sql for sql, _ in db.queries))

    def test_mapped_combined_uses_only_validated_review_product_id(self):
        db = FakeAggregationDB(
            review_rows=[
                ("review-1", "positive", date(2026, 11, 10)),
                ("review-1", "negative", date(2026, 11, 11)),
                ("sales-1", "negative", date(2026, 11, 12)),  # accidental same-ID poison
            ],
            keyword_rows=[
                ("review-1", "lambat", 7, "pengiriman"),
                ("sales-1", "rusak", 99, "kemasan"),
            ],
            last_sale=10,
            avg_prediction_by_freq={"D": 12},
        )
        metrics = aggregation_service.aggregate_product_metrics(
            "sales-1",
            db,
            scope="MAPPED_COMBINED",
            review_product_id="review-1",
            frequency="D",
        )
        self.assertTrue(metrics["sentiment_available"])
        self.assertEqual(metrics["total_reviews"], 2)
        self.assertEqual(metrics["positive_percentage"], 50.0)
        self.assertEqual(metrics["top_keyword"], "lambat")
        self.assertEqual(metrics["top_category"], "pengiriman")

        review_and_kw_queries = [
            params for sql, params in db.queries
            if 'FROM "Review"' in sql or 'FROM "KeywordSummary"' in sql
        ]
        self.assertTrue(review_and_kw_queries)
        self.assertTrue(all(p == {"pid": "review-1"} for p in review_and_kw_queries))

        with self.assertRaises(ValueError):
            aggregation_service.aggregate_product_metrics(
                "sales-1", db, scope="MAPPED_COMBINED", review_product_id=None
            )

    def test_null_and_unknown_sentiment_excluded_from_denominator(self):
        anchor = date(2026, 11, 30)
        reviews = (
            [("review-1", "positive", anchor - timedelta(days=40))] * 5
            + [("review-1", None, anchor - timedelta(days=40))] * 5
            + [("review-1", "unknown", anchor - timedelta(days=40))] * 5
            + [("review-1", "positive", anchor - timedelta(days=5))] * 5
            + [("review-1", None, anchor - timedelta(days=5))] * 5
            + [("review-1", "unknown", anchor - timedelta(days=5))] * 5
        )
        db = FakeAggregationDB(
            review_rows=reviews,
            last_sale=10,
            avg_prediction_by_freq={"D": 10},
        )
        metrics = aggregation_service.aggregate_product_metrics(
            "sales-1",
            db,
            scope="MAPPED_COMBINED",
            review_product_id="review-1",
            frequency="D",
        )
        self.assertEqual(metrics["total_reviews"], 10)
        self.assertEqual(metrics["positive_percentage"], 100.0)
        self.assertEqual(metrics["negative_percentage"], 0.0)
        self.assertEqual(metrics["neutral_percentage"], 0.0)

        trend = aggregation_service.calculate_sentiment_trend("sales-1", db, "review-1")
        self.assertEqual(trend["status"], "ok")
        self.assertEqual(trend["first_period_count"], 5)
        self.assertEqual(trend["second_period_count"], 5)
        self.assertEqual(trend["first_period_positive"], 100.0)
        self.assertEqual(trend["second_period_positive"], 100.0)
        self.assertEqual(trend["delta"], 0.0)

    def test_neutral_is_distinct_from_unanalyzed(self):
        anchor = date(2026, 11, 30)
        neutral_reviews = (
            [("review-neutral", "neutral", anchor - timedelta(days=40))] * 5
            + [("review-neutral", "neutral", anchor - timedelta(days=5))] * 5
        )
        unanalyzed_reviews = (
            [("review-raw", None, anchor - timedelta(days=40))] * 5
            + [("review-raw", "unknown", anchor - timedelta(days=5))] * 5
        )
        db = FakeAggregationDB(
            review_rows=neutral_reviews + unanalyzed_reviews,
            last_sale=10,
            avg_prediction_by_freq={"D": 10},
        )

        neutral_metrics = aggregation_service.aggregate_product_metrics(
            "sales-1", db, scope="MAPPED_COMBINED", review_product_id="review-neutral", frequency="D"
        )
        self.assertTrue(neutral_metrics["sentiment_available"])
        self.assertEqual(neutral_metrics["total_reviews"], 10)
        self.assertEqual(neutral_metrics["neutral_percentage"], 100.0)
        self.assertEqual(neutral_metrics["positive_percentage"], 0.0)

        raw_metrics = aggregation_service.aggregate_product_metrics(
            "sales-1", db, scope="MAPPED_COMBINED", review_product_id="review-raw", frequency="D"
        )
        self.assertFalse(raw_metrics["sentiment_available"])
        self.assertEqual(raw_metrics["total_reviews"], 0)
        self.assertIsNone(raw_metrics["positive_percentage"])
        self.assertIsNone(raw_metrics["neutral_percentage"])

        neutral_trend = aggregation_service.calculate_sentiment_trend("sales-1", db, "review-neutral")
        self.assertEqual(neutral_trend["status"], "ok")
        self.assertEqual(neutral_trend["trend"], "stable")
        self.assertEqual(neutral_trend["first_period_positive"], 0.0)
        self.assertEqual(neutral_trend["second_period_positive"], 0.0)

        raw_trend = aggregation_service.calculate_sentiment_trend("sales-1", db, "review-raw")
        self.assertEqual(raw_trend["status"], "unavailable")
        self.assertEqual(raw_trend["reason"], "unanalyzed_reviews")
        self.assertIsNone(raw_trend["first_period_positive"])
        self.assertIsNone(raw_trend["second_period_positive"])

    def test_no_reviews_is_distinct_from_unanalyzed(self):
        db = FakeAggregationDB(
            review_rows=[("review-raw", None, date(2026, 11, 1))],
            last_sale=10,
            avg_prediction_by_freq={"D": 10},
        )
        no_review_trend = aggregation_service.calculate_sentiment_trend("sales-1", db, "review-empty")
        raw_trend = aggregation_service.calculate_sentiment_trend("sales-1", db, "review-raw")

        self.assertEqual(no_review_trend["status"], "unavailable")
        self.assertEqual(no_review_trend["reason"], "no_reviews")
        self.assertEqual(raw_trend["status"], "unavailable")
        self.assertEqual(raw_trend["reason"], "unanalyzed_reviews")
        self.assertNotEqual(no_review_trend["message"], raw_trend["message"])

        empty_metrics = aggregation_service.aggregate_product_metrics(
            "sales-1", db, scope="MAPPED_COMBINED", review_product_id="review-empty", frequency="D"
        )
        self.assertFalse(empty_metrics["sentiment_available"])
        self.assertEqual(empty_metrics["total_reviews"], 0)

    def test_keyword_available(self):
        db = FakeAggregationDB(
            review_rows=[("review-1", "negative", date(2026, 11, 20))],
            keyword_rows=[
                ("review-1", "lama", 4, "pengiriman"),
                ("review-1", "pecah", 9, "kemasan"),
            ],
            last_sale=10,
            avg_prediction_by_freq={"D": 10},
        )
        metrics = aggregation_service.aggregate_product_metrics(
            "sales-1", db, scope="MAPPED_COMBINED", review_product_id="review-1", frequency="D"
        )
        self.assertEqual(metrics["top_keyword"], "pecah")
        self.assertEqual(metrics["top_category"], "kemasan")
        self.assertNotEqual(metrics["top_keyword"], "umum")

    def test_keyword_unavailable_and_category_never_used_as_keyword(self):
        db_no_kw = FakeAggregationDB(
            review_rows=[("review-1", "negative", date(2026, 11, 20))],
            keyword_rows=[],
            last_sale=10,
            avg_prediction_by_freq={"D": 10},
        )
        metrics_no_kw = aggregation_service.aggregate_product_metrics(
            "sales-1", db_no_kw, scope="MAPPED_COMBINED", review_product_id="review-1", frequency="D"
        )
        self.assertIsNone(metrics_no_kw["top_keyword"])
        self.assertIsNone(metrics_no_kw["top_category"])

        # Category exists on KeywordSummary, but word is blank -> top_keyword must remain None.
        db_blank_word = FakeAggregationDB(
            review_rows=[("review-1", "negative", date(2026, 11, 20))],
            keyword_rows=[("review-1", "   ", 6, "pengiriman")],
            last_sale=10,
            avg_prediction_by_freq={"D": 10},
        )
        metrics_blank_word = aggregation_service.aggregate_product_metrics(
            "sales-1", db_blank_word, scope="MAPPED_COMBINED", review_product_id="review-1", frequency="D"
        )
        self.assertEqual(metrics_blank_word["top_category"], "pengiriman")
        self.assertIsNone(metrics_blank_word["top_keyword"])

    def test_sentiment_trend_sufficient_and_insufficient_without_split_fallback(self):
        anchor = date(2026, 11, 30)

        # Sufficient: 5 reviews in [anchor-59d, anchor-30d] (20% positive) vs 5 in [anchor-29d, anchor] (80% positive)
        improving_rows = (
            [("r-imp", "positive", anchor - timedelta(days=45))] * 1
            + [("r-imp", "negative", anchor - timedelta(days=45))] * 4
            + [("r-imp", "positive", anchor - timedelta(days=5))] * 4
            + [("r-imp", "negative", anchor - timedelta(days=5))] * 1
        )
        # Insufficient total (<10)
        too_few_rows = (
            [("r-few", "positive", anchor - timedelta(days=45))] * 4
            + [("r-few", "positive", anchor - timedelta(days=5))] * 4
        )
        # 12 canonical reviews all within last 10 days -> prior 30-day window empty -> MUST be insufficient_data (no split fallback)
        single_window_rows = [("r-one-win", "positive", anchor - timedelta(days=i)) for i in range(12)]
        # 10 canonical reviews total, but only 1 in prior 30-day window -> MUST be insufficient_data
        sparse_period_rows = (
            [("r-sparse", "positive", anchor - timedelta(days=45))] * 1
            + [("r-sparse", "negative", anchor - timedelta(days=5))] * 9
        )

        db = FakeAggregationDB(
            review_rows=improving_rows + too_few_rows + single_window_rows + sparse_period_rows
        )

        imp = aggregation_service.calculate_sentiment_trend("s1", db, "r-imp")
        self.assertEqual(imp["status"], "ok")
        self.assertEqual(imp["trend"], "improving")
        self.assertEqual(imp["first_period_positive"], 20.0)
        self.assertEqual(imp["second_period_positive"], 80.0)
        self.assertEqual(imp["delta"], 60.0)

        few = aggregation_service.calculate_sentiment_trend("s1", db, "r-few")
        self.assertEqual(few["status"], "insufficient_data")
        self.assertEqual(few["reason"], "insufficient_total_reviews")

        one_win = aggregation_service.calculate_sentiment_trend("s1", db, "r-one-win")
        self.assertEqual(one_win["status"], "insufficient_data")
        self.assertEqual(one_win["reason"], "insufficient_period_reviews")
        self.assertIsNone(one_win["first_period_positive"])
        self.assertIsNone(one_win["second_period_positive"])

        sparse = aggregation_service.calculate_sentiment_trend("s1", db, "r-sparse")
        self.assertEqual(sparse["status"], "insufficient_data")
        self.assertEqual(sparse["reason"], "insufficient_period_reviews")

    def test_no_fake_growth_fallback(self):
        db = FakeAggregationDB(last_sale=None, avg_prediction_by_freq={"D": None})

        for bad_context in (
            {"freq": "D"},
            {"freq": "D", "growth": None},
            {"freq": "D", "growth": math.nan},
            {"freq": "D", "growth": math.inf},
            {"freq": "D", "growth": True},
        ):
            with self.subTest(bad_context=bad_context):
                res = aggregation_service.aggregate_product_metrics(
                    "sales-1", db, scope="SALES_ONLY", frequency="D", forecast_context=bad_context
                )
                self.assertIsNone(res["growth_percentage"])
                self.assertEqual(res["forecast_trend"], "unavailable")

        # Legacy path without forecast_context and missing/zero sales must also stay unavailable (not 0.0)
        for last_sale, avg_pred in ((None, 10), (0, 10), (10, None)):
            db_legacy = FakeAggregationDB(last_sale=last_sale, avg_prediction_by_freq={"D": avg_pred})
            res = aggregation_service.aggregate_product_metrics(
                "sales-1", db_legacy, scope="SALES_ONLY", frequency="D"
            )
            self.assertIsNone(res["growth_percentage"])
            self.assertEqual(res["forecast_trend"], "unavailable")

    def test_get_weekly_forecast_data_never_queries_review_for_sales_product(self):
        db = FakeAggregationDB(
            sales_rows=[(date(2026, 11, 2), 5), (date(2026, 11, 9), 7)],
            review_rows=[("review-1", "positive", date(2026, 11, 2))],
        )
        df_prophet, df_weekly = aggregation_service.get_weekly_forecast_data("sales-1", db)
        self.assertFalse(df_prophet.empty)
        self.assertFalse(df_weekly.empty)
        self.assertFalse(any('FROM "Review"' in sql for sql, _ in db.queries))

        db_mapped = FakeAggregationDB(
            sales_rows=[(date(2026, 11, 2), 5), (date(2026, 11, 9), 7)],
            review_rows=[("review-1", "positive", date(2026, 11, 2))],
        )
        aggregation_service.get_weekly_forecast_data(
            "sales-1", db_mapped, scope="MAPPED_COMBINED", review_product_id="review-1"
        )
        review_queries = [params for sql, params in db_mapped.queries if 'FROM "Review"' in sql]
        self.assertEqual(review_queries, [{"pid": "review-1"}])


if __name__ == "__main__":
    unittest.main()
