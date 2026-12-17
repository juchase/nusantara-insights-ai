import unittest
import contextlib
import io
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from app.routes import insight as insight_route
from app.services.canonical_insight_generator import CanonicalInsightError, resolve_adapter_mapping_context
from app.services.aggregation_service import aggregate_product_metrics, calculate_sentiment_trend
from app.services.product_mapping_service import (
    ProductMappingResolution,
    insight_scope_for_mapping_resolution,
    resolve_validated_product_mapping,
)


def valid_mapping_row(**overrides):
    values = {
        "mapping_id": "mapping-1",
        "mapping_owner": "owner-1",
        "review_product_id": "review-product-1",
        "sales_product_id": "sales-product-1",
        "review_dataset_id": "review-dataset-1",
        "sales_dataset_id": "sales-dataset-1",
        "version": 3,
        "validated_at": datetime(2026, 12, 1, tzinfo=timezone.utc),
        "validator_id": "validator-1",
        "sales_owner": "owner-1",
        "sales_product_dataset": "sales-dataset-1",
        "sales_dataset_owner": "owner-1",
        "sales_type": "SALES",
        "sales_status": "PROCESSED",
        "sales_rows_accepted": 12,
        "review_owner": "owner-1",
        "review_product_dataset": "review-dataset-1",
        "review_dataset_owner": "owner-1",
        "review_type": "REVIEW",
        "review_status": "PROCESSED",
        "review_rows_accepted": 12,
    }
    values.update(overrides)
    return tuple(values.values())


class Result:
    def __init__(self, rows=None, scalar=None, one=None):
        self.rows = rows or []
        self.scalar_value = scalar
        self.one_value = one

    def fetchall(self):
        return self.rows

    def fetchone(self):
        return self.one_value

    def scalar(self):
        return self.scalar_value


class MappingSession:
    def __init__(self, rows, status="VALIDATED"):
        self.rows = rows
        self.status = status
        self.statements = []

    def execute(self, statement, params=None):
        sql = str(statement)
        params = params or {}
        self.statements.append((sql, params))
        rows = self.rows if self.status == "VALIDATED" and "m.status='VALIDATED'" in sql else []
        rows = [row for row in rows
                if (params.get("product_mapping_id") is None or row[0] == params["product_mapping_id"])
                and (params.get("review_dataset_id") is None or row[4] == params["review_dataset_id"])
                and (params.get("sales_dataset_id") is None or row[5] == params["sales_dataset_id"])]
        return Result(rows=rows[:2])


class AggregationSession:
    def __init__(self):
        self.statements = []

    def execute(self, statement, params=None):
        sql = str(statement)
        params = params or {}
        self.statements.append((sql, params))
        if 'FROM "Review"' in sql:
            sentiment = next((name for name in ("positive", "negative", "neutral") if f"'{name}'" in sql), None)
            return Result(scalar={"positive": 2, "negative": 1, "neutral": 1}[sentiment])
        if 'FROM "KeywordSummary"' in sql:
            return Result(one=("refund", 4))
        if 'FROM "Sales"' in sql:
            return Result(scalar=4)
        if 'FROM "Prediction"' in sql:
            return Result(scalar=5)
        raise AssertionError(f"Unexpected query: {sql}")


class InsightSession:
    def __init__(self, existing_mapping=None):
        self.insert_params = None
        self.commits = 0
        self.rollbacks = 0
        self.existing_mapping = existing_mapping
        self.statements = []

    def execute(self, statement, params=None):
        sql = str(statement)
        params = params or {}
        self.statements.append((sql, params))
        if 'SELECT p.id, p."userId" FROM "Product" p' in sql:
            return Result(one=("sales-product-1", "owner-1"))
        if "SELECT p.name, p.\"userId\", d.type" in sql:
            return Result(one=("Produk contoh", "owner-1", "SALES"))
        if 'SELECT id FROM "ProductMapping"' in sql:
            return Result(one=self.existing_mapping)
        if 'INSERT INTO "Insight"' in sql:
            self.insert_params = params
            return Result()
        raise AssertionError(f"Unexpected query: {sql}")

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


class InsightMappingContractTests(unittest.TestCase):
    def test_mapping_resolver_accepts_only_fully_provenanced_owner_and_dataset_pair(self):
        valid_db = MappingSession([valid_mapping_row()])
        resolution = resolve_validated_product_mapping(valid_db, "sales-product-1", "owner-1")
        self.assertEqual(resolution.status, "RESOLVED")
        mapping = resolution.mapping
        self.assertIsNotNone(mapping)
        self.assertEqual(mapping.review_product_id, "review-product-1")
        self.assertEqual(mapping.mapping_id, "mapping-1")
        self.assertEqual(valid_db.statements[0][1], {
            "sales_product_id": "sales-product-1", "owner_user_id": "owner-1",
            "product_mapping_id": None, "review_dataset_id": None, "sales_dataset_id": None,
        })
        sql = valid_db.statements[0][0]
        self.assertNotIn("name", sql.lower())
        for guard in (
            "m.status='VALIDATED'", 'm."lastValidatedAt" IS NOT NULL',
            'm."lastValidatedByUserId" IS NOT NULL', "sd.type='SALES'",
            "rd.type='REVIEW'", "sd.status IN ('PROCESSED', 'PARTIAL')", "rd.status IN ('PROCESSED', 'PARTIAL')",
        ):
            self.assertIn(guard, sql)

        invalid_rows = [
            valid_mapping_row(mapping_owner="another-owner"),
            valid_mapping_row(review_owner="another-owner"),
            valid_mapping_row(review_product_dataset="other-dataset"),
            valid_mapping_row(sales_product_dataset="other-dataset"),
            valid_mapping_row(sales_dataset_owner="another-owner"),
            valid_mapping_row(review_type="SALES"),
            valid_mapping_row(review_status="PROCESSING"),
            valid_mapping_row(sales_status="PROCESSING"),
            valid_mapping_row(review_status="PARTIAL", review_rows_accepted=0),
            valid_mapping_row(sales_status="PARTIAL", sales_rows_accepted=0),
            valid_mapping_row(validator_id=None),
            valid_mapping_row(validated_at=None),
        ]
        for row in invalid_rows:
            with self.subTest(row=row):
                self.assertEqual(
                    resolve_validated_product_mapping(MappingSession([row]), "sales-product-1", "owner-1").status,
                    "NOT_FOUND",
                )

    def test_no_mapping_returns_not_found(self):
        resolution = resolve_validated_product_mapping(MappingSession([]), "sales-product-1", "owner-1")
        self.assertEqual(resolution.status, "NOT_FOUND")
        self.assertIsNone(resolution.mapping)

    def test_multiple_validated_mappings_across_datasets_are_ambiguous(self):
        rows = [
            valid_mapping_row(),
            valid_mapping_row(
                mapping_id="mapping-2",
                review_product_id="review-product-2",
                review_dataset_id="review-dataset-2",
                review_product_dataset="review-dataset-2",
            ),
        ]
        resolution = resolve_validated_product_mapping(MappingSession(rows), "sales-product-1", "owner-1")
        self.assertEqual(resolution.status, "AMBIGUOUS")
        self.assertIsNone(resolution.mapping)

    def test_explicit_mapping_id_resolves_the_requested_mapping(self):
        db = MappingSession([
            valid_mapping_row(),
            valid_mapping_row(
                mapping_id="mapping-2",
                review_product_id="review-product-2",
                review_dataset_id="review-dataset-2",
                review_product_dataset="review-dataset-2",
            ),
        ])
        resolution = resolve_validated_product_mapping(
            db, "sales-product-1", "owner-1", product_mapping_id="mapping-2",
        )
        self.assertEqual(resolution.status, "RESOLVED")
        self.assertEqual(resolution.mapping.mapping_id, "mapping-2")
        self.assertEqual(db.statements[0][1]["product_mapping_id"], "mapping-2")

    def test_explicit_dataset_pair_resolves_the_matching_mapping(self):
        db = MappingSession([
            valid_mapping_row(),
            valid_mapping_row(
                mapping_id="mapping-2",
                review_product_id="review-product-2",
                review_dataset_id="review-dataset-2",
                review_product_dataset="review-dataset-2",
            ),
        ])
        resolution = resolve_validated_product_mapping(
            db,
            "sales-product-1",
            "owner-1",
            review_dataset_id="review-dataset-2",
            sales_dataset_id="sales-dataset-1",
        )
        self.assertEqual(resolution.status, "RESOLVED")
        self.assertEqual(resolution.mapping.review_dataset_id, "review-dataset-2")

    def test_pending_rejected_and_revoked_mappings_are_not_resolved(self):
        for status in ("PENDING", "REJECTED", "REVOKED"):
            with self.subTest(status=status):
                resolution = resolve_validated_product_mapping(
                    MappingSession([valid_mapping_row()], status=status),
                    "sales-product-1",
                    "owner-1",
                )
                self.assertEqual(resolution.status, "NOT_FOUND")
                self.assertIsNone(resolution.mapping)

    def test_ambiguous_resolution_cannot_become_sales_only_scope(self):
        with self.assertRaisesRegex(RuntimeError, "(?i)more than one validated ProductMapping"):
            insight_scope_for_mapping_resolution(ProductMappingResolution(status="AMBIGUOUS"))
        self.assertEqual(
            insight_scope_for_mapping_resolution(ProductMappingResolution(status="NOT_FOUND")),
            "SALES_ONLY",
        )
        self.assertEqual(
            insight_scope_for_mapping_resolution(
                ProductMappingResolution(status="RESOLVED", mapping=resolve_validated_product_mapping(
                    MappingSession([valid_mapping_row()]), "sales-product-1", "owner-1",
                ).mapping)
            ),
            "MAPPED_COMBINED",
        )

    def test_dataset_pair_must_be_supplied_as_a_pair(self):
        with self.assertRaisesRegex(ValueError, "must be supplied together"):
            resolve_validated_product_mapping(
                MappingSession([]), "sales-product-1", review_dataset_id="review-dataset-1",
            )

    def test_adapter_context_sales_only_skips_mapping_resolution(self):
        scope, mapping_id = resolve_adapter_mapping_context(
            InsightSession(), "sales-product-1", "owner-1", "SALES_ONLY", None,
        )
        self.assertEqual((scope, mapping_id), ("SALES_ONLY", None))

    def test_adapter_context_requires_explicit_mapping_id_for_combined_scope(self):
        with self.assertRaises(CanonicalInsightError) as raised:
            resolve_adapter_mapping_context(
                InsightSession(), "sales-product-1", "owner-1", "MAPPED_COMBINED", None,
            )
        self.assertEqual(raised.exception.code, "MAPPING_CONTEXT_REQUIRED")

    def test_implicit_ambiguous_context_returns_conflict(self):
        with self.assertRaises(CanonicalInsightError) as raised:
            resolve_adapter_mapping_context(
                InsightSession(), "sales-product-1", "owner-1", None, None,
                resolver=lambda *args: ProductMappingResolution(status="AMBIGUOUS"),
            )
        self.assertEqual(raised.exception.status_code, 409)

    def test_explicit_mapping_context_is_forwarded_to_canonical_service(self):
        db = InsightSession()
        result = type("Result", (), {"response": {"scope": "MAPPED_COMBINED"}, "product_name": "Produk", "owner_user_id": "owner-1", "risk_level": "low"})()
        with patch.object(insight_route.os, "getenv", return_value="internal-test-secret"), \
            patch.object(insight_route, "resolve_adapter_mapping_context", return_value=("MAPPED_COMBINED", "mapping-2")), \
            patch.object(insight_route, "generate_canonical_insight", return_value=result) as generate:
            response = insight_route.generate_insight_from_saved_forecast(
                "sales-product-1",
                payload={"frequency": "D", "scope": "MAPPED_COMBINED", "productMappingId": "mapping-2"},
                x_internal_api_secret="internal-test-secret", db=db,
            )
        self.assertEqual(response, {"scope": "MAPPED_COMBINED"})
        self.assertEqual(generate.call_args.args[1].product_mapping_id, "mapping-2")

    def test_sales_only_aggregation_never_queries_reviews_and_marks_sentiment_unavailable(self):
        db = AggregationSession()
        result = aggregate_product_metrics("sales-product-1", db, scope="SALES_ONLY")

        self.assertEqual(result["scope"], "SALES_ONLY")
        self.assertFalse(result["sentiment_available"])
        self.assertIsNone(result["positive_percentage"])
        self.assertIsNone(result["negative_percentage"])
        self.assertIsNone(result["neutral_percentage"])
        self.assertIsNone(result["total_reviews"])
        self.assertTrue(all('FROM "Review"' not in sql and 'FROM "KeywordSummary"' not in sql
                            for sql, _ in db.statements))

    def test_mapped_aggregation_reads_only_the_mapped_review_product(self):
        db = AggregationSession()
        result = aggregate_product_metrics(
            "sales-product-1", db, scope="MAPPED_COMBINED", review_product_id="review-product-1",
        )

        self.assertTrue(result["sentiment_available"])
        self.assertEqual(result["total_reviews"], 4)
        self.assertEqual(result["positive_percentage"], 50.0)
        review_params = [params for sql, params in db.statements
                         if 'FROM "Review"' in sql or 'FROM "KeywordSummary"' in sql]
        self.assertTrue(review_params)
        self.assertTrue(all(params == {"pid": "review-product-1"} for params in review_params))

    def test_unmapped_trend_does_not_query_reviews(self):
        db = AggregationSession()
        result = calculate_sentiment_trend("sales-product-1", db)
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(db.statements, [])

    def test_mapped_trend_with_no_canonical_sentiment_is_unavailable(self):
        db = AggregationSession()
        result = calculate_sentiment_trend("sales-product-1", db, "review-product-1")
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(len(db.statements), 1)
        self.assertEqual(db.statements[0][1], {"pid": "review-product-1"})

if __name__ == "__main__":
    unittest.main()
