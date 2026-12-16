"""Opt-in PostgreSQL integration tests for the MF02 Insight Outbox producer.

Run manually from ``ai-service`` with ``MF02_RUN_OUTBOX_INTEGRATION=1`` and
``DATABASE_URL`` set to the approved MF-02 test database. Without opt-in this
module does not create an engine or connect to PostgreSQL.
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from app.tests.mf02_test_target import EXPECTED, normalize_database_url


MANIFEST_DIRECTORY = Path(tempfile.gettempdir()) / "nusantara-mf02-outbox-fixtures"


_normalize_database_url = normalize_database_url


def _normalize_admin_database_url(raw_url: str) -> str:
    parsed = urlsplit(raw_url)
    query = [(key, value) for key, value in parse_qsl(parsed.query, keep_blank_values=True)
             if key.lower() != "schema"]
    return urlunsplit(("postgresql+psycopg2", parsed.netloc, parsed.path, urlencode(query), parsed.fragment))


class DatabaseUrlNormalizationTests(unittest.TestCase):
    def test_normalized_url_selects_psycopg2_without_connecting(self):
        from sqlalchemy.engine import make_url

        url = (f"postgresql://{EXPECTED['role']}:placeholder@{EXPECTED['host']}:{EXPECTED['port']}/"
               f"{EXPECTED['database']}?schema=public&connect_timeout=5")

        normalized = _normalize_database_url(url)

        self.assertEqual(urlsplit(normalized).scheme, "postgresql+psycopg2")
        self.assertEqual(make_url(normalized).drivername, "postgresql+psycopg2")
        self.assertEqual(urlsplit(normalized).query, "connect_timeout=5")

    def test_admin_url_normalization_removes_schema_query_before_driver_connect(self):
        raw = (f"postgresql://postgres@{EXPECTED['host']}:{EXPECTED['port']}/"
               f"{EXPECTED['database']}?schema=public&connect_timeout=5")
        normalized = _normalize_admin_database_url(raw)
        parsed = urlsplit(normalized)
        self.assertEqual(parsed.scheme, "postgresql+psycopg2")
        self.assertEqual(dict(parse_qsl(parsed.query)), {"connect_timeout": "5"})

    def test_app_db_import_uses_normalized_psycopg2_url_without_connecting(self):
        project_root = Path(__file__).resolve().parents[2]
        script = r'''
import os
from app.tests.mf02_test_target import EXPECTED, normalize_database_url

raw_url = ("postgresql://{}:placeholder@{}:{}/{}?schema=public"
           .format(EXPECTED["role"], EXPECTED["host"], EXPECTED["port"], EXPECTED["database"]))
normalized_url = normalize_database_url(raw_url)
os.environ["DATABASE_URL"] = normalized_url
os.environ["AI_DATABASE_URL"] = normalized_url

# Importing app.utils.db creates a lazy SQLAlchemy Engine; no connection is opened.
from app.utils import db
url = db.engine.url
assert url.drivername == "postgresql+psycopg2"
assert url.host == EXPECTED["host"]
assert url.port == EXPECTED["port"]
assert url.database == EXPECTED["database"]
assert url.username == EXPECTED["role"]
db.engine.dispose()
'''
        child_env = os.environ.copy()
        child_env.pop("MF02_RUN_OUTBOX_INTEGRATION", None)
        child_env.pop("DATABASE_URL", None)
        existing_pythonpath = child_env.get("PYTHONPATH")
        child_env["PYTHONPATH"] = str(project_root) + (
            os.pathsep + existing_pythonpath if existing_pythonpath else ""
        )

        result = subprocess.run(
            [sys.executable, "-B", "-c", script],
            cwd=project_root,
            env=child_env,
            capture_output=True,
            text=True,
            check=False,
        )

        self.assertEqual(
            result.returncode,
            0,
            msg="Isolated app.utils.db import did not use the normalized psycopg2 URL: "
                + result.stderr[-2000:],
        )


def _append_manifest(path, value):
    with path.open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n")
        stream.flush()
        os.fsync(stream.fileno())


@unittest.skipUnless(os.environ.get("MF02_RUN_OUTBOX_INTEGRATION") == "1",
                     "manual PostgreSQL integration test; set MF02_RUN_OUTBOX_INTEGRATION=1 to opt in")
class InsightOutboxProducerPostgreSQLTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        database_url = _normalize_database_url(os.environ.get("DATABASE_URL"))
        cls._had_database_url = "DATABASE_URL" in os.environ
        cls._previous_database_url = os.environ.get("DATABASE_URL")
        os.environ["DATABASE_URL"] = database_url
        try:
            from sqlalchemy import create_engine, text
            from sqlalchemy.engine import make_url

            # Import only after installing the normalized URL. If another test imported
            # app.utils.db earlier, validate its existing Engine rather than reloading it.
            from app.utils import db as app_db

            cls.app_db_engine = app_db.engine
            expected_url = make_url(database_url)
            actual_url = cls.app_db_engine.url
            if (actual_url.drivername != "postgresql+psycopg2"
                    or any(getattr(actual_url, key) != getattr(expected_url, key)
                           for key in ("host", "port", "database", "username"))):
                raise RuntimeError(
                    "app.utils.db was initialized before the approved psycopg2 MF-02 test URL was configured"
                )

            cls.engine = create_engine(
                database_url,
                pool_pre_ping=True,
                connect_args={"options": "-c search_path=public"},
            )
            raw_admin_url = os.environ.get("MF02_ADMIN_DATABASE_URL")
            admin_parts = urlsplit(raw_admin_url or "")
            admin_query = dict(parse_qsl(admin_parts.query))
            if (admin_parts.scheme not in ("postgres", "postgresql", "postgresql+psycopg2")
                    or admin_parts.hostname != EXPECTED["host"] or admin_parts.port != EXPECTED["port"]
                    or admin_parts.path.lstrip("/") != EXPECTED["database"]
                    or admin_parts.username != "postgres" or admin_query.get("schema", "public") != "public"):
                raise RuntimeError("MF02 cleanup URL must target the approved disposable database as postgres")
            admin_url = _normalize_admin_database_url(raw_admin_url)
            cls.admin_engine = create_engine(
                admin_url,
                pool_pre_ping=True,
                connect_args={"options": "-c search_path=public"},
            )
            with cls.admin_engine.connect() as admin_connection:
                admin_identity = dict(admin_connection.execute(text("""
                    SELECT current_database() AS database, session_user AS session_role,
                           current_user AS role, r.rolsuper AS is_superuser,
                           host(inet_server_addr()) AS server_address, inet_server_port() AS port,
                           current_schema() AS schema,
                           current_setting('server_version_num')::integer AS server_version_num
                    FROM pg_roles r WHERE r.rolname=session_user
                """)).mappings().one())
            admin_identity["host"] = urlsplit(admin_url).hostname
            if (admin_identity["database"] != EXPECTED["database"]
                    or admin_identity["host"] != EXPECTED["host"]
                    or admin_identity["server_address"] != EXPECTED["server_address"]
                    or admin_identity["port"] != EXPECTED["port"]
                    or admin_identity["schema"] != EXPECTED["schema"]
                    or admin_identity["server_version_num"] != EXPECTED["server_version_num"]
                    or admin_identity["session_role"] != "postgres"
                    or admin_identity["role"] != "postgres"
                    or admin_identity["is_superuser"] is not True):
                raise RuntimeError("MF02 cleanup connection is not the approved disposable postgres superuser")
            with cls.engine.connect() as connection:
                identity = dict(connection.execute(text('''
                    SELECT current_database() AS database, current_user AS role,
                           host(inet_server_addr()) AS server_address, inet_server_port() AS port,
                           current_schema() AS schema,
                           current_setting('server_version_num')::integer AS server_version_num
                ''')).mappings().one())

            # host is the DATABASE_URL endpoint; server_address is the
            # PostgreSQL server address observed from the active connection.
            identity["host"] = urlsplit(database_url).hostname

            if any(identity[key] != EXPECTED[key] for key in EXPECTED):
                raise RuntimeError("Connected PostgreSQL identity is not the approved MF-02 test target")
            from sqlalchemy.orm import sessionmaker

            cls.SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=cls.engine)
        except BaseException:
            if hasattr(cls, "engine"):
                cls.engine.dispose()
            if hasattr(cls, "admin_engine"):
                cls.admin_engine.dispose()
            if hasattr(cls, "app_db_engine"):
                cls.app_db_engine.dispose()
            cls._restore_database_url()
            raise

    @classmethod
    def _restore_database_url(cls):
        if getattr(cls, "_had_database_url", False):
            os.environ["DATABASE_URL"] = cls._previous_database_url
        else:
            os.environ.pop("DATABASE_URL", None)

    @classmethod
    def tearDownClass(cls):
        try:
            cls.engine.dispose()
            cls.admin_engine.dispose()
            cls.app_db_engine.dispose()
        finally:
            cls._restore_database_url()

    def setUp(self):
        from sqlalchemy import text

        self.ids = {key: str(uuid.uuid4()) for key in (
            "user", "dataset", "product", "review_dataset", "review_product", "mapping",
        )}
        self.ids.update({"insights": [], "outboxes": [], "attempts": []})
        self._fixture_id_lock = threading.Lock()
        self.ids["email"] = f"mf02-outbox-{self.ids['user']}@integration.invalid"
        MANIFEST_DIRECTORY.mkdir(parents=True, exist_ok=True)
        self.manifest_path = MANIFEST_DIRECTORY / f"outbox-{uuid.uuid4()}.jsonl"
        fd = os.open(self.manifest_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps({
                "event": "run", "version": 1, "runId": str(uuid.uuid4()),
                "processId": os.getpid(),
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "target": EXPECTED,
            }, separators=(",", ":")) + "\n")
            for entity in ("user", "dataset", "product", "review_dataset", "review_product", "mapping"):
                stream.write(json.dumps({"event": "fixture", "entity": entity, "id": self.ids[entity]},
                                        separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        self.session = self.SessionLocal()
        try:
            with self.engine.begin() as connection:
                connection.execute(text('''INSERT INTO "User" (id, email, "updatedAt")
                    VALUES (:id, :email, clock_timestamp())'''),
                    {"id": self.ids["user"], "email": self.ids["email"]})
                connection.execute(text('''INSERT INTO "Dataset"
                    (id, "ownerUserId", type, source, status, "createdAt", "updatedAt")
                    VALUES (:id, :owner, 'SALES', 'mf02-outbox-test', 'PROCESSED',
                            clock_timestamp(), clock_timestamp())'''),
                    {"id": self.ids["dataset"], "owner": self.ids["user"]})
                connection.execute(text('''INSERT INTO "Product"
                    (id, "userId", "datasetId", name, "createdAt")
                    VALUES (:id, :owner, :dataset, 'MF02 Outbox Test Product', clock_timestamp())'''),
                    {"id": self.ids["product"], "owner": self.ids["user"], "dataset": self.ids["dataset"]})
        except Exception:
            self.session.close()
            self._cleanup_fixture()
            raise

    def tearDown(self):
        self.session.close()
        self._cleanup_fixture()

    def _cleanup_fixture(self):
        from sqlalchemy import text

        # Insight DELETE is intentionally unavailable to the runtime role.
        # Fixture cleanup therefore uses a separately verified disposable
        # postgres connection, never the application runtime connection.
        with self.admin_engine.begin() as connection:
            for outbox_id in self.ids["outboxes"]:
                connection.execute(text('DELETE FROM "Notification" WHERE "sourceOutboxId"=:id'),
                                   {"id": outbox_id})
            for attempt in self.ids["attempts"]:
                connection.execute(text('''DELETE FROM "NotificationOutboxAttempt"
                    WHERE id=:id AND "outboxId"=:outbox_id'''), attempt)
            for outbox_id in self.ids["outboxes"]:
                connection.execute(text('''DELETE FROM "NotificationOutbox"
                    WHERE id=:id AND "ownerUserId"=:owner'''),
                    {"id": outbox_id, "owner": self.ids["user"]})
            for insight_id in self.ids["insights"]:
                connection.execute(text('''DELETE FROM "Insight"
                    WHERE id=:id AND "productId"=:product AND "ownerUserId"=:owner'''),
                    {"id": insight_id, "product": self.ids["product"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "ProductMappingStatusEvent"
                WHERE "productMappingId"=:mapping AND "ownerUserId"=:owner'''),
                {"mapping": self.ids["mapping"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "ProductMapping"
                WHERE id=:mapping AND "ownerUserId"=:owner'''),
                {"mapping": self.ids["mapping"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "Product"
                WHERE id=:product AND "userId"=:owner AND "datasetId"=:dataset'''),
                {"product": self.ids["review_product"], "owner": self.ids["user"],
                 "dataset": self.ids["review_dataset"]})
            connection.execute(text('''DELETE FROM "Dataset"
                WHERE id=:dataset AND "ownerUserId"=:owner'''),
                {"dataset": self.ids["review_dataset"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "Product"
                WHERE id=:product AND "userId"=:owner AND "datasetId"=:dataset'''),
                {"product": self.ids["product"], "owner": self.ids["user"], "dataset": self.ids["dataset"]})
            connection.execute(text('''DELETE FROM "Dataset"
                WHERE id=:dataset AND "ownerUserId"=:owner'''),
                {"dataset": self.ids["dataset"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "User" WHERE id=:id AND email=:email'''),
                {"id": self.ids["user"], "email": self.ids["email"]})
        _append_manifest(self.manifest_path, {"event": "cleanup-complete", "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})

    def _record_fixture_id(self, entity, fixture_id):
        if not fixture_id:
            return
        values = self.ids[entity]
        with self._fixture_id_lock:
            if fixture_id not in values:
                _append_manifest(self.manifest_path, {
                    "event": "fixture", "entity": entity, "id": str(fixture_id),
                })
                values.append(str(fixture_id))

    def _claim_with_manifest_tracking(self, claim_function, **kwargs):
        from sqlalchemy import event

        def register_attempt_before_insert(_connection, _cursor, statement, parameters, context, _executemany):
            if 'INSERT INTO "NotificationOutboxAttempt"' not in statement:
                return
            compiled = getattr(context, "compiled_parameters", None)
            values = compiled[0] if compiled else parameters
            if not isinstance(values, dict) or not values.get("attempt_id") or not values.get("outbox_id"):
                return
            attempt = {"id": str(values["attempt_id"]), "outbox_id": str(values["outbox_id"])}
            with self._fixture_id_lock:
                if attempt not in self.ids["attempts"]:
                    _append_manifest(self.manifest_path, {
                        "event": "fixture", "entity": "attempt", **attempt,
                    })
                    self.ids["attempts"].append(attempt)

        event.listen(self.engine, "before_cursor_execute", register_attempt_before_insert)
        try:
            return claim_function(self.SessionLocal, **kwargs)
        finally:
            event.remove(self.engine, "before_cursor_execute", register_attempt_before_insert)

    def _dependencies(self, repository, *, aggregate_barrier=None):
        from app.services.canonical_insight_generator import InsightGeneratorDependencies

        first_aggregate = True
        first_lock = threading.Lock()

        def aggregate(**kwargs):
            nonlocal first_aggregate
            should_wait = False
            with first_lock:
                if first_aggregate:
                    first_aggregate = False
                    should_wait = aggregate_barrier is not None
            if should_wait:
                aggregate_barrier.wait(timeout=20)
            return {
                "scope": "SALES_ONLY", "sentiment_available": False,
                "positive_percentage": None, "negative_percentage": None, "neutral_percentage": None,
                "growth_percentage": 12.5, "forecast_trend": "up",
                "top_keyword": None, "top_category": None,
            }

        def load_forecast(_db, product_id, frequency):
            return {
                "status": "success", "product_id": product_id, "freq": frequency,
                "growth": 12.5, "growth_display": "meningkat", "strategy": "integration-test",
                "model_selected": "test-model", "model_used": "test-model",
                "evaluation_status": "success", "evaluation_version": "integration-test-v1",
                "forecast": [{"date": "2026-12-01", "predicted_sales": 10, "model_version": "test-model"}],
                "forecast_summary": {"avg": 10, "min": 10, "max": 10},
                "validation": {"mae": 0, "rmse": 0, "wape": 0, "n_predictions": 1},
            }

        return InsightGeneratorDependencies(
            load_forecast_context=load_forecast,
            aggregate=aggregate,
            sentiment_trend=lambda *_args: {"status": "unavailable"},
            calculate_health=lambda *_args: None,
            health_label=lambda _score: "Belum tersedia",
            structured_insights=lambda **_kwargs: ([{"title": "Permintaan Produk", "description": "Data uji."}], [], ["Data uji."]),
            executive_summary=lambda **_kwargs: "Ringkasan uji.",
            build_prompt=lambda **_kwargs: "",
            safe_generate=lambda **kwargs: kwargs["fallback_text"],
            repository=repository,
        )

    def _generate(self, *, repository=None, session=None, aggregate_barrier=None, dependencies=None,
                  scope="SALES_ONLY", product_mapping_id=None):
        from sqlalchemy import event

        from app.services.canonical_insight_generator import (
            InsightGenerationInput,
            SqlAlchemyInsightRepository,
            generate_canonical_insight,
        )

        repository = repository or SqlAlchemyInsightRepository()
        session = session or self.session
        dependencies = dependencies or self._dependencies(repository, aggregate_barrier=aggregate_barrier)

        def register_before_insert(_connection, _cursor, statement, parameters, context, _executemany):
            if 'INSERT INTO "NotificationOutbox"' not in statement:
                return
            compiled = getattr(context, "compiled_parameters", None)
            values = compiled[0] if compiled else parameters
            fixture_id = values.get("id") if isinstance(values, dict) else None
            if fixture_id:
                self._record_fixture_id("outboxes", fixture_id)

        event.listen(self.engine, "before_cursor_execute", register_before_insert)
        try:
            result = generate_canonical_insight(
                session,
                InsightGenerationInput(
                    self.ids["product"], "D", scope, self.ids["user"], product_mapping_id,
                ),
                dependencies=dependencies,
            )
            session.commit()
            self._record_fixture_id("insights", result.insight_id)
            return result
        finally:
            event.remove(self.engine, "before_cursor_execute", register_before_insert)

    def _outbox_rows(self):
        from sqlalchemy import text

        return self.session.execute(text('''SELECT id, "eventKey" AS event_key,
                "insightId" AS insight_id, "eventType"::text AS type,
                "ownerUserId" AS owner_user_id, payload, status::text AS status
            FROM "NotificationOutbox" WHERE "insightId" IN
                (SELECT id FROM "Insight" WHERE "productId"=:product)
            ORDER BY "eventType"'''), {"product": self.ids["product"]}).mappings().all()

    def _create_validated_mapping_fixture(self):
        from sqlalchemy import text

        with self.admin_engine.begin() as connection:
            connection.execute(text('''INSERT INTO "Dataset"
                (id, "ownerUserId", type, source, status, "createdAt", "updatedAt")
                VALUES (:id, :owner, 'REVIEW', 'mf02-outbox-review-test', 'PROCESSED',
                        clock_timestamp(), clock_timestamp())'''),
                {"id": self.ids["review_dataset"], "owner": self.ids["user"]})
            connection.execute(text('''INSERT INTO "Product"
                (id, "userId", "datasetId", name, "createdAt")
                VALUES (:id, :owner, :dataset, 'MF02 Outbox Review Product', clock_timestamp())'''),
                {"id": self.ids["review_product"], "owner": self.ids["user"],
                 "dataset": self.ids["review_dataset"]})
            connection.execute(text('''INSERT INTO "ProductMapping"
                (id, "ownerUserId", "reviewDatasetId", "salesDatasetId", "reviewProductId",
                 "salesProductId", status, version, "createdByUserId", "createdAt", "updatedAt")
                VALUES (:id, :owner, :review_dataset, :sales_dataset, :review_product,
                        :sales_product, 'PENDING', 1, :owner, clock_timestamp(), clock_timestamp())'''),
                {"id": self.ids["mapping"], "owner": self.ids["user"],
                 "review_dataset": self.ids["review_dataset"], "sales_dataset": self.ids["dataset"],
                 "review_product": self.ids["review_product"], "sales_product": self.ids["product"]})
            connection.execute(text("SELECT set_config('app.user_id', :owner, true), set_config('app.mapping_reason', 'MF02 integration fixture validation', true)"),
                               {"owner": self.ids["user"]})
            connection.execute(text('''UPDATE "ProductMapping" SET status='VALIDATED' WHERE id=:id'''),
                               {"id": self.ids["mapping"]})

    def test_mapped_combined_insert_runs_existing_mapping_trigger_under_definer(self):
        from sqlalchemy import text

        self._create_validated_mapping_fixture()
        result = self._generate(scope="MAPPED_COMBINED", product_mapping_id=self.ids["mapping"])
        row = self.session.execute(text('''
            SELECT scope::text AS scope, "productMappingId" AS mapping_id,
                   "mappingVersion" AS mapping_version, "mappingReviewProductId" AS review_product_id,
                   "mappingSalesProductId" AS sales_product_id, "isActive" AS active, "isStale" AS stale
            FROM "Insight" WHERE id=:id
        '''), {"id": result.insight_id}).mappings().one()
        self.assertEqual(row["scope"], "MAPPED_COMBINED")
        self.assertEqual(row["mapping_id"], self.ids["mapping"])
        self.assertEqual(row["mapping_version"], 2)
        self.assertEqual(row["review_product_id"], self.ids["review_product"])
        self.assertEqual(row["sales_product_id"], self.ids["product"])
        self.assertTrue(row["active"])
        self.assertFalse(row["stale"])

    def test_runtime_insight_write_boundary_and_helper_execute_acl(self):
        from sqlalchemy import text

        with self.engine.connect() as connection:
            privileges = connection.execute(text("""
                SELECT current_user AS role,
                  has_table_privilege(current_user, 'public.\"Insight\"', 'SELECT') AS can_select,
                  has_table_privilege(current_user, 'public.\"Insight\"', 'INSERT') AS can_insert,
                  has_table_privilege(current_user, 'public.\"Insight\"', 'UPDATE') AS can_update,
                  has_table_privilege(current_user, 'public.\"Insight\"', 'DELETE') AS can_delete,
                  EXISTS (
                    SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid='public.\"Insight\"'::regclass AND a.attnum>0 AND NOT a.attisdropped
                      AND has_column_privilege(current_user, a.attrelid, a.attnum, 'INSERT')
                  ) AS can_insert_any_column,
                  EXISTS (
                    SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid='public.\"Insight\"'::regclass AND a.attnum>0 AND NOT a.attisdropped
                      AND has_column_privilege(current_user, a.attrelid, a.attnum, 'UPDATE')
                  ) AS can_update_any_column,
                  has_function_privilege(current_user, 'public.mf02_lock_insight_inputs(jsonb)', 'EXECUTE') AS lock_inputs,
                  has_function_privilege(current_user, 'public.mf02_lock_insight_generation(text)', 'EXECUTE') AS lock_generation,
                  has_function_privilege(current_user, 'public.mf02_apply_insight_lifecycle(text,jsonb)', 'EXECUTE') AS apply_lifecycle
            """)).mappings().one()
        self.assertEqual(privileges["role"], EXPECTED["role"])
        self.assertTrue(privileges["can_select"])
        self.assertFalse(privileges["can_insert"])
        self.assertFalse(privileges["can_update"])
        self.assertFalse(privileges["can_delete"])
        self.assertFalse(privileges["can_insert_any_column"])
        self.assertFalse(privileges["can_update_any_column"])
        self.assertTrue(privileges["lock_inputs"])
        self.assertTrue(privileges["lock_generation"])
        self.assertTrue(privileges["apply_lifecycle"])

    def test_security_definer_lifecycle_reactivates_and_stales_context(self):
        from sqlalchemy import text
        from sqlalchemy.exc import DBAPIError

        first = self._generate()
        # Simulate an inactive, non-stale historical generation using the
        # disposable admin connection. The runtime must reactivate it only
        # through the SECURITY DEFINER lifecycle helper.
        with self.admin_engine.begin() as connection:
            connection.execute(text('UPDATE "Insight" SET "isActive"=FALSE WHERE id=:id'),
                               {"id": first.insight_id})

        reactivated = self._generate()
        self.assertEqual(reactivated.insight_id, first.insight_id)
        reactivated_state = self.session.execute(text("""
            SELECT "isActive", "isStale" FROM "Insight" WHERE id=:id
        """), {"id": first.insight_id}).mappings().one()
        self.assertTrue(reactivated_state["isActive"])
        self.assertFalse(reactivated_state["isStale"])

        row = self.session.execute(text("""
            SELECT id, "generationKey" AS generation_key, "productId" AS product_id,
                   "ownerUserId" AS owner_user_id, scope::text AS scope,
                   "productMappingId" AS product_mapping_id, "mappingVersion" AS mapping_version,
                   "mappingValidatedAt" AS mapping_validated_at,
                   "mappingReviewProductId" AS mapping_review_product_id,
                   "mappingSalesProductId" AS mapping_sales_product_id, freq,
                   summary, "executiveSummary" AS executive_summary, insights, recommendations,
                   "sentimentScore" AS sentiment, "sentimentAvailable" AS sentiment_available,
                   "dominantIssue" AS issue, "demandTrend" AS trend,
                   "demandGrowthPct" AS growth, "riskLevel" AS risk, "healthScore" AS health_score,
                   "llmUsed" AS llm_used, "llmModel" AS model, confidence,
                   "confidenceLabel" AS confidence_label, "confidenceMessage" AS confidence_message,
                   "confidenceColor" AS confidence_color, "modelVersion" AS model_version,
                   "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM "Insight" WHERE id=:id
        """), {"id": first.insight_id}).mappings().one()
        candidate = dict(row)
        candidate["product_name"] = "MF02 Outbox Test Product"
        candidate["source_lock_snapshot"] = {
            "frequency": "D",
            "scope": "SALES_ONLY",
            "product": {
                "id": self.ids["product"],
                "name": "MF02 Outbox Test Product",
                "owner_user_id": self.ids["user"],
                "sales_dataset_id": self.ids["dataset"],
            },
            "mapping": None,
        }
        duplicate_generation = dict(candidate)
        duplicate_generation["id"] = str(uuid.uuid4())
        with self.assertRaises(DBAPIError):
            self.session.execute(text("""
                SELECT public.mf02_apply_insight_lifecycle('INSERT', CAST(:candidate AS jsonb))
            """), {"candidate": json.dumps(duplicate_generation, default=lambda value: value.isoformat() if hasattr(value, "isoformat") else str(value))})
        self.session.rollback()

        replacement = dict(candidate)
        replacement["id"] = str(uuid.uuid4())
        replacement["generation_key"] = f"{candidate['generation_key']}:replacement"
        replacement["created_at"] = datetime.utcnow()
        replacement["updated_at"] = replacement["created_at"]
        self.session.execute(text("""
            SELECT public.mf02_apply_insight_lifecycle('INSERT', CAST(:candidate AS jsonb))
        """), {"candidate": json.dumps(replacement, default=lambda value: value.isoformat() if hasattr(value, "isoformat") else str(value))})
        self.session.commit()
        self._record_fixture_id("insights", replacement["id"])

        states = self.session.execute(text("""
            SELECT id, "isActive" AS active, "isStale" AS stale
            FROM "Insight" WHERE id IN (:first_id, :replacement_id)
            ORDER BY id
        """), {"first_id": first.insight_id, "replacement_id": replacement["id"]}).mappings().all()
        by_id = {state["id"]: state for state in states}
        self.assertFalse(by_id[first.insight_id]["active"])
        self.assertTrue(by_id[first.insight_id]["stale"])
        self.assertTrue(by_id[replacement["id"]]["active"])
        self.assertFalse(by_id[replacement["id"]]["stale"])

    def test_reactivation_rejects_stale_active_or_mismatched_target_context(self):
        from sqlalchemy import text
        from sqlalchemy.exc import DBAPIError

        first = self._generate()
        row = self.session.execute(text("""
            SELECT id, "generationKey" AS generation_key, "productId" AS product_id,
                   "ownerUserId" AS owner_user_id, scope::text AS scope,
                   "productMappingId" AS product_mapping_id, "mappingVersion" AS mapping_version,
                   "mappingValidatedAt" AS mapping_validated_at,
                   "mappingReviewProductId" AS mapping_review_product_id,
                   "mappingSalesProductId" AS mapping_sales_product_id, freq
            FROM "Insight" WHERE id=:id
        """), {"id": first.insight_id}).mappings().one()
        candidate = dict(row)
        candidate["product_name"] = "MF02 Outbox Test Product"
        candidate["source_lock_snapshot"] = {
            "frequency": "D",
            "scope": "SALES_ONLY",
            "product": {
                "id": self.ids["product"],
                "name": "MF02 Outbox Test Product",
                "owner_user_id": self.ids["user"],
                "sales_dataset_id": self.ids["dataset"],
            },
            "mapping": None,
        }

        def assert_rejected(payload):
            with self.assertRaises(DBAPIError):
                self.session.execute(text("""
                    SELECT public.mf02_apply_insight_lifecycle('REACTIVATE', CAST(:candidate AS jsonb))
                """), {"candidate": json.dumps(payload, default=lambda value: value.isoformat() if hasattr(value, "isoformat") else str(value))})
            self.session.rollback()

        for field, value in (
            ("owner_user_id", "another-owner"),
            ("product_id", "another-product"),
            ("scope", "MAPPED_COMBINED"),
            ("freq", "W"),
            ("product_mapping_id", "another-mapping"),
            ("mapping_version", 2),
            ("mapping_validated_at", "2026-12-01T00:00:00"),
            ("mapping_review_product_id", "another-review-product"),
            ("mapping_sales_product_id", "another-sales-product"),
        ):
            altered = dict(candidate)
            altered[field] = value
            assert_rejected(altered)

        wrong_generation = dict(candidate)
        wrong_generation["generation_key"] = f"{candidate['generation_key']}:wrong"
        assert_rejected(wrong_generation)

        # An already-active row is not a reactivation target.
        assert_rejected(candidate)

        with self.admin_engine.begin() as connection:
            connection.execute(text("""
                UPDATE "Insight" SET "isActive"=FALSE, "isStale"=TRUE,
                    "staleAt"=clock_timestamp(), "staleReason"='integration stale target'
                WHERE id=:id
            """), {"id": first.insight_id})
        assert_rejected(candidate)

    def test_security_definer_rejects_candidate_without_verified_source_snapshot(self):
        from sqlalchemy import text
        from sqlalchemy.exc import DBAPIError

        candidate = {
            "id": str(uuid.uuid4()),
            "generation_key": "mf05-insight-v1:untrusted-candidate",
            "product_id": self.ids["product"],
            "owner_user_id": self.ids["user"],
            "product_name": "MF02 Outbox Test Product",
            "scope": "SALES_ONLY",
            "freq": "D",
        }
        with self.assertRaises(DBAPIError):
            self.session.execute(text("""
                SELECT public.mf02_apply_insight_lifecycle('INSERT', CAST(:candidate AS jsonb))
            """), {"candidate": json.dumps(candidate)})
        self.session.rollback()

    def test_new_insight_and_completion_event_commit_together(self):
        result = self._generate()
        rows = self._outbox_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["event_key"], f"mf02:insight:{result.insight_id}:completion:v1")
        self.assertEqual(rows[0]["type"], "INSIGHT_COMPLETED")
        self.assertEqual(rows[0]["owner_user_id"], self.ids["user"])
        self.assertEqual(rows[0]["status"], "PENDING")
        self.assertEqual(rows[0]["payload"]["contractVersion"], 1)

    def test_replay_reuses_insight_without_adding_outbox_rows(self):
        first = self._generate()
        first_count = len(self._outbox_rows())
        replay = self._generate()
        self.assertEqual(replay.insight_id, first.insight_id)
        self.assertEqual(replay.generation_key, first.generation_key)
        self.assertEqual(len(self._outbox_rows()), first_count)

    def test_outbox_insert_failure_rolls_back_insight(self):
        from app.services.canonical_insight_generator import SqlAlchemyInsightRepository

        class FailingOutboxRepository(SqlAlchemyInsightRepository):
            def _enqueue_notification_outbox(self, db, record):
                super()._enqueue_notification_outbox(db, record)
                raise RuntimeError("injected outbox producer failure")

        with self.assertRaisesRegex(RuntimeError, "injected outbox producer failure"):
            self._generate(repository=FailingOutboxRepository())
        insight_count = self.session.execute(
            __import__("sqlalchemy").text('SELECT COUNT(*) FROM "Insight" WHERE "productId"=:product'),
            {"product": self.ids["product"]},
        ).scalar_one()
        self.assertEqual(insight_count, 0)
        self.assertEqual(self._outbox_rows(), [])

    def test_concurrent_identical_producers_commit_one_insight_and_event(self):
        barrier = threading.Barrier(2)

        def generate_in_session():
            session = self.SessionLocal()
            try:
                return self._generate(session=session, aggregate_barrier=barrier)
            finally:
                session.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            first, second = [future.result(timeout=30) for future in (
                pool.submit(generate_in_session), pool.submit(generate_in_session),
            )]
        self.assertEqual(first.insight_id, second.insight_id)
        self.assertEqual(len(self._outbox_rows()), 1)
        insight_count = self.session.execute(
            __import__("sqlalchemy").text('SELECT COUNT(*) FROM "Insight" WHERE "productId"=:product'),
            {"product": self.ids["product"]},
        ).scalar_one()
        self.assertEqual(insight_count, 1)

    def test_high_risk_producer_dispatches_and_materializes_both_events_end_to_end(self):
        from sqlalchemy import text

        from app.services.canonical_insight_generator import SqlAlchemyInsightRepository
        from app.services.notification_outbox_dispatcher import claim_pending_notification_outbox
        from app.services.notification_outbox_materializer import materialize_notification_outbox

        dependencies = self._dependencies(SqlAlchemyInsightRepository())
        # Deterministic supported dependency injection: high-risk score, no external LLM.
        dependencies.sentiment_snapshot = lambda _data: {
            "available": True, "positive": 0.0, "negative": 100.0, "neutral": 0.0,
        }
        dependencies.calculate_health = lambda *_args: 0
        result = self._generate(dependencies=dependencies)
        self.assertEqual(result.risk_level, "high")

        outboxes = self._outbox_rows()
        self.assertEqual(len(outboxes), 2)
        expected = {
            "INSIGHT_COMPLETED": {
                "event_key": f"mf02:insight:{result.insight_id}:completion:v1",
                "payload": {
                    "contractVersion": 1,
                    "title": "Insight Baru Tersedia",
                    "message": f"Insight untuk produk 'MF02 Outbox Test Product' sudah siap.",
                    "type": "info",
                },
            },
            "INSIGHT_HIGH_RISK": {
                "event_key": f"mf02:insight:{result.insight_id}:high-risk:v1",
                "payload": {
                    "contractVersion": 1,
                    "title": "⚠️ Risiko Tinggi Terdeteksi",
                    "message": "Produk 'MF02 Outbox Test Product' memerlukan perhatian segera.",
                    "type": "warning",
                },
            },
        }
        self.assertEqual({row["type"] for row in outboxes}, set(expected))
        self.assertEqual({row["insight_id"] for row in outboxes}, {result.insight_id})
        self.assertEqual({row["owner_user_id"] for row in outboxes}, {self.ids["user"]})
        self.assertEqual(len({row["id"] for row in outboxes}), 2)
        self.assertEqual(len({row["event_key"] for row in outboxes}), 2)
        for row in outboxes:
            self.assertEqual(row["event_key"], expected[row["type"]]["event_key"])
            self.assertEqual(row["payload"], expected[row["type"]]["payload"])
            self.assertEqual(row["status"], "PENDING")

        claims = self._claim_with_manifest_tracking(
            claim_pending_notification_outbox, limit=10, lease_seconds=120,
        )
        self.assertEqual({claim.outbox_id for claim in claims}, {row["id"] for row in outboxes})
        self.assertEqual(len(claims), 2)
        for claim in claims:
            materialized = materialize_notification_outbox(
                self.SessionLocal, claim.outbox_id, claim.worker_token,
            )
            self.assertFalse(materialized.replayed)

        with self.engine.connect() as connection:
            notifications = connection.execute(text('''
                SELECT id, "userId" AS user_id, "sourceOutboxId" AS source_outbox_id,
                       title, message, type, read
                FROM "Notification" WHERE "sourceOutboxId" = ANY(CAST(:ids AS text[]))
                ORDER BY "sourceOutboxId"
            '''), {"ids": [row["id"] for row in outboxes]}).mappings().all()
            final_events = connection.execute(text('''
                SELECT id, status::text AS status FROM "NotificationOutbox"
                WHERE id = ANY(CAST(:ids AS text[])) ORDER BY id
            '''), {"ids": [row["id"] for row in outboxes]}).mappings().all()
            final_attempts = connection.execute(text('''
                SELECT "outboxId" AS outbox_id, "attemptNumber" AS attempt_number,
                       "workerToken" AS worker_token, status::text AS status, terminal
                FROM "NotificationOutboxAttempt" WHERE "outboxId" = ANY(CAST(:ids AS text[]))
            '''), {"ids": [row["id"] for row in outboxes]}).mappings().all()

        self.assertEqual(len(notifications), 2)
        self.assertEqual({row["source_outbox_id"] for row in notifications}, {row["id"] for row in outboxes})
        for row in notifications:
            event_type = next(item["type"] for item in outboxes if item["id"] == row["source_outbox_id"])
            self.assertEqual(row["user_id"], self.ids["user"])
            self.assertEqual(row["title"], expected[event_type]["payload"]["title"])
            self.assertEqual(row["message"], expected[event_type]["payload"]["message"])
            self.assertEqual(row["type"], expected[event_type]["payload"]["type"])
            self.assertFalse(row["read"])
        self.assertEqual(len(final_events), 2)
        self.assertEqual({row["status"] for row in final_events}, {"DELIVERED"})
        self.assertEqual(len(final_attempts), 2)
        self.assertTrue(all(row["status"] == "SUCCEEDED" and row["terminal"] for row in final_attempts))
        self.assertTrue(all(row["attempt_number"] == 1 for row in final_attempts))
        self.assertEqual({row["worker_token"] for row in final_attempts},
                         {claim.worker_token for claim in claims})
        with self.engine.connect() as connection:
            duplicate_count = connection.execute(text('''SELECT COUNT(*) FROM "Notification"
                WHERE "sourceOutboxId" = ANY(CAST(:ids AS text[]))'''),
                {"ids": [row["id"] for row in outboxes]}).scalar_one()
            event_count = connection.execute(text('''SELECT COUNT(*) FROM "NotificationOutbox"
                WHERE "insightId"=:insight AND "eventType" IN
                    ('INSIGHT_COMPLETED'::"NotificationOutboxEventType", 'INSIGHT_HIGH_RISK'::"NotificationOutboxEventType")'''),
                {"insight": result.insight_id}).scalar_one()
        self.assertEqual(duplicate_count, 2)
        self.assertEqual(event_count, 2)


if __name__ == "__main__":
    unittest.main()
