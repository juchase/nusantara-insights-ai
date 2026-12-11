import contextlib
import io
import hashlib
import json
import unittest
from types import SimpleNamespace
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
    def __init__(self, product_ids=None, product_type="REVIEW", reviews=None, fail_write=False,
                 stage_claim=None, attempt_claim=None):
        self.product_ids = product_ids or []
        self.product_type = product_type
        self.statements = []
        self.executions = []
        self.commits = 0
        self.rollbacks = 0
        self.closed = False
        self.reviews = reviews or []
        self.fail_write = fail_write
        self.insert_attempts = 0
        self.stage_claim = stage_claim or {
            "stage_id": "stage-1", "product_id": "review-1", "input_fingerprint": "a" * 64,
            "retry_cycle": 1, "attempt_number": 1, "worker_token": "token-1",
        }
        self.attempt_claim = attempt_claim or {
            "stage_id": "stage-1", "retry_cycle": 1,
            "attempt_number": 1, "worker_token": "token-1",
        }

    def execute(self, statement, params=None):
        sql = str(statement)
        self.statements.append(sql)
        self.executions.append((sql, params))
        if 'SELECT d.type FROM "Product"' in sql:
            return FakeResult([(self.product_type,)])
        if 'SELECT p.id FROM "Product"' in sql:
            return FakeResult([(product_id,) for product_id in self.product_ids])
        if 'SELECT p.name, d.type FROM "Product"' in sql:
            return FakeResult([("fixture product", self.product_type)])
        if 'SELECT id, "reviewText", sentiment FROM "Review"' in sql:
            return FakeResult(self.reviews)
        if 'FROM "DatasetProcessingStage" s' in sql:
            matches = all(params.get(key) == value for key, value in self.stage_claim.items())
            return FakeResult([("stage-1",)] if matches else [])
        if 'FROM "DatasetProcessingStageAttempt" a' in sql:
            matches = all(params.get(key) == value for key, value in self.attempt_claim.items())
            return FakeResult([("attempt-1",)] if matches else [])
        if 'INSERT INTO "KeywordSummary"' in sql and self.fail_write:
            self.insert_attempts += 1
            raise RuntimeError("write failed")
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
        fingerprint = "a" * 64
        claim = {"stage_id": "stage-1", "retry_cycle": 2,
                 "attempt_number": 1, "worker_token": "worker-token"}
        with patch.dict("os.environ", {"INTERNAL_API_SECRET": "test-keyword-secret"}), \
             patch.object(keyword_route, "SessionLocal", return_value=db), \
             patch.object(keyword_route, "update_keyword_summary", return_value=True) as update:
            response = TestClient(app).post(
                "/update-keyword-summary/review-1",
                headers={"x-internal-api-secret": "test-keyword-secret"},
                json={"input_fingerprint": fingerprint, **claim},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok", "product_id": "review-1", "result": True})
        self.assertTrue(any('JOIN "Dataset"' in statement for statement in db.statements))
        update.assert_called_once_with(
            "review-1", expected_fingerprint=fingerprint,
            stage_claim={"stage_id": "stage-1", "retry_cycle": 2,
                         "attempt_number": 1, "worker_token": "worker-token"},
        )
        self.assertTrue(db.closed)

    def test_stage_route_rejects_missing_or_malformed_fingerprint_before_database_or_service(self):
        app = FastAPI()
        app.include_router(keyword_route.router)
        for payload in (None, [], {}, {"input_fingerprint": 123}, {"input_fingerprint": ""},
                        {"input_fingerprint": "A" * 64}, {"input_fingerprint": "not-a-sha256"}):
            with self.subTest(payload=payload), \
                 patch.dict("os.environ", {"INTERNAL_API_SECRET": "test-keyword-secret"}), \
                 patch.object(keyword_route, "SessionLocal") as session_factory, \
                 patch.object(keyword_route, "update_keyword_summary") as update:
                response = TestClient(app).post(
                    "/update-keyword-summary/review-1",
                    headers={"x-internal-api-secret": "test-keyword-secret"},
                    json=payload,
                )
            self.assertEqual(response.status_code, 422)
            self.assertEqual(response.json()["detail"]["code"], "invalid_input_fingerprint")
            session_factory.assert_not_called()
            update.assert_not_called()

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
                json={"input_fingerprint": "a" * 64, "stage_id": "stage-1",
                      "retry_cycle": 1, "attempt_number": 1, "worker_token": "token-1"},
            )

        self.assertEqual(response.status_code, 422)
        update.assert_not_called()
        self.assertTrue(db.closed)

    def test_route_returns_structured_fingerprint_mismatch_and_transient_errors(self):
        app = FastAPI()
        app.include_router(keyword_route.router)
        for error, status in [
            (keyword_service.KeywordProcessingError("input_fingerprint_mismatch", 409, True), 409),
            (keyword_service.KeywordProcessingError("stale_claim", 409, True), 409),
            (keyword_service.KeywordProcessingError("database_unavailable", 503, False), 503),
        ]:
            db = FakeSession(product_type="REVIEW")
            with patch.dict("os.environ", {"INTERNAL_API_SECRET": "test-keyword-secret"}), \
                 patch.object(keyword_route, "SessionLocal", return_value=db), \
                 patch.object(keyword_route, "update_keyword_summary", side_effect=error):
                response = TestClient(app).post(
                    "/update-keyword-summary/review-1",
                    headers={"x-internal-api-secret": "test-keyword-secret"},
                    json={"input_fingerprint": "a" * 64, "stage_id": "stage-1",
                          "retry_cycle": 1, "attempt_number": 1, "worker_token": "token-1"},
                )
            self.assertEqual(response.status_code, status)
            self.assertEqual(response.json()["detail"]["code"], error.code)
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

    def test_python_fingerprint_matches_javascript_canonical_fixture(self):
        reviews = [
            {"id": "r1", "reviewText": "lama", "sentiment": "neutral"},
            {"id": "r2", "reviewText": "kurang enak", "sentiment": "negative"},
        ]
        expected = hashlib.sha256(json.dumps({
            "productName": "Kopi A", "reviews": reviews,
        }, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
        self.assertEqual(expected, "35cb06e81f5fd10dbe7b00a9ab2d17538e78eee2ae4b4a076c281c0e88fbafdb")
        self.assertEqual(keyword_service.keyword_input_fingerprint("Kopi A", reviews), expected)
        self.assertNotEqual(keyword_service.keyword_input_fingerprint("Kopi B", reviews), expected)

    def test_mismatch_rolls_back_before_keyword_writes(self):
        db = FakeSession(reviews=[("r1", "lama", "neutral")])
        with patch.object(keyword_service, "SessionLocal", return_value=db):
            with self.assertRaises(keyword_service.KeywordProcessingError) as raised:
                keyword_service.update_keyword_summary("review-1", expected_fingerprint="stale")
        self.assertEqual(raised.exception.code, "input_fingerprint_mismatch")
        self.assertEqual(db.rollbacks, 1)
        self.assertFalse(any('DELETE FROM "KeywordSummary"' in sql or 'INSERT INTO "KeywordSummary"' in sql for sql in db.statements))

    def test_sqlalchemy_advisory_lock_and_writes_share_one_session(self):
        db = FakeSession(reviews=[])
        with patch.object(keyword_service, "SessionLocal", return_value=db):
            keyword_service.update_keyword_summary("review-1", expected_fingerprint=keyword_service.keyword_input_fingerprint("fixture product", []))
        lock_index = next(i for i, sql in enumerate(db.statements) if "pg_advisory_xact_lock" in sql)
        product_read_index = next(i for i, sql in enumerate(db.statements) if 'SELECT p.name, d.type FROM "Product"' in sql)
        review_read_index = next(i for i, sql in enumerate(db.statements) if 'SELECT id, "reviewText", sentiment FROM "Review"' in sql)
        delete_index = next(i for i, sql in enumerate(db.statements) if 'DELETE FROM "KeywordSummary"' in sql)
        self.assertLess(lock_index, product_read_index)
        self.assertLess(lock_index, review_read_index)
        self.assertLess(lock_index, delete_index)
        lock_sql, lock_params = db.executions[lock_index]
        self.assertIn("hashtextextended(:product_id, 9102)", lock_sql)
        self.assertEqual(lock_params, {"product_id": "review-1"})
        self.assertTrue(db.commits == 1 and db.closed)

    def test_active_stage_cycle_attempt_and_token_are_locked_before_keyword_write(self):
        reviews = []
        fingerprint = keyword_service.keyword_input_fingerprint("fixture product", reviews)
        identity = {"stage_id": "stage-1", "retry_cycle": 3,
                    "attempt_number": 2, "worker_token": "active-token"}
        db = FakeSession(stage_claim={
            "stage_id": "stage-1", "product_id": "review-1", "input_fingerprint": fingerprint,
            "retry_cycle": 3, "attempt_number": 2, "worker_token": "active-token",
        }, attempt_claim={
            "stage_id": "stage-1", "retry_cycle": 3,
            "attempt_number": 2, "worker_token": "active-token",
        })
        with patch.object(keyword_service, "SessionLocal", return_value=db):
            result = keyword_service.update_keyword_summary(
                "review-1", expected_fingerprint=fingerprint, stage_claim=identity,
            )

        self.assertTrue(result)
        advisory_lock = next(i for i, sql in enumerate(db.statements) if "pg_advisory_xact_lock" in sql)
        stage_lock = next(i for i, sql in enumerate(db.statements) if 'FROM "DatasetProcessingStage" s' in sql)
        attempt_lock = next(i for i, sql in enumerate(db.statements) if 'FROM "DatasetProcessingStageAttempt" a' in sql)
        delete_index = next(i for i, sql in enumerate(db.statements) if 'DELETE FROM "KeywordSummary"' in sql)
        self.assertLess(advisory_lock, stage_lock)
        self.assertLess(stage_lock, attempt_lock)
        self.assertLess(attempt_lock, delete_index)
        self.assertIn('s."stageType" = \'KEYWORD_SUMMARY\'', db.statements[stage_lock])
        self.assertIn('s.status = \'PROCESSING\'', db.statements[stage_lock])
        self.assertIn('FOR UPDATE OF s', db.statements[stage_lock])
        self.assertIn('s."leaseExpiresAt" > clock_timestamp()', db.statements[stage_lock])
        self.assertIn("a.status = 'RUNNING'", db.statements[attempt_lock])
        self.assertIn('FOR UPDATE OF a', db.statements[attempt_lock])
        self.assertEqual(db.commits, 1)

    def test_stale_cycle_token_attempt_and_late_response_never_write(self):
        fingerprint = keyword_service.keyword_input_fingerprint("fixture product", [])
        active = {"stage_id": "stage-1", "product_id": "review-1", "input_fingerprint": fingerprint,
                  "retry_cycle": 2, "attempt_number": 2, "worker_token": "new-token"}
        active_attempt = {"stage_id": "stage-1", "retry_cycle": 2,
                          "attempt_number": 2, "worker_token": "new-token"}
        stale_claims = [
            ({"stage_id": "stage-1", "retry_cycle": 1, "attempt_number": 1, "worker_token": "old-token"}, active, active_attempt),
            ({"stage_id": "stage-1", "retry_cycle": 2, "attempt_number": 2, "worker_token": "old-token"}, active, active_attempt),
            ({"stage_id": "stage-1", "retry_cycle": 2, "attempt_number": 1, "worker_token": "new-token"}, active, active_attempt),
            ({"stage_id": "stage-1", "retry_cycle": 2, "attempt_number": 2, "worker_token": "new-token"}, active, {**active_attempt, "status": "SUCCEEDED"}),
        ]
        for identity, active_stage, active_attempt_state in stale_claims:
            db = FakeSession(stage_claim=active_stage, attempt_claim=active_attempt_state)
            with self.subTest(identity=identity), patch.object(keyword_service, "SessionLocal", return_value=db):
                with self.assertRaises(keyword_service.KeywordProcessingError) as raised:
                    keyword_service.update_keyword_summary(
                        "review-1", expected_fingerprint=fingerprint, stage_claim=identity,
                    )
            self.assertEqual(raised.exception.code, "stale_claim")
            self.assertEqual(db.rollbacks, 1)
            self.assertEqual(db.commits, 0)
            self.assertFalse(any('DELETE FROM "KeywordSummary"' in sql or 'INSERT INTO "KeywordSummary"' in sql
                                 for sql in db.statements))

    def test_late_nlp_result_after_manual_retry_is_rejected_before_write(self):
        reviews = [("r1", "pengiriman lama", "negative")]
        fingerprint = keyword_service.keyword_input_fingerprint(
            "fixture product", [{"id": "r1", "reviewText": "pengiriman lama", "sentiment": "negative"}],
        )
        db = FakeSession(reviews=reviews, stage_claim={
            "stage_id": "stage-1", "product_id": "review-1", "input_fingerprint": fingerprint,
            "retry_cycle": 1, "attempt_number": 1, "worker_token": "old-token",
        }, attempt_claim={
            "stage_id": "stage-1", "retry_cycle": 1,
            "attempt_number": 1, "worker_token": "old-token",
        })

        def delayed_nlp(_text):
            # Simulate Manual Retry winning the Stage row lock while NLP is in flight.
            db.stage_claim["retry_cycle"] = 2
            db.stage_claim["attempt_number"] = 0
            db.stage_claim["worker_token"] = None
            db.attempt_claim["status"] = "FAILED"
            return [SimpleNamespace(lemma_="rusak")]

        with patch.object(keyword_service, "SessionLocal", return_value=db), \
             patch.object(keyword_service, "nlp", side_effect=delayed_nlp):
            with self.assertRaises(keyword_service.KeywordProcessingError) as raised:
                keyword_service.update_keyword_summary(
                    "review-1", expected_fingerprint=fingerprint,
                    stage_claim={"stage_id": "stage-1", "retry_cycle": 1,
                                 "attempt_number": 1, "worker_token": "old-token"},
                )
        self.assertEqual(raised.exception.code, "stale_claim")
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)
        self.assertFalse(any('DELETE FROM "KeywordSummary"' in sql or 'INSERT INTO "KeywordSummary"' in sql
                             for sql in db.statements))

    def test_stage_claim_is_required_and_route_rejects_missing_claim(self):
        app = FastAPI()
        app.include_router(keyword_route.router)
        with patch.dict("os.environ", {"INTERNAL_API_SECRET": "test-keyword-secret"}), \
             patch.object(keyword_route, "SessionLocal") as session_factory, \
             patch.object(keyword_route, "update_keyword_summary") as update:
            response = TestClient(app).post(
                "/update-keyword-summary/review-1",
                headers={"x-internal-api-secret": "test-keyword-secret"},
                json={"input_fingerprint": "a" * 64},
            )
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["detail"]["code"], "invalid_stage_claim")
        session_factory.assert_not_called()
        update.assert_not_called()

    def test_route_returns_structured_stale_claim_error(self):
        app = FastAPI()
        app.include_router(keyword_route.router)
        db = FakeSession(product_type="REVIEW")
        claim = {"stage_id": "stage-1", "retry_cycle": 1,
                 "attempt_number": 1, "worker_token": "token-1"}
        error = keyword_service.KeywordProcessingError("stale_claim", 409, True)
        with patch.dict("os.environ", {"INTERNAL_API_SECRET": "test-keyword-secret"}), \
             patch.object(keyword_route, "SessionLocal", return_value=db), \
             patch.object(keyword_route, "update_keyword_summary", side_effect=error):
            response = TestClient(app).post(
                "/update-keyword-summary/review-1",
                headers={"x-internal-api-secret": "test-keyword-secret"},
                json={"input_fingerprint": "a" * 64, **claim},
            )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["detail"], {"code": "stale_claim", "permanent": True})
        self.assertTrue(db.closed)

    def test_write_failure_rolls_back_and_propagates_transient_error(self):
        db = FakeSession(reviews=[("r1", "pengiriman lama", "negative")], fail_write=True)
        with patch.object(keyword_service, "SessionLocal", return_value=db), patch.object(
            keyword_service, "nlp", side_effect=lambda text: [SimpleNamespace(lemma_="rusak")]
        ):
            with self.assertRaises(keyword_service.KeywordProcessingError) as raised:
                keyword_service.update_keyword_summary("review-1")
        self.assertEqual(raised.exception.code, "keyword_processing_failed")
        self.assertFalse(raised.exception.permanent)
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)
        self.assertEqual(db.insert_attempts, 1)
        self.assertTrue(db.closed)

    def test_nlp_failure_rolls_back_before_delete(self):
        db = FakeSession(reviews=[("r1", "lama", "neutral")])
        with patch.object(keyword_service, "SessionLocal", return_value=db), patch.object(keyword_service, "nlp", side_effect=RuntimeError("model unavailable")):
            with self.assertRaises(keyword_service.KeywordProcessingError) as raised:
                keyword_service.update_keyword_summary("review-1")
        self.assertEqual(raised.exception.code, "keyword_dependency_unavailable")
        self.assertFalse(any('DELETE FROM "KeywordSummary"' in sql for sql in db.statements))
        self.assertEqual(db.rollbacks, 1)

    def test_sales_and_legacy_unclassified_are_rejected_before_keyword_write(self):
        for product_type in ("SALES", "LEGACY_UNCLASSIFIED"):
            db = FakeSession(product_type=product_type)
            with self.subTest(product_type=product_type), patch.object(
                keyword_service, "SessionLocal", return_value=db
            ):
                with self.assertRaises(keyword_service.KeywordProcessingError):
                    keyword_service.update_keyword_summary("not-review")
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
