from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import monotonic, sleep
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.services.forecasting_v2 import prediction_lock
from app.services.forecasting_v2.prediction_lock import (
    acquire_prediction_generation_locks,
    prediction_generation_lock_key,
)


def wait_for_advisory_lock_waiter(test_engine, backend_pid, timeout=5):
    """Wait until PostgreSQL itself reports this backend waiting on an advisory lock."""
    deadline = monotonic() + timeout
    statement = text('''
        SELECT EXISTS (
            SELECT 1
            FROM pg_locks
            WHERE pid = :pid
              AND locktype = 'advisory'
              AND NOT granted
        )
    ''')

    while monotonic() < deadline:
        with test_engine.connect() as observer:
            waiting = observer.execute(statement, {"pid": backend_pid}).scalar_one()
        if waiting:
            return True
        # Poll for database-observed state; this delay is not used as evidence.
        sleep(0.01)
    return False


def acquire_in_worker(test_engine, product_id, frequency, acquired, errors, backend_pid):
    connection = test_engine.connect()
    session = Session(bind=connection, autoflush=False)
    try:
        backend_pid.append(session.execute(text("SELECT pg_backend_pid()")).scalar_one())
        session.commit()
        acquire_prediction_generation_locks(session, product_id, (frequency,))
        acquired.set()
        session.commit()
    except Exception as exc:  # surfaced to the owning test thread
        errors.append(exc)
        session.rollback()
    finally:
        session.close()
        connection.close()


def test_same_product_frequency_lock_waits_for_current_generation(test_engine):
    product_id = f"lock-test-{uuid4()}"
    frequency = "D"
    owner_connection = test_engine.connect()
    owner = Session(bind=owner_connection, autoflush=False)
    acquire_prediction_generation_locks(owner, product_id, (frequency,))

    acquired = Event()
    errors = []
    backend_pid = []

    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(
                acquire_in_worker,
                test_engine,
                product_id,
                frequency,
                acquired,
                errors,
                backend_pid,
            )
            assert wait_for_backend_pid(backend_pid)
            assert wait_for_advisory_lock_waiter(test_engine, backend_pid[0])
            assert not acquired.is_set()

            owner.commit()
            assert acquired.wait(timeout=5)
            future.result(timeout=5)

        assert errors == []
    finally:
        owner.rollback()
        owner.close()
        owner_connection.close()


def wait_for_backend_pid(backend_pid, timeout=5):
    deadline = monotonic() + timeout
    while not backend_pid and monotonic() < deadline:
        sleep(0.01)
    return bool(backend_pid)


def test_different_frequency_locks_are_independent(test_engine):
    product_id = f"lock-test-{uuid4()}"
    daily_connection = test_engine.connect()
    daily = Session(bind=daily_connection, autoflush=False)
    acquire_prediction_generation_locks(daily, product_id, ("D",))

    acquired_weekly = Event()
    errors = []
    backend_pid = []

    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(
                acquire_in_worker,
                test_engine,
                product_id,
                "W",
                acquired_weekly,
                errors,
                backend_pid,
            )
            assert acquired_weekly.wait(timeout=5)
            future.result(timeout=5)

        assert errors == []
        assert prediction_generation_lock_key(product_id, "D") != prediction_generation_lock_key(product_id, "W")
        assert daily.execute(
            text("SELECT pg_try_advisory_xact_lock(:lock_key)"),
            {"lock_key": prediction_generation_lock_key(product_id, "W")},
        ).scalar_one() is True
    finally:
        daily.rollback()
        daily.close()
        daily_connection.close()


def test_prediction_generation_lock_is_released_after_exception(test_engine):
    product_id = f"lock-test-exception-{uuid4()}"
    owner_connection = test_engine.connect()
    owner = Session(bind=owner_connection, autoflush=False)

    try:
        with pytest.raises(RuntimeError, match="injected test exception"):
            acquire_prediction_generation_locks(owner, product_id, ("W",))
            raise RuntimeError("injected test exception")
    finally:
        owner.rollback()
        owner.close()
        owner_connection.close()

    probe_connection = test_engine.connect()
    probe = Session(bind=probe_connection, autoflush=False)
    try:
        acquire_prediction_generation_locks(probe, product_id, ("W",))
        probe.commit()
    finally:
        probe.rollback()
        probe.close()
        probe_connection.close()


def test_lock_timeout_leaves_first_transaction_holding_lock(test_engine, monkeypatch):
    product_id = f"lock-test-timeout-{uuid4()}"
    frequency = "D"
    lock_key = prediction_generation_lock_key(product_id, frequency)
    owner_connection = test_engine.connect()
    owner = Session(bind=owner_connection, autoflush=False)
    acquire_prediction_generation_locks(owner, product_id, (frequency,))

    monkeypatch.setattr(prediction_lock, "LOCK_TIMEOUT", "400ms")
    timeout_seen = Event()
    errors = []
    backend_pid = []

    def waiting_generation():
        connection = test_engine.connect()
        session = Session(bind=connection, autoflush=False)
        try:
            backend_pid.append(session.execute(text("SELECT pg_backend_pid()")).scalar_one())
            session.commit()
            acquire_prediction_generation_locks(session, product_id, (frequency,))
            session.commit()
        except Exception as exc:
            errors.append(exc)
            session.rollback()
            timeout_seen.set()
        finally:
            session.close()
            connection.close()

    probe_connection = None
    probe = None
    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(waiting_generation)
            assert wait_for_backend_pid(backend_pid)
            assert wait_for_advisory_lock_waiter(test_engine, backend_pid[0])
            assert timeout_seen.wait(timeout=5)
            future.result(timeout=5)

        assert len(errors) == 1
        original = getattr(errors[0], "orig", None)
        sqlstate = getattr(original, "sqlstate", None) or getattr(original, "pgcode", None)
        assert sqlstate == "55P03"

        probe_connection = test_engine.connect()
        probe = Session(bind=probe_connection, autoflush=False)
        assert probe.execute(
            text("SELECT pg_try_advisory_xact_lock(:lock_key)"),
            {"lock_key": lock_key},
        ).scalar_one() is False
        probe.rollback()

        owner.commit()
        assert probe.execute(
            text("SELECT pg_try_advisory_xact_lock(:lock_key)"),
            {"lock_key": lock_key},
        ).scalar_one() is True
    finally:
        owner.rollback()
        owner.close()
        owner_connection.close()
        if probe is not None:
            probe.rollback()
            probe.close()
        if probe_connection is not None:
            probe_connection.close()
