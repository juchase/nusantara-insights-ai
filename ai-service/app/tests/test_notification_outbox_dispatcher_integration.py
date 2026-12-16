"""Opt-in PostgreSQL tests for the durable Notification Outbox dispatcher.

Manual invocation from ``ai-service`` only:
``$env:MF02_RUN_OUTBOX_DISPATCHER_INTEGRATION='1'; python -B -m unittest -v app.tests.test_notification_outbox_dispatcher_integration``
The suite refuses every database except the approved MF-02 test identity.
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
import uuid
from dataclasses import replace
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import sessionmaker

from app.services.notification_outbox_dispatcher import (
    claim_pending_notification_outbox,
    finalize_notification_outbox_failure,
    recover_expired_notification_outbox,
)
from app.services.notification_outbox_materializer import materialize_notification_outbox
from app.tests.mf02_test_target import EXPECTED, normalize_database_url


MANIFEST_DIRECTORY = Path(tempfile.gettempdir()) / "nusantara-mf02-outbox-dispatcher-fixtures"


def _append_manifest(path: Path, value: dict) -> None:
    with path.open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n")
        stream.flush()
        os.fsync(stream.fileno())


def _payload(event_type: str, product_name: str) -> dict:
    if event_type == "INSIGHT_HIGH_RISK":
        return {
            "contractVersion": 1,
            "title": "⚠️ Risiko Tinggi Terdeteksi",
            "message": f"Produk '{product_name}' memerlukan perhatian segera.",
            "type": "warning",
        }
    return {
        "contractVersion": 1,
        "title": "Insight Baru Tersedia",
        "message": f"Insight untuk produk '{product_name}' sudah siap.",
        "type": "info",
    }




def _normalize_admin_database_url(raw_url: str) -> str:
    if not raw_url:
        raise RuntimeError("MF02 admin cleanup URL is required")
    parsed = urlsplit(raw_url)
    query = [(key, value) for key, value in parse_qsl(parsed.query, keep_blank_values=True)
             if key.lower() != "schema"]
    return urlunsplit(("postgresql+psycopg2", parsed.netloc, parsed.path, urlencode(query), parsed.fragment))

@unittest.skipUnless(os.environ.get("MF02_RUN_OUTBOX_DISPATCHER_INTEGRATION") == "1",
                     "manual PostgreSQL test; explicit MF-02 opt-in required")
class NotificationOutboxDispatcherPostgreSQLTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raw_url = os.environ.get("DATABASE_URL")
        normalized_url = normalize_database_url(raw_url)
        cls._had_database_url = "DATABASE_URL" in os.environ
        cls._previous_database_url = raw_url
        os.environ["DATABASE_URL"] = normalized_url
        try:
            # app.utils.db creates a lazy Engine at import. Configure its URL first.
            from app.utils import db as app_db

            cls.engine = app_db.engine
            url = cls.engine.url
            if (url.drivername != "postgresql+psycopg2"
                    or (url.host, url.port, url.database, url.username) != (
                        EXPECTED["host"], EXPECTED["port"], EXPECTED["database"], EXPECTED["role"]
                    )):
                raise RuntimeError("app.utils.db did not use the approved psycopg2 MF-02 test URL")
            with cls.engine.connect() as connection:
                identity = dict(connection.execute(text('''
                    SELECT current_database() AS database, current_user AS role,
                           host(inet_server_addr()) AS server_address, inet_server_port() AS port,
                           current_schema() AS schema,
                           current_setting('server_version_num')::integer AS server_version_num
                ''')).mappings().one())
            # host is the DATABASE_URL endpoint; server_address is the
            # PostgreSQL server address observed from the active connection.
            identity["host"] = urlsplit(normalized_url).hostname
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

    @classmethod
    def tearDownClass(cls):
        try:
            cls.engine.dispose()
            cls.admin_engine.dispose()
        finally:
            cls._restore_database_url()

    def setUp(self):
        self.ids = {
            "user": str(uuid.uuid4()),
            "dataset": str(uuid.uuid4()),
            "product": str(uuid.uuid4()),
            "insights": [],
            "outboxes": [],
        }
        self.ids["email"] = f"mf02-outbox-dispatcher-{self.ids['user']}@integration.invalid"
        MANIFEST_DIRECTORY.mkdir(parents=True, exist_ok=True)
        self.manifest_path = MANIFEST_DIRECTORY / f"dispatcher-{uuid.uuid4()}.jsonl"
        fd = os.open(self.manifest_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps({
                "event": "run", "version": 1, "runId": str(uuid.uuid4()),
                "processId": os.getpid(), "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "target": EXPECTED,
            }, separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        for entity in ("user", "dataset", "product"):
            self._record(entity, self.ids[entity])
        self.addCleanup(self._cleanup_fixture)
        with self.admin_engine.begin() as connection:
            connection.execute(text('''INSERT INTO "User" (id, email, "updatedAt")
                VALUES (:id, :email, CURRENT_TIMESTAMP)'''),
                {"id": self.ids["user"], "email": self.ids["email"]})
            connection.execute(text('''INSERT INTO "Dataset"
                (id, "ownerUserId", type, source, status, "createdAt", "updatedAt")
                VALUES (:id, :owner, 'SALES', 'mf02-outbox-dispatcher-test', 'PROCESSED',
                        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'''),
                {"id": self.ids["dataset"], "owner": self.ids["user"]})
            connection.execute(text('''INSERT INTO "Product"
                (id, "userId", "datasetId", name, "createdAt")
                VALUES (:id, :owner, :dataset, 'MF02 Dispatcher Fixture', CURRENT_TIMESTAMP)'''),
                {"id": self.ids["product"], "owner": self.ids["user"], "dataset": self.ids["dataset"]})
        self.primary = self._insert_event("INSIGHT_COMPLETED")

    def _record(self, entity, fixture_id):
        _append_manifest(self.manifest_path, {"event": "fixture", "entity": entity, "id": fixture_id})

    def _insert_event(self, event_type, *, insight_id=None, outbox_id=None):
        insight_id = insight_id or str(uuid.uuid4())
        outbox_id = outbox_id or str(uuid.uuid4())
        is_new_insight = insight_id not in self.ids["insights"]
        if is_new_insight:
            self.ids["insights"].append(insight_id)
            self._record("insight", insight_id)
        self.ids["outboxes"].append(outbox_id)
        self._record("outbox", outbox_id)
        payload = _payload(event_type, "MF02 Dispatcher Fixture")
        suffix = "completion:v1" if event_type == "INSIGHT_COMPLETED" else "high-risk:v1"
        with self.admin_engine.begin() as connection:
            if is_new_insight:
                connection.execute(text('''INSERT INTO "Insight" (
                        id, "productId", "ownerUserId", scope, "isActive", "isStale",
                        summary, insights, recommendations, "sentimentScore", "sentimentAvailable",
                        "dominantIssue", "demandTrend", "demandGrowthPct", "riskLevel", "healthScore",
                        "llmUsed", freq, "createdAt", "updatedAt"
                    ) VALUES (
                        :id, :product, :owner, 'SALES_ONLY', TRUE, FALSE,
                        'Test insight', '[]'::jsonb, '[]'::jsonb, 0.0, FALSE,
                        'none', 'stable', 0.0, 'high', 50, FALSE, 'D', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                    )'''), {
                    "id": insight_id, "product": self.ids["product"], "owner": self.ids["user"],
                })
            connection.execute(text('''INSERT INTO "NotificationOutbox" (
                    id, "eventKey", "insightId", "eventType", "ownerUserId", payload,
                    status, "retryCycle", "attemptCount", "maxAttempts", "nextAttemptAt",
                    "workerToken", "leaseExpiresAt", "heartbeatAt", "startedAt", "updatedAt"
                ) VALUES (
                    :id, :event_key, :insight, CAST(:event_type AS "NotificationOutboxEventType"),
                    :owner, CAST(:payload AS jsonb), 'PENDING', 1, 0, 4,
                    CURRENT_TIMESTAMP, NULL, NULL, NULL, NULL, CURRENT_TIMESTAMP
                )'''), {
                "id": outbox_id, "event_key": f"mf02:insight:{insight_id}:{suffix}",
                "insight": insight_id, "event_type": event_type, "owner": self.ids["user"],
                "payload": json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
            })
        return outbox_id

    def _cleanup_fixture(self):
        if not getattr(self, "ids", None):
            return
        with self.admin_engine.begin() as connection:
            for outbox_id in self.ids["outboxes"]:
                connection.execute(text('DELETE FROM "Notification" WHERE "sourceOutboxId"=:id'), {"id": outbox_id})
                connection.execute(text('DELETE FROM "NotificationOutboxAttempt" WHERE "outboxId"=:id'), {"id": outbox_id})
                connection.execute(text('''DELETE FROM "NotificationOutbox"
                    WHERE id=:id AND "ownerUserId"=:owner'''), {"id": outbox_id, "owner": self.ids["user"]})
            for insight_id in self.ids["insights"]:
                connection.execute(text('''DELETE FROM "Insight"
                    WHERE id=:id AND "ownerUserId"=:owner'''), {"id": insight_id, "owner": self.ids["user"]})
            connection.execute(text('''DELETE FROM "Product"
                WHERE id=:id AND "userId"=:owner AND "datasetId"=:dataset'''), {
                "id": self.ids["product"], "owner": self.ids["user"], "dataset": self.ids["dataset"],
            })
            connection.execute(text('DELETE FROM "Dataset" WHERE id=:id AND "ownerUserId"=:owner'), {
                "id": self.ids["dataset"], "owner": self.ids["user"],
            })
            connection.execute(text('DELETE FROM "User" WHERE id=:id AND email=:email'), {
                "id": self.ids["user"], "email": self.ids["email"],
            })
        _append_manifest(self.manifest_path, {
            "event": "cleanup-complete", "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        })

    def _outbox(self, outbox_id=None):
        with self.engine.connect() as connection:
            return connection.execute(text('''SELECT status::text AS status, "retryCycle" AS retry_cycle,
                    "attemptCount" AS attempt_count, "nextAttemptAt" AS next_attempt_at,
                    "workerToken" AS worker_token FROM "NotificationOutbox" WHERE id=:id'''),
                {"id": outbox_id or self.primary}).mappings().one()

    def _failure_state(self, outbox_id):
        with self.engine.connect() as connection:
            outbox = connection.execute(text('''SELECT status::text AS status,
                    "retryCycle" AS retry_cycle, "attemptCount" AS attempt_count,
                    "workerToken" AS worker_token, "leaseExpiresAt" AS lease_expires_at,
                    "heartbeatAt" AS heartbeat_at, "nextAttemptAt" AS next_attempt_at,
                    "startedAt" AS started_at, "deliveredAt" AS delivered_at,
                    "errorCategory" AS error_category
                FROM "NotificationOutbox" WHERE id=:id'''), {"id": outbox_id}).mappings().one()
            attempt = connection.execute(text('''SELECT "retryCycle" AS retry_cycle,
                    "attemptNumber" AS attempt_number, status::text AS status,
                    "workerToken" AS worker_token, terminal, "startedAt" AS started_at,
                    "finishedAt" AS finished_at, "errorCategory" AS error_category
                FROM "NotificationOutboxAttempt"
                WHERE "outboxId"=:id ORDER BY "retryCycle" DESC, "attemptNumber" DESC LIMIT 1'''),
                {"id": outbox_id}).mappings().one()
        return dict(outbox), dict(attempt)

    def _database_timestamp(self):
        with self.engine.connect() as connection:
            return connection.execute(text("SELECT clock_timestamp()::timestamp")).scalar_one()

    @staticmethod
    def _naive_utc(value):
        if value.tzinfo is not None:
            from datetime import timezone
            return value.astimezone(timezone.utc).replace(tzinfo=None)
        return value

    def _attempts(self, outbox_id=None):
        with self.engine.connect() as connection:
            return connection.execute(text('''SELECT "retryCycle" AS retry_cycle, "attemptNumber" AS attempt_number,
                    "attemptKind"::text AS attempt_kind, status::text AS status, terminal, "workerToken" AS worker_token
                FROM "NotificationOutboxAttempt" WHERE "outboxId"=:id ORDER BY "retryCycle", "attemptNumber"'''),
                {"id": outbox_id or self.primary}).mappings().all()

    def _notifications(self, outbox_id=None):
        with self.engine.connect() as connection:
            return connection.execute(text('''SELECT id, "sourceOutboxId" AS source_outbox_id, title, type
                FROM "Notification" WHERE "sourceOutboxId"=:id'''), {"id": outbox_id or self.primary}).mappings().all()

    def _claim(self, limit=1):
        return claim_pending_notification_outbox(self.SessionLocal, limit=limit, lease_seconds=120)

    def test_claim_materializes_both_producer_event_contracts_once(self):
        high_risk = self._insert_event("INSIGHT_HIGH_RISK", insight_id=self.ids["insights"][0])
        claims = self._claim(limit=10)
        self.assertEqual({claim.outbox_id for claim in claims}, {self.primary, high_risk})
        for claim in claims:
            result = materialize_notification_outbox(self.SessionLocal, claim.outbox_id, claim.worker_token)
            self.assertFalse(result.replayed)
            self.assertEqual(len(self._notifications(claim.outbox_id)), 1)
            self.assertEqual(self._outbox(claim.outbox_id)["status"], "DELIVERED")
            self.assertEqual(self._attempts(claim.outbox_id)[0]["status"], "SUCCEEDED")
        replay = materialize_notification_outbox(self.SessionLocal, claims[0].outbox_id, "old-token")
        self.assertTrue(replay.replayed)
        self.assertEqual(len(self._notifications(claims[0].outbox_id)), 1)

    def test_independent_workers_claim_distinct_events_while_first_row_is_locked(self):
        second_outbox = self._insert_event("INSIGHT_HIGH_RISK", insight_id=self.ids["insights"][0])
        barrier = threading.Barrier(2)
        first_query = threading.Event()
        second_query = threading.Event()
        release_first = threading.Event()
        lock_owner = []
        backend_pids = set()

        def claim_in_separate_thread():
            barrier.wait(timeout=15)
            return self._claim(limit=1)

        def hold_first_candidate_lock(connection, _cursor, statement, _params, _context, _many):
            if 'FROM "NotificationOutbox"' not in statement or "FOR UPDATE SKIP LOCKED" not in statement:
                return
            backend = connection.connection.dbapi_connection.get_backend_pid()
            backend_pids.add(backend)
            if not lock_owner:
                lock_owner.append(threading.get_ident())
                first_query.set()
                if not release_first.wait(timeout=15):
                    raise TimeoutError("second independent claim did not reach candidate query")
            else:
                second_query.set()

        event.listen(self.engine, "after_cursor_execute", hold_first_candidate_lock)
        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(claim_in_separate_thread) for _ in range(2)]
                self.assertTrue(first_query.wait(timeout=15))
                self.assertTrue(second_query.wait(timeout=15))
                release_first.set()
                result_sets = [future.result(timeout=30) for future in futures]
        finally:
            release_first.set()
            event.remove(self.engine, "after_cursor_execute", hold_first_candidate_lock)
        all_claims = [claim for result in result_sets for claim in result]
        self.assertEqual(len(backend_pids), 2)
        self.assertEqual({claim.outbox_id for claim in all_claims}, {self.primary, second_outbox})
        self.assertEqual(self._outbox(self.primary)["attempt_count"], 1)
        self.assertEqual(self._outbox(second_outbox)["attempt_count"], 1)
        self.assertEqual(len(self._attempts(self.primary)), 1)
        self.assertEqual(len(self._attempts(second_outbox)), 1)

    def test_claim_and_attempt_rollback_together_on_attempt_insert_failure(self):
        def fail_attempt_insert(_connection, _cursor, statement, _params, _context, _many):
            if 'INSERT INTO "NotificationOutboxAttempt"' in statement:
                raise RuntimeError("injected attempt insert failure")

        event.listen(self.engine, "before_cursor_execute", fail_attempt_insert)
        try:
            with self.assertRaisesRegex(RuntimeError, "injected attempt insert failure"):
                self._claim()
        finally:
            event.remove(self.engine, "before_cursor_execute", fail_attempt_insert)
        self.assertEqual(self._outbox()["status"], "PENDING")
        self.assertEqual(self._outbox()["attempt_count"], 0)
        self.assertEqual(self._attempts(), [])

    def test_retries_use_delays_and_attempt_four_is_terminal(self):
        claim = self._claim()[0]
        for attempt_number, delay in ((1, 60), (2, 300), (3, 900), (4, None)):
            captured_before = self._database_timestamp()
            result = finalize_notification_outbox_failure(
                self.SessionLocal, claim, error_category="database_transient", permanent=False,
            )
            state = self._outbox()
            if delay is None:
                self.assertEqual(result.status, "FAILED")
                self.assertEqual(state["status"], "FAILED")
            else:
                self.assertEqual(result.retry_at_seconds, delay)
                self.assertEqual(state["status"], "PENDING")
                scheduled_at = self._naive_utc(state["next_attempt_at"])
                captured_before = self._naive_utc(captured_before)
                persisted_delay = (scheduled_at - captured_before).total_seconds()
                self.assertGreaterEqual(persisted_delay, delay - 3.0)
                self.assertLessEqual(persisted_delay, delay + 3.0)
                # A future-due row is not claimable and creates no extra attempt.
                previous_attempt_count = len(self._attempts())
                self.assertEqual(self._claim(), [])
                self.assertEqual(len(self._attempts()), previous_attempt_count)
                with self.engine.begin() as connection:
                    connection.execute(text('''UPDATE "NotificationOutbox" SET "nextAttemptAt"=CURRENT_TIMESTAMP
                        WHERE id=:id'''), {"id": self.primary})
                claim = self._claim()[0]
                self.assertEqual(claim.attempt_number, attempt_number + 1)
        attempts = self._attempts()
        self.assertEqual([row["attempt_number"] for row in attempts], [1, 2, 3, 4])
        self.assertEqual(attempts[-1]["terminal"], True)
        self.assertEqual(self._claim(), [])
        self.assertEqual(len(self._attempts()), 4)

    def test_failure_finalization_rolls_back_attempt_and_outbox_together(self):
        claim = self._claim()[0]
        before = self._failure_state(claim.outbox_id)
        attempt_update_executed = threading.Event()

        def observe_attempt_update(_connection, _cursor, statement, _params, _context, _many):
            if 'UPDATE "NotificationOutboxAttempt"' in statement and "SET status" in statement:
                attempt_update_executed.set()

        def fail_before_outbox_update(_connection, _cursor, statement, parameters, _context, _many):
            if (attempt_update_executed.is_set()
                    and 'UPDATE "NotificationOutbox"' in statement
                    and "SET status" in statement):
                raise OperationalError(statement, parameters, RuntimeError("injected outbox finalization failure"))

        event.listen(self.engine, "after_cursor_execute", observe_attempt_update)
        event.listen(self.engine, "before_cursor_execute", fail_before_outbox_update)
        try:
            with self.assertRaisesRegex(OperationalError, "injected outbox finalization failure"):
                finalize_notification_outbox_failure(
                    self.SessionLocal, claim, error_category="database_transient", permanent=False,
                )
        finally:
            event.remove(self.engine, "after_cursor_execute", observe_attempt_update)
            event.remove(self.engine, "before_cursor_execute", fail_before_outbox_update)

        self.assertTrue(attempt_update_executed.is_set())
        self.assertEqual(self._failure_state(claim.outbox_id), before)

    def test_materializer_commit_with_lost_response_replays_same_notification(self):
        from app.services.notification_outbox_materializer import materialize_notification_outbox
        from app.services.notification_outbox_dispatcher import finalize_notification_outbox_failure
        from app.workers.notification_outbox_dispatcher import NotificationOutboxDispatcherRuntime

        claim = self._claim()[0]
        committed_notification_ids = []

        def commit_then_lose_response(session_factory, outbox_id, worker_token):
            result = materialize_notification_outbox(session_factory, outbox_id, worker_token)
            committed_notification_ids.append(result.notification_id)
            raise OperationalError("simulated response loss after materializer commit", {},
                                   SimpleNamespace(sqlstate="08006"))

        runtime = NotificationOutboxDispatcherRuntime(
            self.SessionLocal,
            materialize=commit_then_lose_response,
            finalize_failure=finalize_notification_outbox_failure,
        )
        runtime._process_claim(claim)
        self.assertEqual(len(committed_notification_ids), 1)
        first_id = committed_notification_ids[0]
        self.assertEqual(self._outbox(claim.outbox_id)["status"], "DELIVERED")
        self.assertEqual(self._attempts(claim.outbox_id)[0]["status"], "SUCCEEDED")
        self.assertEqual(len(self._notifications(claim.outbox_id)), 1)

        replay = materialize_notification_outbox(self.SessionLocal, claim.outbox_id, claim.worker_token)
        self.assertTrue(replay.replayed)
        self.assertEqual(replay.notification_id, first_id)
        rows = self._notifications(claim.outbox_id)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], first_id)
        self.assertEqual(self._outbox(claim.outbox_id)["status"], "DELIVERED")

    def test_permanent_error_and_expired_lease_recovery_fence_old_worker(self):
        permanent_claim = self._claim()[0]
        result = finalize_notification_outbox_failure(
            self.SessionLocal, permanent_claim, error_category="invalid_payload", permanent=True,
        )
        self.assertEqual(result.status, "FAILED")
        self.assertEqual(self._attempts()[0]["status"], "PERMANENT_FAILED")

        # A separate event exercises lease recovery and stale worker fencing.
        recovery_id = self._insert_event("INSIGHT_COMPLETED")
        old_claim = self._claim()[0]
        self.assertEqual(old_claim.outbox_id, recovery_id)
        with self.engine.begin() as connection:
            connection.execute(text('''UPDATE "NotificationOutbox"
                SET "leaseExpiresAt"=CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id=:id'''),
                {"id": recovery_id})
        summary = recover_expired_notification_outbox(self.SessionLocal)
        self.assertEqual(summary.recovered_count, 1)
        self.assertEqual(finalize_notification_outbox_failure(
            self.SessionLocal, old_claim, error_category="late", permanent=True,
        ).status, "stale")
        with self.engine.begin() as connection:
            connection.execute(text('''UPDATE "NotificationOutbox" SET "nextAttemptAt"=CURRENT_TIMESTAMP
                WHERE id=:id'''), {"id": recovery_id})
        new_claim = self._claim()[0]
        self.assertNotEqual(old_claim.worker_token, new_claim.worker_token)
        self.assertEqual(finalize_notification_outbox_failure(
            self.SessionLocal, old_claim, error_category="late", permanent=True,
        ).status, "stale")
        self.assertEqual(self._outbox(recovery_id)["status"], "PROCESSING")
        self.assertEqual([row["status"] for row in self._attempts(recovery_id)], ["TRANSIENT_FAILED", "RUNNING"])

    def test_wrong_token_cycle_or_attempt_is_fenced_in_postgresql(self):
        claim = self._claim()[0]
        for stale in (
            replace(claim, worker_token="wrong-token"),
            replace(claim, retry_cycle=claim.retry_cycle + 1),
            replace(claim, attempt_number=claim.attempt_number + 1),
        ):
            result = finalize_notification_outbox_failure(
                self.SessionLocal, stale, error_category="late", permanent=True,
            )
            self.assertEqual(result.status, "stale")
            self.assertEqual(self._outbox()["status"], "PROCESSING")
            self.assertEqual(self._attempts()[0]["status"], "RUNNING")

    def test_active_lease_is_not_recovered(self):
        claim = self._claim()[0]
        summary = recover_expired_notification_outbox(self.SessionLocal)
        self.assertEqual(summary.recovered_count, 0)
        self.assertEqual(self._outbox()["status"], "PROCESSING")
        self.assertEqual(self._attempts()[0]["worker_token"], claim.worker_token)


if __name__ == "__main__":
    unittest.main()
