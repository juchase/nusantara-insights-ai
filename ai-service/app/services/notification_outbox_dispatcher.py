"""PostgreSQL claim, retry, and lease recovery operations for NotificationOutbox."""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from typing import Callable

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, TimeoutError


_CLAIM_CANDIDATES = text('''
    SELECT id, "eventKey" AS event_key, "insightId" AS insight_id,
           "eventType"::text AS event_type, "ownerUserId" AS owner_user_id,
           "retryCycle" AS retry_cycle, "attemptCount" AS attempt_count,
           "maxAttempts" AS max_attempts
    FROM "NotificationOutbox"
    WHERE status = 'PENDING'::"NotificationOutboxStatus"
      AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= clock_timestamp())
      AND "attemptCount" < "maxAttempts"
      -- A new manual cycle needs a durable requester source, which Batch 2C does not create.
      AND NOT ("retryCycle" > 1 AND "attemptCount" = 0)
    ORDER BY "createdAt" ASC, id ASC
    LIMIT :limit
    FOR UPDATE SKIP LOCKED
''')

_CLAIM_OUTBOX = text('''
    UPDATE "NotificationOutbox"
    SET status = 'PROCESSING'::"NotificationOutboxStatus",
        "attemptCount" = :attempt_number,
        "nextAttemptAt" = NULL,
        "workerToken" = :worker_token,
        "leaseExpiresAt" = clock_timestamp() + make_interval(secs => :lease_seconds),
        "heartbeatAt" = clock_timestamp(),
        "startedAt" = clock_timestamp(),
        "updatedAt" = clock_timestamp()
    WHERE id = :outbox_id
      AND status = 'PENDING'::"NotificationOutboxStatus"
      AND "retryCycle" = :retry_cycle
      AND "attemptCount" = :previous_attempt_count
      AND "attemptCount" < "maxAttempts"
      AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= clock_timestamp())
    RETURNING "attemptCount" AS attempt_count
''')

_INSERT_ATTEMPT = text('''
    INSERT INTO "NotificationOutboxAttempt" (
        id, "outboxId", "retryCycle", "attemptNumber", "attemptKind", status,
        "workerToken", terminal, "startedAt"
    ) VALUES (
        :attempt_id, :outbox_id, :retry_cycle, :attempt_number,
        CAST(:attempt_kind AS "DownstreamAttemptKind"),
        'RUNNING'::"DownstreamAttemptStatus", :worker_token, FALSE, clock_timestamp()
    )
''')

_OUTBOX_FOR_UPDATE = text('''
    SELECT id, status::text AS status, "retryCycle" AS retry_cycle,
           "attemptCount" AS attempt_count, "maxAttempts" AS max_attempts,
           "workerToken" AS worker_token
    FROM "NotificationOutbox"
    WHERE id = :outbox_id
    FOR UPDATE
''')

_ATTEMPT_FOR_UPDATE = text('''
    SELECT id, status::text AS status, "workerToken" AS worker_token,
           terminal, "finishedAt" AS finished_at
    FROM "NotificationOutboxAttempt"
    WHERE "outboxId" = :outbox_id
      AND "retryCycle" = :retry_cycle
      AND "attemptNumber" = :attempt_number
    FOR UPDATE
''')

_LEASE_IS_ACTIVE = text('''
    SELECT "leaseExpiresAt" > clock_timestamp() AS active
    FROM "NotificationOutbox"
    WHERE id = :outbox_id
''')

_FAIL_ATTEMPT = text('''
    UPDATE "NotificationOutboxAttempt"
    SET status = CAST(:attempt_status AS "DownstreamAttemptStatus"),
        terminal = :terminal,
        "finishedAt" = clock_timestamp(),
        "errorCategory" = :error_category
    WHERE "outboxId" = :outbox_id
      AND "retryCycle" = :retry_cycle
      AND "attemptNumber" = :attempt_number
      AND "workerToken" = :worker_token
      AND status = 'RUNNING'::"DownstreamAttemptStatus"
      AND terminal = FALSE
      AND "finishedAt" IS NULL
''')

_FAIL_OUTBOX = text('''
    UPDATE "NotificationOutbox"
    SET status = CAST(:outbox_status AS "NotificationOutboxStatus"),
        "workerToken" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NULL,
        "nextAttemptAt" = CASE
            WHEN :outbox_status = 'PENDING'
            THEN clock_timestamp() + make_interval(secs => :delay_seconds)
            ELSE NULL
        END,
        "deliveredAt" = NULL,
        "errorCategory" = :error_category,
        "updatedAt" = clock_timestamp()
    WHERE id = :outbox_id
      AND status = 'PROCESSING'::"NotificationOutboxStatus"
      AND "retryCycle" = :retry_cycle
      AND "attemptCount" = :attempt_number
      AND "workerToken" = :worker_token
      AND "leaseExpiresAt" > clock_timestamp()
''')

_EXPIRED_CANDIDATES = text('''
    SELECT id, "retryCycle" AS retry_cycle, "attemptCount" AS attempt_number,
           "maxAttempts" AS max_attempts, "workerToken" AS worker_token
    FROM "NotificationOutbox"
    WHERE status = 'PROCESSING'::"NotificationOutboxStatus"
      AND "leaseExpiresAt" <= clock_timestamp()
    ORDER BY "leaseExpiresAt" ASC, "createdAt" ASC, id ASC
    LIMIT :limit
    FOR UPDATE SKIP LOCKED
''')

_LEASE_IS_EXPIRED = text('''
    SELECT "leaseExpiresAt" <= clock_timestamp() AS expired
    FROM "NotificationOutbox"
    WHERE id = :outbox_id
''')

_RECOVER_ATTEMPT = text('''
    UPDATE "NotificationOutboxAttempt"
    SET status = 'TRANSIENT_FAILED'::"DownstreamAttemptStatus",
        terminal = :terminal,
        "finishedAt" = clock_timestamp(),
        "errorCategory" = 'lease_expired'
    WHERE "outboxId" = :outbox_id
      AND "retryCycle" = :retry_cycle
      AND "attemptNumber" = :attempt_number
      AND "workerToken" = :worker_token
      AND status = 'RUNNING'::"DownstreamAttemptStatus"
      AND terminal = FALSE
      AND "finishedAt" IS NULL
''')

_RECOVER_OUTBOX = text('''
    UPDATE "NotificationOutbox"
    SET status = CAST(:outbox_status AS "NotificationOutboxStatus"),
        "workerToken" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NULL,
        "nextAttemptAt" = CASE
            WHEN :outbox_status = 'PENDING'
            THEN clock_timestamp() + make_interval(secs => :delay_seconds)
            ELSE NULL
        END,
        "deliveredAt" = NULL,
        "errorCategory" = 'lease_expired',
        "updatedAt" = clock_timestamp()
    WHERE id = :outbox_id
      AND status = 'PROCESSING'::"NotificationOutboxStatus"
      AND "retryCycle" = :retry_cycle
      AND "attemptCount" = :attempt_number
      AND "workerToken" = :worker_token
      AND "leaseExpiresAt" <= clock_timestamp()
''')


class StaleOutboxClaim(RuntimeError):
    """A claim no longer owns the current Outbox attempt."""


@dataclass(frozen=True)
class OutboxClaim:
    outbox_id: str
    retry_cycle: int
    attempt_number: int
    worker_token: str
    attempt_id: str
    event_type: str
    event_key: str


@dataclass(frozen=True)
class FailureFinalization:
    status: str
    retry_at_seconds: int | None = None


@dataclass(frozen=True)
class RecoverySummary:
    recovered_count: int
    terminal_count: int
    invalid_count: int


class _RollbackStale(RuntimeError):
    pass


def _row(result):
    found = result.mappings().first()
    return dict(found) if found is not None else None


def retry_delay_seconds(attempt_number: int) -> int:
    delays = {1: 60, 2: 300, 3: 900}
    if attempt_number not in delays:
        raise ValueError("Only failed attempts 1 through 3 have an automatic retry delay")
    return delays[attempt_number]


def normalize_error_category(value: str | None, *, fallback: str = "unexpected_error") -> str:
    if isinstance(value, str) and len(value) <= 100 and re.fullmatch(r"[a-zA-Z0-9_.-]+", value):
        return value.lower()
    return fallback


def claim_pending_notification_outbox(
    session_factory,
    *,
    limit: int = 1,
    lease_seconds: int = 120,
    worker_token_factory: Callable[[], str] = lambda: str(uuid.uuid4()),
    attempt_id_factory: Callable[[], str] = lambda: str(uuid.uuid4()),
) -> list[OutboxClaim]:
    """Claim due events and insert their RUNNING attempts in one transaction."""
    if not isinstance(limit, int) or limit < 1 or limit > 100:
        raise ValueError("claim limit must be between 1 and 100")
    if not isinstance(lease_seconds, int) or lease_seconds < 10 or lease_seconds > 3600:
        raise ValueError("lease_seconds must be between 10 and 3600")

    claims: list[OutboxClaim] = []
    with session_factory.begin() as db:
        candidates = db.execute(_CLAIM_CANDIDATES, {"limit": limit}).mappings().all()
        for candidate_row in candidates:
            candidate = dict(candidate_row)
            previous_attempt_number = candidate["attempt_count"]
            attempt_number = previous_attempt_number + 1
            retry_cycle = candidate["retry_cycle"]
            if previous_attempt_number == 0:
                # A later cycle needs a requester snapshot from a durable retry request.
                # Batch 2C supports automatic delivery only, so do not fabricate it.
                if retry_cycle != 1:
                    continue
                attempt_kind = "INITIAL"
            else:
                attempt_kind = "AUTOMATIC_RETRY"

            worker_token = str(worker_token_factory())
            attempt_id = str(attempt_id_factory())
            updated = _row(db.execute(_CLAIM_OUTBOX, {
                "attempt_number": attempt_number,
                "lease_seconds": lease_seconds,
                "worker_token": worker_token,
                "outbox_id": candidate["id"],
                "retry_cycle": retry_cycle,
                "previous_attempt_count": previous_attempt_number,
            }))
            if updated is None:
                continue
            db.execute(_INSERT_ATTEMPT, {
                "attempt_id": attempt_id,
                "outbox_id": candidate["id"],
                "retry_cycle": retry_cycle,
                "attempt_number": attempt_number,
                "attempt_kind": attempt_kind,
                "worker_token": worker_token,
            })
            claims.append(OutboxClaim(
                outbox_id=candidate["id"],
                retry_cycle=retry_cycle,
                attempt_number=attempt_number,
                worker_token=worker_token,
                attempt_id=attempt_id,
                event_type=candidate["event_type"],
                event_key=candidate["event_key"],
            ))
    return claims


def _claim_state(db, claim: OutboxClaim):
    outbox = _row(db.execute(_OUTBOX_FOR_UPDATE, {"outbox_id": claim.outbox_id}))
    if outbox is None:
        return "stale", None, None
    if outbox["status"] == "DELIVERED":
        return "delivered", outbox, None
    if (outbox["status"] != "PROCESSING"
            or outbox["retry_cycle"] != claim.retry_cycle
            or outbox["attempt_count"] != claim.attempt_number
            or outbox["worker_token"] != claim.worker_token):
        return "stale", outbox, None
    lease = _row(db.execute(_LEASE_IS_ACTIVE, {"outbox_id": claim.outbox_id}))
    if lease is None or not lease["active"]:
        return "stale", outbox, None
    attempt = _row(db.execute(_ATTEMPT_FOR_UPDATE, {
        "outbox_id": claim.outbox_id,
        "retry_cycle": claim.retry_cycle,
        "attempt_number": claim.attempt_number,
    }))
    if (attempt is None or attempt["status"] != "RUNNING" or attempt["terminal"]
            or attempt["finished_at"] is not None
            or attempt["worker_token"] != claim.worker_token):
        return "stale", outbox, attempt
    return "active", outbox, attempt


def finalize_notification_outbox_failure(
    session_factory,
    claim: OutboxClaim,
    *,
    error_category: str,
    permanent: bool,
) -> FailureFinalization:
    """Fenced failure transition; returns stale without changing newer claims."""
    category = normalize_error_category(error_category)
    try:
        with session_factory.begin() as db:
            state, outbox, _attempt = _claim_state(db, claim)
            if state == "delivered":
                return FailureFinalization("already_delivered")
            if state != "active":
                return FailureFinalization("stale")

            terminal = permanent or claim.attempt_number >= outbox["max_attempts"]
            attempt_status = "PERMANENT_FAILED" if permanent else "TRANSIENT_FAILED"
            outbox_status = "FAILED" if terminal else "PENDING"
            delay_seconds = 0 if terminal else retry_delay_seconds(claim.attempt_number)
            params = {
                "attempt_status": attempt_status,
                "terminal": terminal,
                "error_category": category,
                "outbox_id": claim.outbox_id,
                "retry_cycle": claim.retry_cycle,
                "attempt_number": claim.attempt_number,
                "worker_token": claim.worker_token,
            }
            attempt_update = db.execute(_FAIL_ATTEMPT, params)
            if attempt_update.rowcount != 1:
                raise _RollbackStale()
            outbox_update = db.execute(_FAIL_OUTBOX, {
                **params,
                "outbox_status": outbox_status,
                "delay_seconds": delay_seconds,
            })
            if outbox_update.rowcount != 1:
                raise _RollbackStale()
        return FailureFinalization(outbox_status, None if terminal else delay_seconds)
    except _RollbackStale:
        return FailureFinalization("stale")


def recover_expired_notification_outbox(session_factory, *, limit: int = 50) -> RecoverySummary:
    """Recover only expired PROCESSING rows with their matching RUNNING attempt."""
    if not isinstance(limit, int) or limit < 1 or limit > 100:
        raise ValueError("recovery limit must be between 1 and 100")
    recovered = 0
    terminal = 0
    invalid = 0
    with session_factory.begin() as db:
        candidates = db.execute(_EXPIRED_CANDIDATES, {"limit": limit}).mappings().all()
        for candidate_row in candidates:
            candidate = dict(candidate_row)
            retry_cycle = candidate["retry_cycle"]
            attempt_number = candidate["attempt_number"]
            worker_token = candidate["worker_token"]
            attempt = _row(db.execute(_ATTEMPT_FOR_UPDATE, {
                "outbox_id": candidate["id"],
                "retry_cycle": retry_cycle,
                "attempt_number": attempt_number,
            }))
            if (attempt is None or attempt["status"] != "RUNNING" or attempt["terminal"]
                    or attempt["finished_at"] is not None
                    or attempt["worker_token"] != worker_token):
                invalid += 1
                continue
            expiry = _row(db.execute(_LEASE_IS_EXPIRED, {"outbox_id": candidate["id"]}))
            if expiry is None or not expiry["expired"]:
                continue

            is_terminal = attempt_number >= candidate["max_attempts"]
            outbox_status = "FAILED" if is_terminal else "PENDING"
            delay_seconds = 0 if is_terminal else retry_delay_seconds(attempt_number)
            params = {
                "terminal": is_terminal,
                "outbox_id": candidate["id"],
                "retry_cycle": retry_cycle,
                "attempt_number": attempt_number,
                "worker_token": worker_token,
            }
            attempt_update = db.execute(_RECOVER_ATTEMPT, params)
            if attempt_update.rowcount != 1:
                invalid += 1
                continue
            outbox_update = db.execute(_RECOVER_OUTBOX, {
                **params,
                "outbox_status": outbox_status,
                "delay_seconds": delay_seconds,
            })
            if outbox_update.rowcount != 1:
                raise _RollbackStale()
            recovered += 1
            terminal += int(is_terminal)
    return RecoverySummary(recovered, terminal, invalid)


def is_transient_database_error(error: BaseException) -> bool:
    """Recognize only known connection, concurrency, and database-capacity failures."""
    if isinstance(error, TimeoutError):
        return True
    if isinstance(error, DBAPIError) and error.connection_invalidated:
        return True
    if not isinstance(error, DBAPIError):
        return False
    original = getattr(error, "orig", None)
    sqlstate = getattr(original, "pgcode", None) or getattr(original, "sqlstate", None)
    if isinstance(sqlstate, str) and (
        sqlstate.startswith("08")
        or sqlstate in {"40001", "40P01", "55P03", "57014", "57P01", "57P02", "57P03", "53300"}
    ):
        return True
    return False
