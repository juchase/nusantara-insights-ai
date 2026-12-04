import contextlib
import io
import unittest
from datetime import datetime, timezone

from app.services.demand_service import (
    _load_review_daily_for_sales_product,
    _resolve_validated_review_product_id,
)
from app.services.product_mapping_service import AmbiguousProductMappingError


class FakeResult:
    def __init__(self, rows):
        self.rows = rows

    def fetchall(self):
        return self.rows


class FakeSession:
    def __init__(self, mapping_rows=None, review_rows=None, mapping_error=False):
        self.mapping_rows = mapping_rows or []
        self.review_rows = review_rows or []
        self.mapping_error = mapping_error
        self.statements = []
        self.params = []
        self.rollbacks = 0

    def execute(self, statement, params=None):
        sql = str(statement)
        self.statements.append(sql)
        self.params.append(params or {})
        if 'FROM "ProductMapping" m' in sql:
            if self.mapping_error:
                raise RuntimeError("mapping query failed")
            return FakeResult(self.mapping_rows)
        if 'FROM "Review"' in sql:
            return FakeResult(self.review_rows)
        raise AssertionError(f"Unexpected query: {sql}")

    def rollback(self):
        self.rollbacks += 1


def mapping_row(review_product_id="review-product-1", sales_product_id="sales-product-1"):
    return (
        "mapping-1", "owner-1", review_product_id, sales_product_id,
        "review-dataset-1", "sales-dataset-1", 1,
        datetime(2026, 12, 1, tzinfo=timezone.utc), "validator-1",
        "owner-1", "sales-dataset-1", "owner-1", "SALES", "PROCESSED",
        "owner-1", "review-dataset-1", "owner-1", "REVIEW", "PROCESSED",
    )


class DemandReviewMappingTests(unittest.TestCase):
    def setUp(self):
        self.stdout = contextlib.redirect_stdout(io.StringIO())
        self.stdout.__enter__()
        self.addCleanup(self.stdout.__exit__, None, None, None)

    def test_validated_mapping_uses_mapped_review_product(self):
        db = FakeSession(mapping_rows=[mapping_row()], review_rows=[("review-day", 3, 2, 1)])
        rows = _load_review_daily_for_sales_product(db, "sales-product-1")

        self.assertEqual(rows, [("review-day", 3, 2, 1)])
        self.assertEqual(db.params[0], {
            "sales_product_id": "sales-product-1", "owner_user_id": None,
            "product_mapping_id": None, "review_dataset_id": None, "sales_dataset_id": None,
        })
        self.assertEqual(db.params[1], {"review_product_id": "review-product-1"})
        self.assertNotEqual(db.params[1]["review_product_id"], "sales-product-1")
        review_query = db.statements[1]
        self.assertIn('WHERE "productId" = :review_product_id', review_query)
        self.assertNotIn("name", review_query.lower())

    def test_missing_or_nonvalidated_mapping_falls_back_without_review_query(self):
        # The query itself only returns rows satisfying the guarded SQL. A
        # missing, PENDING, REVOKED, wrong-role, or cross-owner mapping yields
        # no row and therefore does not trigger a Review read.
        for result_rows in ([],):
            db = FakeSession(mapping_rows=result_rows)
            self.assertEqual(_load_review_daily_for_sales_product(db, "sales-product-1"), [])
            self.assertEqual(len(db.statements), 1)
            self.assertIn("m.status='VALIDATED'", db.statements[0])
            self.assertIn('m."lastValidatedAt" IS NOT NULL', db.statements[0])
            self.assertIn('m."lastValidatedByUserId" IS NOT NULL', db.statements[0])
            self.assertIn("sd.type='SALES'", db.statements[0])
            self.assertIn("rd.type='REVIEW'", db.statements[0])
            self.assertIn('m."ownerUserId"=sp."userId"', db.statements[0])
            self.assertIn('m."ownerUserId"=rp."userId"', db.statements[0])

    def test_ambiguous_mapping_fails_closed(self):
        db = FakeSession(mapping_rows=[
            mapping_row("review-a"),
            (
                "mapping-2", "owner-1", "review-b", "sales-product-1",
                "review-dataset-2", "sales-dataset-1", 1,
                datetime(2026, 12, 1, tzinfo=timezone.utc), "validator-1",
                "owner-1", "sales-dataset-1", "owner-1", "SALES", "PROCESSED",
                "owner-1", "review-dataset-2", "owner-1", "REVIEW", "PROCESSED",
            ),
        ])
        with self.assertRaises(AmbiguousProductMappingError):
            _resolve_validated_review_product_id(db, "sales-product-1")
        self.assertEqual(len(db.statements), 1)

    def test_mapping_query_error_does_not_assume_sales_only_and_rolls_back_failed_read(self):
        db = FakeSession(mapping_error=True)
        with self.assertRaisesRegex(RuntimeError, "refusing Sales-only fallback"):
            _load_review_daily_for_sales_product(db, "sales-product-1")
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(len(db.statements), 1)


if __name__ == "__main__":
    unittest.main()
