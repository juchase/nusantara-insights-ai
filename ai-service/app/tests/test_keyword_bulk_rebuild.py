import contextlib
import io
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routes import keyword as keyword_route
from app.services import keyword_service


class FakeResult:
    def __init__(self, rows):
        self.rows = rows

    def fetchall(self):
        return self.rows

    def fetchone(self):
        return self.rows[0] if self.rows else None


class FakeSession:
    def __init__(self, product_ids=None, product_type="REVIEW"):
        self.product_ids = product_ids or []
        self.product_type = product_type
        self.statements = []
        self.commits = 0
        self.rollbacks = 0
        self.closed = False

    def execute(self, statement, params=None):
        sql = str(statement)
        self.statements.append(sql)
        if 'SELECT d.type FROM "Product"' in sql:
            return FakeResult([(self.product_type,)])
        if 'SELECT p.id FROM "Product"' in sql:
            return FakeResult([(product_id,) for product_id in self.product_ids])
        if 'SELECT p.name, d.type FROM "Product"' in sql:
            return FakeResult([("fixture product", self.product_type)])
        if 'SELECT "reviewText" FROM "Review"' in sql:
            return FakeResult([])
        return FakeResult([])

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1

    def close(self):
        self.closed = True


class KeywordBulkRebuildTests(unittest.TestCase):
    def setUp(self):
        self.stdout = io.StringIO()
        self.stdout_redirect = contextlib.redirect_stdout(self.stdout)
        self.stdout_redirect.__enter__()
        self.addCleanup(self.stdout_redirect.__exit__, None, None, None)

    def test_per_product_route_authenticates_checks_review_and_calls_service(self):
        app = FastAPI()
        app.include_router(keyword_route.router)
        db = FakeSession(product_type="REVIEW")
        with patch.dict("os.environ", {"INTERNAL_API_SECRET": "test-keyword-secret"}), \
             patch.object(keyword_route, "SessionLocal", return_value=db), \
             patch.object(keyword_route, "update_keyword_summary", return_value=True) as update:
            response = TestClient(app).post(
                "/update-keyword-summary/review-1",
                headers={"x-internal-api-secret": "test-keyword-secret"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok", "product_id": "review-1"})
        self.assertTrue(any('JOIN "Dataset"' in statement for statement in db.statements))
        update.assert_called_once_with("review-1")
        self.assertTrue(db.closed)

    def test_per_product_route_rejects_sales_before_keyword_write(self):
        app = FastAPI()
        app.include_router(keyword_route.router)
        db = FakeSession(product_type="SALES")
        with patch.dict("os.environ", {"INTERNAL_API_SECRET": "test-keyword-secret"}), \
             patch.object(keyword_route, "SessionLocal", return_value=db), \
             patch.object(keyword_route, "update_keyword_summary") as update:
            response = TestClient(app).post(
                "/update-keyword-summary/sales-1",
                headers={"x-internal-api-secret": "test-keyword-secret"},
            )

        self.assertEqual(response.status_code, 422)
        update.assert_not_called()
        self.assertTrue(db.closed)

    def test_bulk_selects_only_review_products_and_reports_each_result(self):
        db = FakeSession(product_ids=["review-1", "review-2"])
        outcomes = {"review-1": True, "review-2": False}
        with patch.object(keyword_service, "SessionLocal", return_value=db), patch.object(
            keyword_service, "update_keyword_summary", side_effect=lambda pid: outcomes[pid]
        ):
            result = keyword_service.update_all_products()

        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["updated"], 1)
        self.assertEqual(result["failed"], 1)
        self.assertEqual(result["results"], [
            {"product_id": "review-1", "status": "success"},
            {"product_id": "review-2", "status": "failed"},
        ])
        bulk_query = db.statements[0]
        self.assertIn('JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"', bulk_query)
        self.assertIn("WHERE d.type='REVIEW'", bulk_query)
        self.assertFalse(any('"Insight"' in sql for sql in db.statements))

    def test_per_product_rebuild_only_reads_review_and_writes_keyword_summary(self):
        db = FakeSession(product_type="REVIEW")
        with patch.object(keyword_service, "SessionLocal", return_value=db):
            result = keyword_service.update_keyword_summary("review-1")

        self.assertTrue(result)
        self.assertEqual(db.commits, 1)
        self.assertTrue(any('DELETE FROM "KeywordSummary"' in sql for sql in db.statements))
        self.assertFalse(any('"Insight"' in sql for sql in db.statements))

    def test_sales_and_legacy_unclassified_are_rejected_before_keyword_write(self):
        for product_type in ("SALES", "LEGACY_UNCLASSIFIED"):
            db = FakeSession(product_type=product_type)
            with self.subTest(product_type=product_type), patch.object(
                keyword_service, "SessionLocal", return_value=db
            ):
                result = keyword_service.update_keyword_summary("not-review")
            self.assertFalse(result)
            self.assertEqual(db.commits, 0)
            self.assertFalse(any('"Review"' in sql and "SELECT" in sql for sql in db.statements))
            self.assertFalse(any('"KeywordSummary"' in sql for sql in db.statements))
            self.assertFalse(any('"Insight"' in sql for sql in db.statements))

    def test_insight_states_are_outside_bulk_keyword_write_scope(self):
        db = FakeSession(product_ids=["review-1"])
        with patch.object(keyword_service, "SessionLocal", return_value=db), patch.object(
            keyword_service, "update_keyword_summary", return_value=True
        ):
            # The bulk path receives no Insight state and emits no Insight SQL,
            # so mapped, legacy, stale, and inactive Insight records are untouched.
            result = keyword_service.update_all_products()

        self.assertEqual(result["status"], "success")
        self.assertFalse(any('"Insight"' in sql for sql in db.statements))


if __name__ == "__main__":
    unittest.main()
