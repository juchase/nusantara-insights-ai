"""Opt-in PostgreSQL tests for Outbox-to-Notification materialization.

Run manually from ``ai-service`` with ``MF02_RUN_OUTBOX_MATERIALIZER_INTEGRATION=1``
and ``DATABASE_URL`` pointed at the approved MF-02 test database. No test is run
against PostgreSQL unless the explicit opt-in is present.
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from app.services.notification_outbox_materializer import materialize_notification_outbox
from app.tests.mf02_test_target import EXPECTED, normalize_database_url


MANIFEST_DIRECTORY = Path(tempfile.gettempdir()) / "nusantara-mf02-outbox-materializer-fixtures"


def _append_manifest(path: Path, value: dict) -> None:
    with path.open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n")
        stream.flush()
        os.fsync(stream.fileno())




def _normalize_admin_database_url(raw_url: str) -> str:
    if not raw_url:
        raise RuntimeError("MF02 admin cleanup URL is required")
    parsed = urlsplit(raw_url)
    query = [(key, value) for key, value in parse_qsl(parsed.query, keep_blank_values=True)
             if key.lower() != "schema"]
    return urlunsplit(("postgresql+psycopg2", parsed.netloc, parsed.path, urlencode(query), parsed.fragment))

@unittest.skipUnless(os.environ.get("MF02_RUN_OUTBOX_MATERIALIZER_INTEGRATION") == "1",
                     "manual PostgreSQL integration test; set MF02_RUN_OUTBOX_MATERIALIZER_INTEGRATION=1 to opt in")
class NotificationOutboxMaterializerPostgreSQLTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raw_url = os.environ.get("DATABASE_URL")
        database_url = normalize_database_url(raw_url)
        cls._had_database_url = "DATABASE_URL" in os.environ
        cls._previous_database_url = raw_url
        os.environ["DATABASE_URL"] = database_url
        try:
            # app.utils.db creates its Engine at import. Import only after the
            # normalized URL is installed; never reload a pre-imported module.
            from app.utils import db as app_db

            cls.engine = app_db.engine
            url = cls.engine.url
            if (url.drivername != "postgresql+psycopg2"
                    or (url.host, url.port, url.database, url.username) != (
                        EXPECTED["host"], EXPECTED["port"], EXPECTED["database"], EXPECTED["role"]
                    )):
                raise RuntimeError("app.utils.db was initialized with a non-approved MF-02 psycopg2 URL")

            event.listen(cls.engine, "connect", cls._set_public_search_path)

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
            raw_admin_url = os.environ.get("MF02_ADMIN_DATABASE_URL")
            admin_parts = urlsplit(raw_admin_url or "")
            admin_query = dict(parse_qsl(admin_parts.query))
            if (admin_parts.scheme not in ("postgres", "postgresql", "postgresql+psycopg2")
                    or admin_parts.hostname != EXPECTED["host"] or admin_parts.port != EXPECTED["port"]
                    or admin_parts.path.lstrip("/") != EXPECTED["database"]
                    or admin_parts.username != "postgres" or admin_query.get("schema", "public") != "public"):
                raise RuntimeError("MF02 fixture URL must target the approved disposable database as postgres")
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
                raise RuntimeError("MF02 fixture connection is not the approved disposable postgres superuser")
            cls.SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=cls.engine)
        except BaseException:
            if hasattr(cls, "engine"):
                if event.contains(cls.engine, "connect", cls._set_public_search_path):
                    event.remove(cls.engine, "connect", cls._set_public_search_path)
                cls.engine.dispose()
            if hasattr(cls, "admin_engine"):
                cls.admin_engine.dispose()
            cls._restore_database_url()
            raise

    @classmethod
    def _restore_database_url(cls):
        if getattr(cls, "_had_database_url", False):
            os.environ["DATABASE_URL"] = cls._previous_database_url
        else:
            os.environ.pop("DATABASE_URL", None)

    @staticmethod
    def _set_public_search_path(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("SET search_path TO public")
        finally:
            cursor.close()

    @classmethod
    def tearDownClass(cls):
        try:
            event.remove(cls.engine, "connect", cls._set_public_search_path)
            cls.engine.dispose()
            cls.admin_engine.dispose()
        finally:
            cls._restore_database_url()

    def setUp(self):
        self.ids = {key: str(uuid.uuid4()) for key in (
            "user", "dataset", "product", "insight", "outbox", "attempt", "legacy_notification",
        )}
        self.ids["email"] = f"mf02-materializer-{self.ids['user']}@integration.invalid"
        self.ids["worker_token"] = str(uuid.uuid4())
        MANIFEST_DIRECTORY.mkdir(parents=True, exist_ok=True)
        self.manifest_path = MANIFEST_DIRECTORY / f"materializer-{uuid.uuid4()}.jsonl"
        fd = os.open(self.manifest_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps({
                "event": "run", "version": 1, "runId": str(uuid.uuid4()),
                "processId": os.getpid(),
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "target": EXPECTED,
            }, separators=(",", ":")) + "\n")
            for entity, fixture_id in self.ids.items():
                if entity not in {"email", "worker_token"}:
                    stream.write(json.dumps({"event": "fixture", "entity": entity, "id": fixture_id},
                                            separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        try:
            self._create_fixture()
        except Exception:
            self._cleanup_fixture()
            raise

    def tearDown(self):
        self._cleanup_fixture()

    def _create_fixture(self):
        outbox_id = self.ids["outbox"]
        insight_id = self.ids["insight"]
        product_id = self.ids["product"]
        owner_id = self.ids["user"]
        worker_token = self.ids["worker_token"]
        payload = {
            "contractVersion": 1,
            "title": "Insight Baru Tersedia",
            "message": "Insight untuk produk 'MF02 Outbox Materializer Product' sudah siap.",
            "type": "info",
        }
        with self.admin_engine.begin() as connection:
            connection.execute(text('''INSERT INTO "User" (id, email, "updatedAt")
                VALUES (:id, :email, CURRENT_TIMESTAMP)'''),
                {"id": owner_id, "email": self.ids["email"]})
            connection.execute(text('''INSERT INTO "Dataset"
                (id, "ownerUserId", type, source, status, "createdAt", "updatedAt")
                VALUES (:id, :owner, 'SALES', 'mf02-outbox-materializer-test', 'PROCESSED',
                        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'''),
                {"id": self.ids["dataset"], "owner": owner_id})
            connection.execute(text('''INSERT INTO "Product"
                (id, "userId", "datasetId", name, "createdAt")
                VALUES (:id, :owner, :dataset, 'MF02 Outbox Materializer Product', CURRENT_TIMESTAMP)'''),
                {"id": product_id, "owner": owner_id, "dataset": self.ids["dataset"]})
            connection.execute(text('''INSERT INTO "Insight" (
                    id, "productId", "ownerUserId", scope, "isActive", "isStale",
                    summary, insights, recommendations, "sentimentScore", "sentimentAvailable",
                    "dominantIssue", "demandTrend", "demandGrowthPct", "riskLevel", "healthScore",
                    "llmUsed", freq, "createdAt", "updatedAt"
                ) VALUES (
                    :id, :product, :owner, 'SALES_ONLY', TRUE, FALSE,
                    'Test insight', '[]'::jsonb, '[]'::jsonb, 0.0, FALSE,
                    'none', 'stable', 0.0, 'low', 50, FALSE, 'D', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                )'''), {"id": insight_id, "product": product_id, "owner": owner_id})
            connection.execute(text('''INSERT INTO "Notification" (
                    id, "userId", title, message, type, read, "createdAt", "updatedAt"
                ) VALUES (:id, :owner, 'Legacy notification', 'Legacy row', 'info', FALSE,
                          CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'''),
                {"id": self.ids["legacy_notification"], "owner": owner_id})
            connection.execute(text('''INSERT INTO "NotificationOutbox" (
                    id, "eventKey", "insightId", "eventType", "ownerUserId", payload,
                    status, "retryCycle", "attemptCount", "maxAttempts", "nextAttemptAt",
                    "workerToken", "leaseExpiresAt", "heartbeatAt", "startedAt", "updatedAt"
                ) VALUES (
                    :id, :event_key, :insight, 'INSIGHT_COMPLETED', :owner, CAST(:payload AS jsonb),
                    'PROCESSING', 1, 1, 4, NULL, :token,
                    CURRENT_TIMESTAMP + INTERVAL '5 minutes', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                )'''), {
                    "id": outbox_id,
                    "event_key": f"mf02:insight:{insight_id}:completion:v1",
                    "insight": insight_id,
                    "owner": owner_id,
                    "payload": json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                    "token": worker_token,
                })
            connection.execute(text('''INSERT INTO "NotificationOutboxAttempt" (
                    id, "outboxId", "retryCycle", "attemptNumber", "attemptKind", status,
                    "workerToken", terminal, "startedAt"
                ) VALUES (:id, :outbox, 1, 1, 'INITIAL', 'RUNNING', :token, FALSE, CURRENT_TIMESTAMP)'''),
                {"id": self.ids["attempt"], "outbox": outbox_id, "token": worker_token})

    def _cleanup_fixture(self):
        with self.admin_engine.begin() as connection:
            connection.execute(text('''DELETE FROM "Notification" WHERE "sourceOutboxId"=:outbox'''),
                               {"outbox": self.ids["outbox"]})
            connection.execute(text('''DELETE FROM "Notification" WHERE id=:id AND "userId"=:owner'''),
                               {"id": self.ids["legacy_notification"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "NotificationOutboxAttempt" WHERE id=:id AND "outboxId"=:outbox'''),
                               {"id": self.ids["attempt"], "outbox": self.ids["outbox"]})
            connection.execute(text('''DELETE FROM "NotificationOutbox" WHERE id=:id AND "insightId"=:insight AND "ownerUserId"=:owner'''),
                               {"id": self.ids["outbox"], "insight": self.ids["insight"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "Insight" WHERE id=:id AND "ownerUserId"=:owner'''),
                               {"id": self.ids["insight"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "Product" WHERE id=:id AND "userId"=:owner AND "datasetId"=:dataset'''),
                               {"id": self.ids["product"], "owner": self.ids["user"], "dataset": self.ids["dataset"]})
            connection.execute(text('''DELETE FROM "Dataset" WHERE id=:id AND "ownerUserId"=:owner'''),
                               {"id": self.ids["dataset"], "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "User" WHERE id=:id AND email=:email'''),
                               {"id": self.ids["user"], "email": self.ids["email"]})
        _append_manifest(self.manifest_path, {
            "event": "cleanup-complete",
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        })

    def _notification_rows(self, outbox_id):
        with self.engine.connect() as connection:
            return connection.execute(text('''SELECT id, "userId" AS user_id,
                    "sourceOutboxId" AS source_outbox_id, title, message, type, read
                FROM "Notification" WHERE "sourceOutboxId"=:outbox'''),
                {"outbox": outbox_id}).mappings().all()

    def _outbox_state(self):
        with self.engine.connect() as connection:
            return connection.execute(text('''SELECT status::text AS status, "attemptCount" AS attempt_count,
                    "workerToken" AS worker_token, "deliveredAt" AS delivered_at
                FROM "NotificationOutbox" WHERE id=:id'''), {"id": self.ids["outbox"]}).mappings().one()

    def _attempt_state(self):
        with self.engine.connect() as connection:
            return connection.execute(text('''SELECT status::text AS status, terminal
                FROM "NotificationOutboxAttempt" WHERE id=:id'''), {"id": self.ids["attempt"]}).mappings().one()

    def test_one_event_materializes_exactly_one_notification(self):
        with self.engine.connect() as connection:
            can_update_notification = connection.execute(text("""
                SELECT has_any_column_privilege(
                    current_user, 'public."Notification"', 'UPDATE'
                )
            """)).scalar_one()
        self.assertFalse(can_update_notification)

        result = materialize_notification_outbox(self.SessionLocal, self.ids["outbox"], self.ids["worker_token"])
        rows = self._notification_rows(self.ids["outbox"])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["user_id"], self.ids["user"])
        self.assertEqual(rows[0]["source_outbox_id"], self.ids["outbox"])
        self.assertEqual(rows[0]["title"], "Insight Baru Tersedia")
        self.assertEqual(result.notification_id, rows[0]["id"])
        self.assertEqual(self._outbox_state()["status"], "DELIVERED")
        self.assertEqual(self._attempt_state()["status"], "SUCCEEDED")

    def test_replay_returns_same_notification_without_adding_rows(self):
        first = materialize_notification_outbox(self.SessionLocal, self.ids["outbox"], self.ids["worker_token"])
        replay = materialize_notification_outbox(self.SessionLocal, self.ids["outbox"], "old-worker-token")
        self.assertEqual(first.notification_id, replay.notification_id)
        self.assertTrue(replay.replayed)
        self.assertEqual(len(self._notification_rows(self.ids["outbox"])), 1)

    def test_two_concurrent_transactions_materialize_one_notification(self):
        barrier = threading.Barrier(2)

        def run_materialization():
            barrier.wait(timeout=15)
            return materialize_notification_outbox(
                self.SessionLocal, self.ids["outbox"], self.ids["worker_token"]
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            first, second = [future.result(timeout=30) for future in (
                pool.submit(run_materialization), pool.submit(run_materialization),
            )]
        self.assertEqual(first.notification_id, second.notification_id)
        self.assertEqual(len(self._notification_rows(self.ids["outbox"])), 1)

    def test_insert_failure_rolls_back_outbox_and_attempt_updates(self):
        with self.assertRaises(IntegrityError):
            materialize_notification_outbox(
                self.SessionLocal,
                self.ids["outbox"],
                self.ids["worker_token"],
                notification_id_factory=lambda: self.ids["legacy_notification"],
            )
        self.assertEqual(self._notification_rows(self.ids["outbox"]), [])
        self.assertEqual(self._outbox_state()["status"], "PROCESSING")
        self.assertEqual(self._attempt_state()["status"], "RUNNING")

    def test_finalization_failure_rolls_back_inserted_notification(self):
        def fail_outbox_update(_connection, _cursor, statement, _parameters, _context, _executemany):
            if 'UPDATE "NotificationOutbox"' in statement:
                raise RuntimeError("injected Outbox finalization failure")

        event.listen(self.engine, "before_cursor_execute", fail_outbox_update)
        try:
            with self.assertRaisesRegex(RuntimeError, "injected Outbox finalization failure"):
                materialize_notification_outbox(
                    self.SessionLocal, self.ids["outbox"], self.ids["worker_token"]
                )
        finally:
            event.remove(self.engine, "before_cursor_execute", fail_outbox_update)

        self.assertEqual(self._notification_rows(self.ids["outbox"]), [])
        self.assertEqual(self._outbox_state()["status"], "PROCESSING")
        self.assertEqual(self._attempt_state()["status"], "RUNNING")

    def test_unique_source_reference_is_database_enforced(self):
        result = materialize_notification_outbox(self.SessionLocal, self.ids["outbox"], self.ids["worker_token"])
        with self.assertRaises(IntegrityError):
            with self.engine.begin() as connection:
                connection.execute(text('''INSERT INTO "Notification" (
                        id, "userId", "sourceOutboxId", title, message, type, read, "createdAt", "updatedAt"
                    ) VALUES (:id, :owner, :outbox, 'duplicate', 'duplicate', 'info', FALSE,
                              CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'''), {
                    "id": str(uuid.uuid4()), "owner": self.ids["user"], "outbox": self.ids["outbox"],
                })
        self.assertEqual(len(self._notification_rows(self.ids["outbox"])), 1)
        self.assertEqual(result.notification_id, self._notification_rows(self.ids["outbox"])[0]["id"])

    def test_legacy_notification_with_null_source_is_unchanged(self):
        with self.engine.connect() as connection:
            before = connection.execute(text('''SELECT id, "sourceOutboxId" AS source_outbox_id,
                    title, message, type, read FROM "Notification" WHERE id=:id'''),
                {"id": self.ids["legacy_notification"]}).mappings().one()
        materialize_notification_outbox(self.SessionLocal, self.ids["outbox"], self.ids["worker_token"])
        with self.engine.connect() as connection:
            after = connection.execute(text('''SELECT id, "sourceOutboxId" AS source_outbox_id,
                    title, message, type, read FROM "Notification" WHERE id=:id'''),
                {"id": self.ids["legacy_notification"]}).mappings().one()
        self.assertEqual(dict(before), dict(after))
        self.assertIsNone(after["source_outbox_id"])


if __name__ == "__main__":
    unittest.main()
