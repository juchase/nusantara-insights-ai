import json
import unittest
from unittest.mock import patch

import requests
from sqlalchemy.exc import OperationalError
from sqlalchemy.pool import NullPool

from app.routes import health as health_route
from app.utils import db as app_db


class FakeResponse:
    def __init__(self, status_code=200, payload=None):
        self.status_code = status_code
        self._payload = payload
        self._json_error = payload is None

    def json(self):
        if self._json_error:
            raise ValueError("invalid json")
        return self._payload


class QueryCanceledError(Exception):
    pgcode = "57014"


class FakeTransaction:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeConnection:
    def __init__(self, error=None):
        self.statements = []
        self.error = error

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def begin(self):
        return FakeTransaction()

    def execute(self, statement):
        sql = str(statement)
        self.statements.append(sql)
        if self.error is not None and "SELECT 1" in sql:
            raise self.error
        return None


class FakeEngine:
    def __init__(self, connection):
        self.connection = connection

    def connect(self):
        return self.connection


class HealthEndpointTests(unittest.TestCase):
    def test_health_routes_are_registered(self):
        from app.main import app

        paths = app.openapi()["paths"]
        self.assertIn("/health", paths)
        self.assertIn("/ready", paths)

    def test_liveness_does_not_touch_database_or_lm_studio(self):
        with patch.object(health_route, "_check_database", side_effect=AssertionError("database must not run")), \
                patch.object(health_route, "_check_lm_studio", side_effect=AssertionError("llm must not run")):
            result = health_route.health()
        self.assertEqual(result, {"status": "ok", "service": "nusantara-insight-ai"})

    def test_ready_returns_ready_when_database_and_lm_studio_are_available(self):
        with patch.object(health_route, "_check_database", return_value={"status": "ok"}), \
                patch.object(
                    health_route,
                    "_check_lm_studio",
                    return_value={"status": "ok", "reason": None},
                ):
            response = health_route.readiness()
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(body["status"], "ready")
        self.assertTrue(body["model_ready"])
        self.assertEqual(body["checks"]["database"]["status"], "ok")
        self.assertEqual(body["checks"]["llm"]["status"], "ok")
        self.assertIsNone(body["checks"]["llm"]["reason"])

    def test_ready_returns_503_when_database_is_unavailable(self):
        with patch.object(
                health_route, "_check_database", return_value={"status": "unavailable"}), \
                patch.object(
                    health_route,
                    "_check_lm_studio",
                    return_value={"status": "ok", "reason": None},
                ):
            response = health_route.readiness()
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(body["status"], "not_ready")
        self.assertFalse(body["model_ready"])
        self.assertEqual(body["checks"]["database"]["status"], "unavailable")

    def test_ready_is_degraded_and_never_ready_when_lm_studio_is_unavailable(self):
        with patch.object(health_route, "_check_database", return_value={"status": "ok"}), \
                patch.object(
                    health_route,
                    "_check_lm_studio",
                    return_value={
                        "status": "unavailable",
                        "reason": "lm_studio_unreachable",
                    },
                ):
            response = health_route.readiness()
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(body["status"], "degraded")
        self.assertNotEqual(body["status"], "ready")
        self.assertFalse(body["model_ready"])
        self.assertEqual(body["checks"]["llm"]["status"], "unavailable")
        self.assertEqual(body["checks"]["llm"]["reason"], "lm_studio_unreachable")

    def test_lm_studio_model_not_loaded_is_reported_without_claiming_model_ready(self):
        response = FakeResponse(payload={"data": [{"id": "other-model"}]})
        with patch.object(health_route.requests, "get", return_value=response):
            check = health_route._check_lm_studio()
        self.assertEqual(
            check,
            {"status": "unavailable", "reason": "model_not_loaded"},
        )

    def test_lm_studio_transport_and_http_errors_are_classified(self):
        with patch.object(
                health_route.requests,
                "get",
                side_effect=requests.ConnectionError("connection refused"),
        ):
            self.assertEqual(
                health_route._check_lm_studio(),
                {"status": "unavailable", "reason": "lm_studio_unreachable"},
            )
        with patch.object(health_route.requests, "get", return_value=FakeResponse(status_code=503)):
            self.assertEqual(
                health_route._check_lm_studio(),
                {"status": "unavailable", "reason": "lm_studio_http_error"},
            )

    def test_database_check_sets_local_statement_timeout_and_succeeds(self):
        connection = FakeConnection()
        with patch.object(
                health_route,
                "_get_readiness_engine",
                return_value=FakeEngine(connection),
        ):
            result = health_route._check_database()
        self.assertEqual(result, {"status": "ok"})
        self.assertIn("SET LOCAL statement_timeout = 2000", connection.statements)
        self.assertIn("SELECT 1", connection.statements)

    def test_database_timeout_is_reported_with_safe_category(self):
        timeout_error = OperationalError(
            "SELECT 1",
            {},
            QueryCanceledError("canceling statement due to statement timeout"),
        )
        connection = FakeConnection(error=timeout_error)
        with patch.object(
                health_route,
                "_get_readiness_engine",
                return_value=FakeEngine(connection),
        ):
            result = health_route._check_database()
        self.assertEqual(
            result,
            {"status": "unavailable", "reason": "database_timeout"},
        )
        self.assertNotIn("canceling statement", json.dumps(result).lower())

    def test_database_generic_failure_hides_exception_details(self):
        connection = FakeConnection(error=RuntimeError("password=secret database failure"))
        with patch.object(
                health_route,
                "_get_readiness_engine",
                return_value=FakeEngine(connection),
        ):
            result = health_route._check_database()
        self.assertEqual(result, {"status": "unavailable"})
        self.assertNotIn("password", json.dumps(result).lower())

    def test_ready_returns_503_with_safe_timeout_category_when_database_times_out(self):
        with patch.object(
                health_route,
                "_check_database",
                return_value={"status": "unavailable", "reason": "database_timeout"},
        ), patch.object(
                health_route,
                "_check_lm_studio",
                return_value={"status": "ok", "reason": None},
        ):
            response = health_route.readiness()
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(body["status"], "not_ready")
        self.assertFalse(body["model_ready"])
        self.assertEqual(body["checks"]["database"]["status"], "unavailable")
        self.assertEqual(body["checks"]["database"]["reason"], "database_timeout")
        rendered = response.body.decode().lower()
        self.assertNotIn("canceling statement", rendered)
        self.assertNotIn("traceback", rendered)

    def test_readiness_engine_is_separate_from_business_engine(self):
        engine = health_route._get_readiness_engine()
        self.assertIsNot(engine, app_db.engine)
        self.assertIsNot(engine.pool, app_db.engine.pool)
        self.assertIsInstance(engine.pool, NullPool)
        self.assertEqual(engine.url, app_db.engine.url)

    def test_ready_response_contains_no_environment_or_exception_details(self):
        with patch.object(health_route, "_check_database", return_value={"status": "ok"}), \
                patch.object(
                    health_route,
                    "_check_lm_studio",
                    return_value={"status": "unavailable", "reason": "lm_studio_unreachable"},
                ):
            response = health_route.readiness()
        rendered = response.body.decode()
        self.assertNotIn("DATABASE_URL", rendered)
        self.assertNotIn("INTERNAL_API_SECRET", rendered)
        self.assertNotIn("password", rendered.lower())


if __name__ == "__main__":
    unittest.main()
