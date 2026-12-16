"""Persistent process for dispatching durable Notification Outbox events.

Run from ``ai-service`` with ``python -m app.workers.notification_outbox_dispatcher``.
"""

from __future__ import annotations

import logging
import os
import signal
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Callable
from urllib.parse import unquote

from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker

from app.services.notification_outbox_dispatcher import (
    OutboxClaim,
    claim_pending_notification_outbox,
    finalize_notification_outbox_failure,
    is_transient_database_error,
    recover_expired_notification_outbox,
)
from app.services.notification_outbox_materializer import (
    NotificationOutboxMaterializationError,
    materialize_notification_outbox,
)


logger = logging.getLogger("mf02.notification_outbox_dispatcher")
MAX_POLL_BACKOFF_SECONDS = 30.0
DEFAULT_DRAIN_TIMEOUT_SECONDS = 75.0
DEFAULT_BATCH_SIZE = 1


@dataclass(frozen=True)
class DispatcherConfig:
    poll_interval_seconds: float = 2.0
    batch_size: int = DEFAULT_BATCH_SIZE
    lease_seconds: int = 120
    drain_timeout_seconds: float = DEFAULT_DRAIN_TIMEOUT_SECONDS

    @classmethod
    def from_env(cls) -> "DispatcherConfig":
        return cls(
            poll_interval_seconds=_env_float("NOTIFICATION_OUTBOX_POLL_INTERVAL_SECONDS", 2.0, 0.1, 60),
            batch_size=_env_int("NOTIFICATION_OUTBOX_BATCH_SIZE", DEFAULT_BATCH_SIZE, 1, 100),
            lease_seconds=_env_int("NOTIFICATION_OUTBOX_LEASE_SECONDS", 120, 10, 3600),
            drain_timeout_seconds=_env_float(
                "NOTIFICATION_OUTBOX_DRAIN_TIMEOUT_SECONDS", DEFAULT_DRAIN_TIMEOUT_SECONDS, 0, 3600
            ),
        )


def _env_float(name: str, default: float, minimum: float, maximum: float) -> float:
    raw = os.getenv(name)
    try:
        value = default if raw is None else float(raw)
    except ValueError as error:
        raise RuntimeError(f"{name} must be a number") from error
    if not minimum <= value <= maximum:
        raise RuntimeError(f"{name} must be between {minimum} and {maximum}")
    return value


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    try:
        value = default if raw is None else int(raw)
    except ValueError as error:
        raise RuntimeError(f"{name} must be an integer") from error
    if not minimum <= value <= maximum:
        raise RuntimeError(f"{name} must be between {minimum} and {maximum}")
    return value


def create_runtime_session_factory(database_url: str):
    """Fail fast on configuration and explicitly use the installed psycopg2 driver."""
    if not database_url:
        raise RuntimeError("DATABASE_URL is required for the Outbox dispatcher")
    url = make_url(database_url)
    if url.get_backend_name() != "postgresql":
        raise RuntimeError("DATABASE_URL must target PostgreSQL")
    if url.drivername in {"postgres", "postgresql"}:
        url = url.set(drivername="postgresql+psycopg2")
    if url.drivername != "postgresql+psycopg2":
        raise RuntimeError("Outbox dispatcher requires the psycopg2 SQLAlchemy driver")
    query = dict(url.query)
    configured_schema = query.pop("schema", "public")
    if unquote(str(configured_schema)) != "public":
        raise RuntimeError("Outbox dispatcher supports only the public PostgreSQL schema")
    url = url.set(query=query)
    engine = create_engine(
        url, pool_pre_ping=True, connect_args={"options": "-c search_path=public"}
    )
    return engine, sessionmaker(autocommit=False, autoflush=False, bind=engine)


class NotificationOutboxDispatcherRuntime:
    def __init__(
        self,
        session_factory,
        *,
        config: DispatcherConfig | None = None,
        materialize: Callable = materialize_notification_outbox,
        claim: Callable = claim_pending_notification_outbox,
        recover: Callable = recover_expired_notification_outbox,
        finalize_failure: Callable = finalize_notification_outbox_failure,
        sleep: Callable[[float], None] | None = None,
        clock: Callable[[], float] = time.monotonic,
        worker_id: str | None = None,
    ):
        self.session_factory = session_factory
        self.config = config or DispatcherConfig()
        self.materialize = materialize
        self.claim = claim
        self.recover = recover
        self.finalize_failure = finalize_failure
        self.clock = clock
        self.worker_id = worker_id or str(uuid.uuid4())
        self.shutdown_event = threading.Event()
        # Use an interruptible wait by default; preserve injected test sleepers.
        self.sleep = sleep or self.shutdown_event.wait
        self._active_lock = threading.RLock()
        self._active: set[threading.Thread] = set()
        self._shutdown_deadline: float | None = None
        self._poll_backoff_seconds = 1.0

    def request_shutdown(self, *_args) -> None:
        with self._active_lock:
            if not self.shutdown_event.is_set():
                self._shutdown_deadline = self.clock() + self.config.drain_timeout_seconds
            self.shutdown_event.set()

    def run(self) -> None:
        logger.info("outbox_dispatcher_started", extra={"worker_id": self.worker_id})
        try:
            self._poll()
        except BaseException:
            logger.error("outbox_dispatcher_unexpected_termination", extra={"worker_id": self.worker_id})
            raise
        finally:
            self._drain()
            logger.info("outbox_dispatcher_stopped", extra={"worker_id": self.worker_id})

    def _poll(self) -> None:
        while not self.shutdown_event.is_set():
            try:
                recovery = self.recover(self.session_factory)
                logger.info("outbox_recovery_completed", extra={
                    "worker_id": self.worker_id,
                    "recovered_count": recovery.recovered_count,
                    "terminal_count": recovery.terminal_count,
                    "invalid_count": recovery.invalid_count,
                })
            except Exception as error:
                if not is_transient_database_error(error):
                    logger.error("outbox_recovery_fatal", extra={
                        "worker_id": self.worker_id, "error_type": type(error).__name__,
                    })
                    raise
                if self._wait_backoff("recovery", error):
                    break
                continue

            if self.shutdown_event.is_set():
                break
            try:
                claims = self.claim(
                    self.session_factory,
                    limit=self.config.batch_size,
                    lease_seconds=self.config.lease_seconds,
                )
                self._reset_backoff()
            except Exception as error:
                if not is_transient_database_error(error):
                    logger.error("outbox_poll_fatal", extra={
                        "worker_id": self.worker_id, "error_type": type(error).__name__,
                    })
                    raise
                if self._wait_backoff("claim", error):
                    break
                continue

            if not claims:
                self.sleep(self.config.poll_interval_seconds)
                continue
            for claim in claims:
                if self.shutdown_event.is_set():
                    # Claimed but not started work remains fenced by its lease and recovery.
                    break
                if not self._process_claim_until_done(claim):
                    return

    def _process_claim_until_done(self, claim: OutboxClaim) -> bool:
        outcome: list[BaseException] = []
        abandoned = threading.Event()

        def run_claim() -> None:
            try:
                if self.shutdown_event.is_set():
                    return
                self._process_claim(claim, abandoned=abandoned)
            except BaseException as error:
                outcome.append(error)
            finally:
                with self._active_lock:
                    self._active.discard(thread)

        thread = threading.Thread(target=run_claim, name=f"outbox-{claim.outbox_id}", daemon=True)
        with self._active_lock:
            if self.shutdown_event.is_set():
                return False
            self._active.add(thread)
            thread.start()
        while thread.is_alive():
            if self.shutdown_event.is_set():
                deadline = self._shutdown_deadline or (self.clock() + self.config.drain_timeout_seconds)
                thread.join(timeout=max(0.0, deadline - self.clock()))
                if thread.is_alive():
                    abandoned.set()
                    logger.warning("outbox_drain_timeout", extra=self._claim_log(
                        claim, result="lease_recovery_required", lease_recovery_required=True,
                    ))
                    return False
                break
            thread.join(timeout=0.1)
        if outcome:
            raise outcome[0]
        return True

    def _process_claim(self, claim: OutboxClaim, *, abandoned: threading.Event | None = None) -> None:
        started = self.clock()
        logger.info("outbox_claim_started", extra=self._claim_log(claim, result="processing"))
        try:
            result = self.materialize(self.session_factory, claim.outbox_id, claim.worker_token)
        except NotificationOutboxMaterializationError as error:
            if abandoned is not None and abandoned.is_set():
                return
            if error.stale_claim:
                logger.info("outbox_claim_stale", extra=self._claim_log(claim, result=error.code))
                return
            self._finalize_error(claim, error.code, permanent=error.permanent, duration=started)
        except Exception as error:
            if abandoned is not None and abandoned.is_set():
                return
            if is_transient_database_error(error):
                self._finalize_error(claim, "database_transient", permanent=False, duration=started)
                return
            logger.error("outbox_event_unexpected_error", extra=self._claim_log(
                claim, result="unexpected_error", error_type=type(error).__name__,
            ))
            self._finalize_error(claim, "unexpected_error", permanent=True, duration=started)
        else:
            if abandoned is not None and abandoned.is_set():
                return
            logger.info("outbox_claim_delivered", extra=self._claim_log(
                claim, result="replayed" if result.replayed else "delivered",
                notification_id=result.notification_id, duration_seconds=max(0.0, self.clock() - started),
            ))

    def _finalize_error(self, claim: OutboxClaim, category: str, *, permanent: bool, duration: float) -> None:
        try:
            result = self.finalize_failure(
                self.session_factory, claim, error_category=category, permanent=permanent
            )
        except Exception as error:
            # If the database is unavailable the lease remains the durable recovery mechanism.
            logger.error("outbox_failure_finalization_unavailable", extra=self._claim_log(
                claim, result=category, error_type=type(error).__name__,
            ))
            if is_transient_database_error(error):
                self._wait_backoff("failure_finalization", error)
                return
            raise
        logger.warning("outbox_claim_failed", extra=self._claim_log(
            claim, result=result.status, error_category=category,
            duration_seconds=max(0.0, self.clock() - duration),
        ))

    def _wait_backoff(self, operation: str, error: Exception) -> bool:
        delay = min(self._poll_backoff_seconds, MAX_POLL_BACKOFF_SECONDS)
        logger.warning("outbox_database_operation_retry", extra={
            "worker_id": self.worker_id,
            "operation": operation,
            "error_type": type(error).__name__,
            "delay_seconds": delay,
        })
        self.shutdown_event.wait(delay)
        self._poll_backoff_seconds = min(self._poll_backoff_seconds * 2, MAX_POLL_BACKOFF_SECONDS)
        return self.shutdown_event.is_set()

    def _reset_backoff(self) -> None:
        self._poll_backoff_seconds = 1.0

    def _drain(self) -> None:
        deadline = self._shutdown_deadline or (self.clock() + self.config.drain_timeout_seconds)
        while True:
            with self._active_lock:
                active = tuple(thread for thread in self._active if thread.is_alive())
            if not active:
                return
            remaining = deadline - self.clock()
            if remaining <= 0:
                logger.warning("outbox_drain_timeout", extra={
                    "worker_id": self.worker_id,
                    "active_count": len(active),
                    "lease_recovery_required": True,
                })
                return
            for thread in active:
                thread.join(timeout=min(0.1, remaining))

    def _claim_log(self, claim: OutboxClaim, **extra) -> dict:
        return {
            "worker_id": self.worker_id,
            "outbox_id": claim.outbox_id,
            "retry_cycle": claim.retry_cycle,
            "attempt_number": claim.attempt_number,
            **extra,
        }


def main() -> None:
    config = DispatcherConfig.from_env()
    database_url = os.getenv("DATABASE_URL")
    engine, session_factory = create_runtime_session_factory(database_url)
    runtime = NotificationOutboxDispatcherRuntime(session_factory, config=config)
    run_with_shutdown(runtime, engine)


def run_with_shutdown(runtime, engine, *, signal_api=signal) -> None:
    previous_handlers = {}
    try:
        for sig in (signal_api.SIGINT, signal_api.SIGTERM):
            previous_handlers[sig] = signal_api.signal(sig, runtime.request_shutdown)
        runtime.run()
    finally:
        try:
            for sig, handler in previous_handlers.items():
                signal_api.signal(sig, handler)
        finally:
            engine.dispose()


if __name__ == "__main__":
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(message)s")
    main()
