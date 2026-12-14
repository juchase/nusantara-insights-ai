from __future__ import annotations

import copy
import os
import threading
import time
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch

from sqlalchemy.exc import OperationalError

from app.services.notification_outbox_dispatcher import (
    OutboxClaim,
    RecoverySummary,
    claim_pending_notification_outbox,
    finalize_notification_outbox_failure,
    is_transient_database_error,
    recover_expired_notification_outbox,
    retry_delay_seconds,
)
from app.services.notification_outbox_materializer import NotificationOutboxMaterializationError
from app.workers.notification_outbox_dispatcher import (
    DispatcherConfig,
    NotificationOutboxDispatcherRuntime,
    create_runtime_session_factory,
    run_with_shutdown,
)


def event(*, status="PENDING", attempt_count=0, retry_cycle=1, due=True,
          lease_expired=False, max_attempts=4):
    return {
        "id": "outbox-1", "event_key": "mf02:insight:insight-1:completion:v1",
        "insight_id": "insight-1", "event_type": "INSIGHT_COMPLETED",
        "owner_user_id": "owner-1", "status": status, "retry_cycle": retry_cycle,
        "attempt_count": attempt_count, "max_attempts": max_attempts,
        "worker_token": "token-1" if status == "PROCESSING" else None,
        "lease_active": not lease_expired, "due": due,
    }


class Result:
    def __init__(self, rows=None, rowcount=0):
        self.rows = rows or []
        self.rowcount = rowcount

    def mappings(self):
        return self

    def all(self):
        return self.rows

    def first(self):
        return self.rows[0] if self.rows else None


class FakeDb:
    def __init__(self, state):
        self.state = state

    def execute(self, statement, params):
        sql = statement.text
        state = self.state
        if 'SELECT id, "retryCycle" AS retry_cycle' in sql:
            row = state["outbox"]
            if row["status"] == "PROCESSING" and not row["lease_active"]:
                return Result([{
                    "id": row["id"], "retry_cycle": row["retry_cycle"],
                    "attempt_number": row["attempt_count"], "max_attempts": row["max_attempts"],
                    "worker_token": row["worker_token"],
                }])
            return Result()
        if "SELECT id, \"eventKey\" AS event_key" in sql:
            row = state["outbox"]
            if (row["status"] == "PENDING" and row["due"]
                    and row["attempt_count"] < row["max_attempts"]
                    and not (row["retry_cycle"] > 1 and row["attempt_count"] == 0)):
                return Result([copy.deepcopy(row)])
            return Result()
        if 'UPDATE "NotificationOutbox"' in sql and 'RETURNING "attemptCount"' in sql:
            row = state["outbox"]
            if (row["status"] != "PENDING" or not row["due"]
                    or row["retry_cycle"] != params["retry_cycle"]
                    or row["attempt_count"] != params["previous_attempt_count"]):
                return Result()
            row.update({"status": "PROCESSING", "attempt_count": params["attempt_number"],
                        "worker_token": params["worker_token"], "lease_active": True})
            return Result([{"attempt_count": row["attempt_count"]}])
        if 'INSERT INTO "NotificationOutboxAttempt"' in sql:
            if state.get("fail_attempt_insert"):
                raise RuntimeError("attempt insert rejected")
            state["attempts"].append({
                "id": params["attempt_id"], "outbox_id": params["outbox_id"],
                "retry_cycle": params["retry_cycle"], "attempt_number": params["attempt_number"],
                "attempt_kind": params["attempt_kind"], "status": "RUNNING",
                "worker_token": params["worker_token"], "terminal": False, "finished_at": None,
            })
            return Result(rowcount=1)
        if 'FROM "NotificationOutbox"' in sql and "FOR UPDATE" in sql:
            row = state["outbox"]
            return Result([{
                "id": row["id"], "status": row["status"], "retry_cycle": row["retry_cycle"],
                "attempt_count": row["attempt_count"], "max_attempts": row["max_attempts"],
                "worker_token": row["worker_token"],
            }])
        if 'SELECT "leaseExpiresAt" >' in sql:
            return Result([{"active": state["outbox"]["lease_active"]}])
        if 'SELECT "leaseExpiresAt" <=' in sql:
            return Result([{"expired": not state["outbox"]["lease_active"]}])
        if 'FROM "NotificationOutboxAttempt"' in sql and "FOR UPDATE" in sql:
            row = next((attempt for attempt in state["attempts"]
                        if attempt["outbox_id"] == params["outbox_id"]
                        and attempt["retry_cycle"] == params["retry_cycle"]
                        and attempt["attempt_number"] == params["attempt_number"]), None)
            return Result([copy.deepcopy(row)] if row else [])
        if 'UPDATE "NotificationOutboxAttempt"' in sql:
            row = next((attempt for attempt in state["attempts"]
                        if attempt["outbox_id"] == params["outbox_id"]
                        and attempt["retry_cycle"] == params["retry_cycle"]
                        and attempt["attempt_number"] == params["attempt_number"]
                        and attempt["worker_token"] == params["worker_token"]
                        and attempt["status"] == "RUNNING"), None)
            if row is None:
                return Result(rowcount=0)
            row.update({"status": params.get("attempt_status", "TRANSIENT_FAILED"),
                        "terminal": params["terminal"], "finished_at": "finished",
                        "error_category": params.get("error_category", "lease_expired")})
            return Result(rowcount=1)
        if 'UPDATE "NotificationOutbox"' in sql:
            row = state["outbox"]
            lease_matches = (not row["lease_active"] if "\"leaseExpiresAt\" <=" in sql
                             else row["lease_active"])
            if (row["status"] != "PROCESSING" or row["retry_cycle"] != params["retry_cycle"]
                    or row["attempt_count"] != params["attempt_number"]
                    or row["worker_token"] != params["worker_token"]
                    or not lease_matches):
                return Result(rowcount=0)
            row.update({"status": params["outbox_status"], "worker_token": None,
                        "lease_active": False, "error_category": params.get("error_category", "lease_expired")})
            return Result(rowcount=1)
        raise AssertionError(f"Unexpected SQL: {sql}")


class FakeFactory:
    def __init__(self, outbox=None, *, fail_attempt_insert=False):
        self.state = {"outbox": outbox or event(), "attempts": [],
                      "fail_attempt_insert": fail_attempt_insert}
        self.commits = 0
        self.rollbacks = 0

    @contextmanager
    def begin(self):
        snapshot = copy.deepcopy(self.state)
        try:
            yield FakeDb(self.state)
        except Exception:
            self.state = snapshot
            self.rollbacks += 1
            raise
        else:
            self.commits += 1


def make_claim(*, cycle=1, attempt=1, token="token-1"):
    return OutboxClaim("outbox-1", cycle, attempt, token, "attempt-1", "INSIGHT_COMPLETED",
                       "mf02:insight:insight-1:completion:v1")


class DispatcherServiceTests(unittest.TestCase):
    def test_due_event_claim_and_attempt_are_atomic(self):
        db = FakeFactory()
        claims = claim_pending_notification_outbox(
            db, worker_token_factory=lambda: "token-1", attempt_id_factory=lambda: "attempt-1"
        )
        self.assertEqual(len(claims), 1)
        self.assertEqual(db.state["outbox"]["status"], "PROCESSING")
        self.assertEqual(db.state["outbox"]["attempt_count"], 1)
        self.assertEqual(db.state["attempts"][0]["attempt_kind"], "INITIAL")
        self.assertEqual(db.commits, 1)

    def test_not_due_terminal_and_new_manual_cycle_without_requester_are_not_claimed(self):
        for row in (event(due=False), event(attempt_count=4), event(retry_cycle=2)):
            db = FakeFactory(row)
            self.assertEqual(claim_pending_notification_outbox(db), [])
            self.assertEqual(db.state["attempts"], [])

    def test_attempt_insert_failure_rolls_back_outbox_claim(self):
        db = FakeFactory(fail_attempt_insert=True)
        with self.assertRaisesRegex(RuntimeError, "attempt insert rejected"):
            claim_pending_notification_outbox(db)
        self.assertEqual(db.state["outbox"]["status"], "PENDING")
        self.assertEqual(db.state["outbox"]["attempt_count"], 0)
        self.assertEqual(db.state["attempts"], [])
        self.assertEqual(db.rollbacks, 1)

    def test_automatic_attempt_kind_and_retry_delays(self):
        row = event(attempt_count=1, status="PENDING")
        db = FakeFactory(row)
        claim_pending_notification_outbox(db, worker_token_factory=lambda: "token-2")
        self.assertEqual(db.state["attempts"][0]["attempt_kind"], "AUTOMATIC_RETRY")
        self.assertEqual([retry_delay_seconds(n) for n in (1, 2, 3)], [60, 300, 900])

    def test_transient_failure_schedules_retry_and_attempt_four_is_terminal(self):
        for number, expected_status, expected_terminal in (
            (1, "PENDING", False), (4, "FAILED", True),
        ):
            db = FakeFactory(event(status="PROCESSING", attempt_count=number))
            db.state["outbox"]["worker_token"] = "token-1"
            db.state["attempts"].append({
                "id": f"attempt-{number}", "outbox_id": "outbox-1", "retry_cycle": 1,
                "attempt_number": number, "status": "RUNNING", "worker_token": "token-1",
                "terminal": False, "finished_at": None,
            })
            result = finalize_notification_outbox_failure(db, make_claim(attempt=number),
                                                          error_category="database_transient", permanent=False)
            self.assertEqual(result.status, expected_status)
            self.assertEqual(db.state["attempts"][0]["terminal"], expected_terminal)

    def test_permanent_failure_and_stale_identity(self):
        db = FakeFactory(event(status="PROCESSING", attempt_count=1))
        db.state["outbox"]["worker_token"] = "token-1"
        db.state["attempts"].append({
            "id": "attempt-1", "outbox_id": "outbox-1", "retry_cycle": 1,
            "attempt_number": 1, "status": "RUNNING", "worker_token": "token-1",
            "terminal": False, "finished_at": None,
        })
        result = finalize_notification_outbox_failure(db, make_claim(token="wrong"),
                                                      error_category="unexpected_error", permanent=True)
        self.assertEqual(result.status, "stale")
        self.assertEqual(db.state["outbox"]["status"], "PROCESSING")
        result = finalize_notification_outbox_failure(db, make_claim(),
                                                      error_category="invalid_payload", permanent=True)
        self.assertEqual(result.status, "FAILED")
        self.assertEqual(db.state["attempts"][0]["status"], "PERMANENT_FAILED")

    def test_wrong_token_cycle_or_attempt_never_mutates_current_claim(self):
        for stale_claim in (
            make_claim(token="wrong-token"), make_claim(cycle=2), make_claim(attempt=2),
        ):
            db = FakeFactory(event(status="PROCESSING", attempt_count=1))
            db.state["outbox"]["worker_token"] = "token-1"
            db.state["attempts"].append({
                "id": "attempt-1", "outbox_id": "outbox-1", "retry_cycle": 1,
                "attempt_number": 1, "status": "RUNNING", "worker_token": "token-1",
                "terminal": False, "finished_at": None,
            })
            before = copy.deepcopy(db.state)
            result = finalize_notification_outbox_failure(
                db, stale_claim, error_category="late", permanent=True,
            )
            self.assertEqual(result.status, "stale")
            self.assertEqual(db.state, before)

    def test_delivered_event_cannot_be_failed_and_attempt_four_recovery_is_terminal(self):
        delivered = FakeFactory(event(status="DELIVERED", attempt_count=1))
        self.assertEqual(finalize_notification_outbox_failure(
            delivered, make_claim(), error_category="late", permanent=True,
        ).status, "already_delivered")
        self.assertEqual(delivered.state["outbox"]["status"], "DELIVERED")

        db = FakeFactory(event(status="PROCESSING", attempt_count=4, lease_expired=True))
        db.state["outbox"]["worker_token"] = "token-1"
        db.state["attempts"].append({
            "id": "attempt-4", "outbox_id": "outbox-1", "retry_cycle": 1,
            "attempt_number": 4, "status": "RUNNING", "worker_token": "token-1",
            "terminal": False, "finished_at": None,
        })
        summary = recover_expired_notification_outbox(db)
        self.assertEqual(summary.terminal_count, 1)
        self.assertEqual(db.state["outbox"]["status"], "FAILED")
        self.assertTrue(db.state["attempts"][0]["terminal"])

    def test_recovery_only_recovers_matching_expired_attempt(self):
        db = FakeFactory(event(status="PROCESSING", attempt_count=1, lease_expired=True))
        db.state["outbox"]["worker_token"] = "token-1"
        db.state["attempts"].append({
            "id": "attempt-1", "outbox_id": "outbox-1", "retry_cycle": 1,
            "attempt_number": 1, "status": "RUNNING", "worker_token": "token-1",
            "terminal": False, "finished_at": None,
        })
        result = recover_expired_notification_outbox(db)
        self.assertEqual(result, RecoverySummary(1, 0, 0))
        self.assertEqual(db.state["outbox"]["status"], "PENDING")
        self.assertEqual(db.state["attempts"][0]["status"], "TRANSIENT_FAILED")

        active = FakeFactory(event(status="PROCESSING", attempt_count=1))
        active.state["outbox"]["worker_token"] = "token-1"
        active.state["attempts"] = [{
            "id": "attempt-1", "outbox_id": "outbox-1", "retry_cycle": 1,
            "attempt_number": 1, "status": "RUNNING", "worker_token": "token-1",
            "terminal": False, "finished_at": None,
        }]
        self.assertEqual(recover_expired_notification_outbox(active).recovered_count, 0)

    def test_transient_database_errors_are_explicit(self):
        transient = OperationalError("db", {}, SimpleNamespace(sqlstate="40001"))
        permanent = OperationalError("db", {}, SimpleNamespace(sqlstate="28P01"))
        self.assertTrue(is_transient_database_error(transient))
        self.assertFalse(is_transient_database_error(permanent))
        self.assertFalse(is_transient_database_error(RuntimeError("unknown")))


class DispatcherRuntimeTests(unittest.TestCase):
    def test_batch_size_default_matches_environment_factory_and_override(self):
        with patch.dict(os.environ, {}, clear=True):
            direct = DispatcherConfig()
            from_environment = DispatcherConfig.from_env()
            self.assertEqual(direct.batch_size, 1)
            self.assertEqual(from_environment.batch_size, direct.batch_size)

            os.environ["NOTIFICATION_OUTBOX_BATCH_SIZE"] = "7"
            self.assertEqual(DispatcherConfig.from_env().batch_size, 7)

    class FakeStopEvent:
        def __init__(self):
            self.value = False
            self.waits = []

        def is_set(self):
            return self.value

        def set(self):
            self.value = True

        def wait(self, seconds):
            self.waits.append(seconds)
            return self.value

    def test_shutdown_after_recovery_does_not_claim(self):
        runtime = NotificationOutboxDispatcherRuntime(
            object(), recover=lambda _db: (runtime.request_shutdown() or RecoverySummary(0, 0, 0)),
            claim=lambda *_args, **_kwargs: self.fail("claim should not run after shutdown"),
        )
        runtime._poll()

    def test_idle_shutdown_and_active_work_drain(self):
        runtime = NotificationOutboxDispatcherRuntime(
            object(), recover=lambda _db: RecoverySummary(0, 0, 0), claim=lambda *_a, **_k: [],
            sleep=lambda _seconds: runtime.request_shutdown(),
        )
        runtime._poll()
        self.assertTrue(runtime.shutdown_event.is_set())

        runtime = NotificationOutboxDispatcherRuntime(
            object(), materialize=lambda *_args: (runtime.request_shutdown() or SimpleNamespace(
                replayed=False, notification_id="notification-1")),
        )
        self.assertTrue(runtime._process_claim_until_done(make_claim()))
        self.assertTrue(runtime.shutdown_event.is_set())

    def test_drain_timeout_does_not_force_failure_finalization(self):
        entered = threading.Event()
        release = threading.Event()
        finalized = []
        runtime = NotificationOutboxDispatcherRuntime(
            object(), config=DispatcherConfig(drain_timeout_seconds=0.02),
            materialize=lambda *_args: (entered.set(), release.wait(),
                                        (_ for _ in ()).throw(NotificationOutboxMaterializationError(
                                            "bad", "bad", permanent=True)))[-1],
            finalize_failure=lambda *args, **kwargs: finalized.append((args, kwargs)),
        )
        def request_after_start():
            entered.wait(1)
            runtime.request_shutdown()
        signal_thread = threading.Thread(target=request_after_start, daemon=True)
        signal_thread.start()
        self.assertFalse(runtime._process_claim_until_done(make_claim()))
        release.set()
        signal_thread.join(timeout=1)
        time.sleep(0.02)
        self.assertEqual(finalized, [])

    def test_transient_recovery_failure_backs_off_then_polling_resumes(self):
        calls = []
        event = self.FakeStopEvent()

        def recover(_db):
            calls.append("recovery")
            if len(calls) == 1:
                raise OperationalError("temporary", {}, SimpleNamespace(sqlstate="08006"))
            return RecoverySummary(0, 0, 0)

        def claim(*_args, **_kwargs):
            calls.append("claim")
            event.set()
            return []

        runtime = NotificationOutboxDispatcherRuntime(object(), recover=recover, claim=claim)
        runtime.shutdown_event = event
        runtime.sleep = lambda _seconds: None
        runtime._poll()
        self.assertEqual(calls, ["recovery", "recovery", "claim"])
        self.assertEqual(event.waits, [1.0])

    def test_backoff_is_exponential_capped_and_unknown_errors_are_fatal(self):
        runtime = NotificationOutboxDispatcherRuntime(object())
        event = self.FakeStopEvent()
        runtime.shutdown_event = event
        runtime._poll_backoff_seconds = 20
        delays = []
        for _ in range(4):
            runtime._wait_backoff("claim", OperationalError("temporary", {}, SimpleNamespace(sqlstate="08006")))
            delays.append(event.waits[-1])
        self.assertEqual(delays, [20, 30, 30, 30])
        runtime = NotificationOutboxDispatcherRuntime(
            object(), recover=lambda _db: (_ for _ in ()).throw(RuntimeError("bad config")),
        )
        with self.assertRaisesRegex(RuntimeError, "bad config"):
            runtime._poll()

    def test_materializer_error_classes_and_replay_do_not_duplicate_finalization(self):
        calls = []
        db_failure = lambda *_a, **kwargs: (calls.append(kwargs) or SimpleNamespace(status="FAILED"))
        permanent = NotificationOutboxMaterializationError("invalid_payload", "invalid", permanent=True)
        runtime = NotificationOutboxDispatcherRuntime(
            object(), materialize=lambda *_a: (_ for _ in ()).throw(permanent), finalize_failure=db_failure,
        )
        runtime._process_claim(make_claim())
        self.assertEqual(calls[-1], {"error_category": "invalid_payload", "permanent": True})

        stale = NotificationOutboxMaterializationError("ownership_lost", "stale", permanent=False, stale_claim=True)
        runtime.materialize = lambda *_a: (_ for _ in ()).throw(stale)
        runtime._process_claim(make_claim())
        self.assertEqual(len(calls), 1)

        runtime.materialize = lambda *_a: SimpleNamespace(replayed=True, notification_id="notification-1")
        runtime._process_claim(make_claim())
        self.assertEqual(len(calls), 1)

        runtime.materialize = lambda *_a: (_ for _ in ()).throw(ValueError("private detail"))
        runtime._process_claim(make_claim())
        self.assertEqual(calls[-1], {"error_category": "unexpected_error", "permanent": True})

    def test_runtime_engine_uses_psycopg2_without_opening_connection(self):
        engine, _session_factory = create_runtime_session_factory(
            "postgresql://user:secret@127.0.0.1:5433/example?schema=public"
        )
        try:
            self.assertEqual(engine.url.drivername, "postgresql+psycopg2")
            self.assertNotIn("schema", engine.url.query)
        finally:
            engine.dispose()

    def test_engine_disconnects_once_after_shutdown_or_fatal_error(self):
        class FakeSignals:
            SIGINT = "INT"
            SIGTERM = "TERM"
            handlers = {}

            @classmethod
            def signal(cls, sig, handler):
                previous = cls.handlers.get(sig)
                cls.handlers[sig] = handler
                return previous

        class Engine:
            count = 0

            def dispose(self):
                self.count += 1

        class Runtime:
            def run(self):
                return None

            def request_shutdown(self, *_args):
                return None

        engine = Engine()
        run_with_shutdown(Runtime(), engine, signal_api=FakeSignals)
        self.assertEqual(engine.count, 1)
        class FatalRuntime(Runtime):
            def run(self):
                raise RuntimeError("fatal worker exception")

        engine = Engine()
        with self.assertRaisesRegex(RuntimeError, "fatal worker exception"):
            run_with_shutdown(FatalRuntime(), engine, signal_api=FakeSignals)
        self.assertEqual(engine.count, 1)


if __name__ == "__main__":
    unittest.main()
