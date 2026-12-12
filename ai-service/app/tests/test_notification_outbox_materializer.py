from __future__ import annotations

from types import SimpleNamespace

from sqlalchemy.exc import IntegrityError

import copy
import json
import os
import re
import unittest
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from app.services.notification_outbox_materializer import (
    NotificationOutboxMaterializationError,
    materialize_notification_outbox,
)


OUTBOX_ID = "outbox-fixture-1"
OWNER_ID = "owner-fixture-1"
INSIGHT_ID = "insight-fixture-1"
WORKER_TOKEN = "worker-token-1"

def make_integrity_error(sqlstate, constraint):
    original = SimpleNamespace(
        pgcode=sqlstate,
        diag=SimpleNamespace(constraint_name=constraint),
    )

    return IntegrityError(
        "INSERT INTO Notification",
        {},
        original,
    )

def make_event(event_type="INSIGHT_COMPLETED", *, status="PROCESSING", payload=None):
    if event_type == "INSIGHT_HIGH_RISK":
        suffix = "high-risk:v1"
        default_payload = {
            "contractVersion": 1,
            "title": "⚠️ Risiko Tinggi Terdeteksi",
            "message": "Produk 'Teh Nusantara' memerlukan perhatian segera.",
            "type": "warning",
        }
    else:
        suffix = "completion:v1"
        default_payload = {
            "contractVersion": 1,
            "title": "Insight Baru Tersedia",
            "message": "Insight untuk produk 'Teh Nusantara' sudah siap.",
            "type": "info",
        }
    return {
        "id": OUTBOX_ID,
        "event_key": f"mf02:insight:{INSIGHT_ID}:{suffix}",
        "insight_id": INSIGHT_ID,
        "event_type": event_type,
        "owner_user_id": OWNER_ID,
        "payload": payload if payload is not None else default_payload,
        "status": status,
        "retry_cycle": 1,
        "attempt_count": 1,
        "max_attempts": 4,
        "worker_token": WORKER_TOKEN if status == "PROCESSING" else None,
    }


def make_attempt():
    return {
        "id": "attempt-fixture-1",
        "status": "RUNNING",
        "worker_token": WORKER_TOKEN,
        "terminal": False,
        "finished_at": None,
    }


class FakeResult:
    def __init__(self, row=None, rowcount=0):
        self.row = row
        self.rowcount = rowcount

    def mappings(self):
        return self

    def first(self):
        return self.row


class FakeSession:
    def __init__(self, factory):
        self.factory = factory

    def execute(self, statement, params):
        sql = statement.text
        state = self.factory
        if 'SELECT "ownerUserId" AS owner_user_id' in sql and "FOR UPDATE" not in sql:
            return FakeResult({"owner_user_id": state.outbox["owner_user_id"]})
        if 'FROM "User"' in sql:
            if "FOR KEY SHARE" in sql:
                raise AssertionError(
                    "Owner existence check must not require row-lock privileges"
                )

            return FakeResult(
                {"id": state.outbox["owner_user_id"]}
                if state.owner_exists
                else None
            )
        if 'FROM "NotificationOutbox"' in sql and "FOR UPDATE" in sql:
            return FakeResult(copy.deepcopy(state.outbox))
        if 'SELECT "leaseExpiresAt" > clock_timestamp()' in sql:
            return FakeResult({"active": state.lease_active})
        if 'FROM "NotificationOutboxAttempt"' in sql and "FOR UPDATE" in sql:
            return FakeResult(copy.deepcopy(state.attempt))
        if 'FROM "Notification"' in sql:
            if "FOR UPDATE" in sql:
                raise AssertionError(
                    "Notification lookup must not require UPDATE privilege"
                )
            return FakeResult(copy.deepcopy(state.notification))
        if 'INSERT INTO "Notification"' in sql:
            if state.insert_error is not None and not state.insert_error_raised:
                state.insert_error_raised = True
                raise state.insert_error

            if state.fail_insert:
                raise RuntimeError("injected notification insert failure")
            state.notification = {
                "id": params["id"],
                "user_id": params["user_id"],
                "source_outbox_id": params["source_outbox_id"],
                "title": params["title"],
                "message": params["message"],
                "type": params["type"],
            }
            return FakeResult(copy.deepcopy(state.notification))
        if 'UPDATE "NotificationOutboxAttempt"' in sql:
            state.attempt.update({"status": "SUCCEEDED", "terminal": True, "finished_at": datetime.now(timezone.utc)})
            return FakeResult(rowcount=1)
        if 'UPDATE "NotificationOutbox"' in sql:
            if state.fail_outbox_update:
                raise RuntimeError("injected Outbox finalization failure")
            state.outbox.update({
                "status": "DELIVERED",
                "worker_token": None,
                "lease_expires_at": None,
                "heartbeat_at": None,
                "next_attempt_at": None,
                "delivered_at": datetime.now(timezone.utc),
                "error_category": None,
            })
            return FakeResult(rowcount=1)
        raise AssertionError(f"Unexpected SQL in unit fake: {sql}")


class FakeSessionFactory:
    def __init__(
        self,
        *,
        outbox=None,
        attempt=None,
        notification=None,
        lease_active=True,
        fail_insert=False,
        fail_outbox_update=False,
        insert_error=None,
        notification_after_insert_error=None,
    ):
        self.outbox = outbox or make_event()
        self.attempt = attempt or make_attempt()
        self.notification = notification
        self.lease_active = lease_active
        self.fail_insert = fail_insert
        self.fail_outbox_update = fail_outbox_update
        self.insert_error = insert_error
        self.insert_error_raised = False
        self.notification_after_insert_error = notification_after_insert_error
        self.owner_exists = True
        self.commits = 0
        self.rollbacks = 0

    @contextmanager
    def begin(self):
        snapshot = copy.deepcopy(
            (self.outbox, self.attempt, self.notification)
        )

        try:
            yield FakeSession(self)
        except Exception:
            self.outbox, self.attempt, self.notification = snapshot

            if (
                self.insert_error_raised
                and self.notification_after_insert_error is not None
            ):
                self.notification = copy.deepcopy(
                    self.notification_after_insert_error
                )

            self.rollbacks += 1
            raise
        else:
            self.commits += 1


class NotificationOutboxMaterializerTests(unittest.TestCase):
    def test_db_free_producer_outbox_materializer_and_notification_api_contract(self):
        # This fake URL prevents the shared lazy SQLAlchemy engine import from
        # consulting .env. Engine.connect is also denied during producer use.
        os.environ["DATABASE_URL"] = (
            "postgresql+psycopg2://mf02_test:placeholder@127.0.0.1:5432/"
            "nusantarainsight_ai_test"
        )
        from sqlalchemy.engine import Engine

        original_connect = Engine.connect

        def deny_connection(*args, **kwargs):
            raise AssertionError("DB-free outbox contract test attempted a connection")

        Engine.connect = deny_connection
        try:
            from app.services.canonical_insight_generator import SqlAlchemyInsightRepository

            class FakeProducerDatabase:
                def __init__(self):
                    self.rows_by_event_key = {}

                def execute(self, statement, params):
                    sql = str(statement)
                    if 'INSERT INTO "NotificationOutbox"' not in sql:
                        raise AssertionError("producer executed an unexpected statement")
                    if "ON CONFLICT DO NOTHING" not in sql:
                        raise AssertionError("outbox insert lost duplicate-event protection")
                    self.rows_by_event_key.setdefault(params["event_key"], dict(params))

            producer_db = FakeProducerDatabase()
            repository = SqlAlchemyInsightRepository()
            insight = {
                "id": "insight-contract-1",
                "owner_user_id": OWNER_ID,
                "product_name": "Teh Nusantara",
                "risk": "low",
            }
            repository._enqueue_notification_outbox(producer_db, insight)
            repository._enqueue_notification_outbox(producer_db, insight)
            self.assertEqual(len(producer_db.rows_by_event_key), 1)

            produced = next(iter(producer_db.rows_by_event_key.values()))
            self.assertEqual(produced["event_type"], "INSIGHT_COMPLETED")
            self.assertEqual(produced["event_key"], "mf02:insight:insight-contract-1:completion:v1")
            self.assertEqual(json.loads(produced["payload"]), {
                "contractVersion": 1,
                "title": "Insight Baru Tersedia",
                "message": "Insight untuk produk 'Teh Nusantara' sudah siap.",
                "type": "info",
            })

            outbox = make_event(produced["event_type"])
            outbox.update({
                "id": produced["id"],
                "event_key": produced["event_key"],
                "insight_id": produced["insight_id"],
                "event_type": produced["event_type"],
                "owner_user_id": produced["owner_user_id"],
                "payload": json.loads(produced["payload"]),
            })
            materializer_db = FakeSessionFactory(outbox=outbox)
            result = materialize_notification_outbox(
                materializer_db,
                outbox["id"],
                WORKER_TOKEN,
                notification_id_factory=lambda: "notification-contract-1",
            )
            self.assertEqual(result.notification_id, "notification-contract-1")
            self.assertEqual(materializer_db.outbox["status"], "DELIVERED")
            stored = materializer_db.notification
            self.assertEqual(stored["user_id"], OWNER_ID)
            self.assertEqual(stored["source_outbox_id"], outbox["id"])

            # Assert the real GET route uses authenticated-user scoping, then
            # exercise that Prisma-shaped query against fake materialized rows.
            repository_root = Path(__file__).resolve().parents[3]
            route_source = (repository_root / "app" / "api" / "notifications" / "route.ts").read_text(encoding="utf-8")
            get_start = route_source.index("export async function GET(")
            patch_start = route_source.index("export async function PATCH(", get_start)
            get_source = route_source[get_start:patch_start]
            self.assertRegex(get_source, re.compile(
                r"prisma\.notification\.findMany\(\{\s*where:\s*\{\s*userId:\s*session\.user\.id\s*\}"
            ))

            api_rows = [
                {"id": stored["id"], "userId": stored["user_id"], "sourceOutboxId": stored["source_outbox_id"]},
                {"id": "notification-other-user", "userId": "other-user", "sourceOutboxId": "other-outbox"},
            ]

            def fake_notification_get(session_user_id):
                where = {"userId": session_user_id}
                return [row for row in api_rows if row["userId"] == where["userId"]]

            owner_rows = fake_notification_get(OWNER_ID)
            self.assertEqual([row["id"] for row in owner_rows], [stored["id"]])
            other_user_rows = fake_notification_get("other-user")
            self.assertEqual([row["id"] for row in other_user_rows], ["notification-other-user"])
            self.assertNotIn(stored["id"], [row["id"] for row in other_user_rows])
        finally:
            Engine.connect = original_connect

    def test_materializes_insight_completed_and_maps_notification_fields(self):
        db = FakeSessionFactory()

        result = materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN, notification_id_factory=lambda: "notification-1")

        self.assertEqual(result.notification_id, "notification-1")
        self.assertFalse(result.replayed)
        self.assertEqual(db.notification, {
            "id": "notification-1",
            "user_id": OWNER_ID,
            "source_outbox_id": OUTBOX_ID,
            "title": "Insight Baru Tersedia",
            "message": "Insight untuk produk 'Teh Nusantara' sudah siap.",
            "type": "info",
        })
        self.assertEqual(db.outbox["status"], "DELIVERED")
        self.assertEqual(db.attempt["status"], "SUCCEEDED")
        self.assertEqual(db.commits, 1)

    def test_materializes_high_risk_event(self):
        db = FakeSessionFactory(outbox=make_event("INSIGHT_HIGH_RISK"))

        result = materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN, notification_id_factory=lambda: "notification-risk")

        self.assertEqual(result.notification_id, "notification-risk")
        self.assertEqual(db.notification["type"], "warning")
        self.assertEqual(db.notification["title"], "⚠️ Risiko Tinggi Terdeteksi")

    def test_invalid_payload_is_permanent_and_does_not_write(self):
        event = make_event(payload={"contractVersion": 1, "title": "bad", "message": "bad", "type": "info"})
        db = FakeSessionFactory(outbox=event)

        with self.assertRaises(NotificationOutboxMaterializationError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertEqual(raised.exception.code, "invalid_payload")
        self.assertTrue(raised.exception.permanent)
        self.assertIsNone(db.notification)
        self.assertEqual(db.outbox["status"], "PROCESSING")
        self.assertEqual(db.rollbacks, 1)

    def test_unsupported_event_type_is_permanent_and_does_not_write(self):
        db = FakeSessionFactory(outbox=make_event("INSIGHT_UNKNOWN"))

        with self.assertRaises(NotificationOutboxMaterializationError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertEqual(raised.exception.code, "unsupported_event_type")
        self.assertTrue(raised.exception.permanent)
        self.assertIsNone(db.notification)

    def test_delivered_replay_returns_existing_notification(self):
        event = make_event(status="DELIVERED")
        existing = {
            "id": "notification-existing", "user_id": OWNER_ID,
            "source_outbox_id": OUTBOX_ID, "title": "Insight Baru Tersedia",
            "message": "Insight untuk produk 'Teh Nusantara' sudah siap.", "type": "info",
        }
        db = FakeSessionFactory(outbox=event, notification=existing)

        result = materialize_notification_outbox(db, OUTBOX_ID, "stale-token")

        self.assertEqual(result.notification_id, "notification-existing")
        self.assertTrue(result.replayed)
        self.assertEqual(db.commits, 1)

    def test_existing_source_reference_is_reused_not_duplicated(self):
        existing = {
            "id": "notification-existing", "user_id": OWNER_ID,
            "source_outbox_id": OUTBOX_ID, "title": "Insight Baru Tersedia",
            "message": "Insight untuk produk 'Teh Nusantara' sudah siap.", "type": "info",
        }
        db = FakeSessionFactory(notification=existing)

        result = materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertEqual(result.notification_id, "notification-existing")
        self.assertTrue(result.replayed)
        self.assertEqual(db.notification["id"], "notification-existing")
        self.assertEqual(db.outbox["status"], "DELIVERED")

    def test_insert_failure_rolls_back_notification_attempt_and_outbox(self):
        db = FakeSessionFactory(fail_insert=True)

        with self.assertRaisesRegex(RuntimeError, "injected notification insert failure"):
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertIsNone(db.notification)
        self.assertEqual(db.outbox["status"], "PROCESSING")
        self.assertEqual(db.attempt["status"], "RUNNING")
        self.assertEqual(db.commits, 0)
        self.assertEqual(db.rollbacks, 1)

    def test_finalization_failure_rolls_back_prior_notification_insert(self):
        db = FakeSessionFactory(fail_outbox_update=True)

        with self.assertRaisesRegex(RuntimeError, "injected Outbox finalization failure"):
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertIsNone(db.notification)
        self.assertEqual(db.outbox["status"], "PROCESSING")
        self.assertEqual(db.attempt["status"], "RUNNING")
        self.assertEqual(db.commits, 0)
        self.assertEqual(db.rollbacks, 1)

    def test_expired_lease_is_a_stale_claim_without_finalization(self):
        db = FakeSessionFactory(lease_active=False)

        with self.assertRaises(NotificationOutboxMaterializationError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertEqual(raised.exception.code, "lease_expired")
        self.assertTrue(raised.exception.stale_claim)
        self.assertIsNone(db.notification)
        self.assertEqual(db.outbox["status"], "PROCESSING")

    def test_non_processing_event_is_explicitly_rejected_without_writes(self):
        db = FakeSessionFactory(outbox=make_event(status="PENDING"))

        with self.assertRaises(NotificationOutboxMaterializationError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertEqual(raised.exception.code, "claim_required")
        self.assertTrue(raised.exception.stale_claim)
        self.assertIsNone(db.notification)
        self.assertEqual(db.outbox["status"], "PENDING")


    def test_missing_owner_returns_owner_unavailable(self):
        db = FakeSessionFactory()
        db.owner_exists = False

        with self.assertRaises(NotificationOutboxMaterializationError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertEqual(raised.exception.code, "owner_unavailable")
        self.assertTrue(raised.exception.stale_claim)
        self.assertIsNone(db.notification)
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)

    def test_owner_fk_violation_returns_owner_unavailable(self):
        db = FakeSessionFactory(
            insert_error=make_integrity_error(
                "23503",
                "Notification_userId_fkey",
            )
        )

        with self.assertRaises(NotificationOutboxMaterializationError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertEqual(raised.exception.code, "owner_unavailable")
        self.assertTrue(raised.exception.stale_claim)
        self.assertIsNone(db.notification)
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)

    def test_unrelated_fk_violation_is_reraised(self):
        error = make_integrity_error(
            "23503",
            "Notification_someOtherRelation_fkey",
        )
        db = FakeSessionFactory(insert_error=error)

        with self.assertRaises(IntegrityError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertIs(raised.exception, error)
        self.assertIsNone(db.notification)
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)

    def test_source_outbox_unique_conflict_retries_and_reuses_notification(self):
        concurrent_notification = {
            "id": "notification-created-concurrently",
            "user_id": OWNER_ID,
            "source_outbox_id": OUTBOX_ID,
            "title": "Insight Baru Tersedia",
            "message": "Insight untuk produk 'Teh Nusantara' sudah siap.",
            "type": "info",
        }

        db = FakeSessionFactory(
            insert_error=make_integrity_error(
                "23505",
                "Notification_sourceOutboxId_key",
            ),
            notification_after_insert_error=concurrent_notification,
        )

        result = materialize_notification_outbox(
            db,
            OUTBOX_ID,
            WORKER_TOKEN,
            notification_id_factory=lambda: "notification-new",
        )

        self.assertEqual(
            result.notification_id,
            "notification-created-concurrently",
        )
        self.assertTrue(result.replayed)
        self.assertEqual(db.notification, concurrent_notification)
        self.assertEqual(db.outbox["status"], "DELIVERED")
        self.assertEqual(db.attempt["status"], "SUCCEEDED")
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 1)

    def test_unrelated_integrity_error_is_reraised(self):
        error = make_integrity_error(
            "23505",
            "Notification_unrelated_unique_constraint",
        )
        db = FakeSessionFactory(insert_error=error)

        with self.assertRaises(IntegrityError) as raised:
            materialize_notification_outbox(db, OUTBOX_ID, WORKER_TOKEN)

        self.assertIs(raised.exception, error)
        self.assertIsNone(db.notification)
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)


if __name__ == "__main__":
    unittest.main()
