"""Atomically materialize a claimed Insight Outbox event as a Notification."""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass
from typing import Any, Callable

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError


_OUTBOX_FOR_UPDATE = text('''
    SELECT id, "eventKey" AS event_key, "insightId" AS insight_id,
           "eventType"::text AS event_type, "ownerUserId" AS owner_user_id,
           payload, status::text AS status, "retryCycle" AS retry_cycle,
           "attemptCount" AS attempt_count, "maxAttempts" AS max_attempts,
           "workerToken" AS worker_token
    FROM "NotificationOutbox"
    WHERE id = :outbox_id
    FOR UPDATE
''')

_OUTBOX_OWNER = text('''
    SELECT "ownerUserId" AS owner_user_id
    FROM "NotificationOutbox"
    WHERE id = :outbox_id
''')

# Read-only owner existence check.
# The Notification.userId foreign key protects the subsequent INSERT
# against a concurrent deletion of the referenced User.
_OWNER_EXISTS = text('''
    SELECT id
    FROM "User"
    WHERE id = :owner_user_id
''')

_LEASE_IS_ACTIVE = text('''
    SELECT "leaseExpiresAt" > clock_timestamp() AS active
    FROM "NotificationOutbox"
    WHERE id = :outbox_id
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

# The Outbox row is already locked FOR UPDATE, serializing materializers
# for the same event. Keep this lookup read-only because the runtime role
# intentionally has no UPDATE privilege on Notification.
_NOTIFICATION_BY_SOURCE = text('''
    SELECT id, "userId" AS user_id, title, message, type,
           "sourceOutboxId" AS source_outbox_id
    FROM "Notification"
    WHERE "sourceOutboxId" = :outbox_id
''')

_INSERT_NOTIFICATION = text('''
    INSERT INTO "Notification" (
        id, "userId", "sourceOutboxId", title, message, type, read,
        "createdAt", "updatedAt"
    ) VALUES (
        :id, :user_id, :source_outbox_id, :title, :message, :type, FALSE,
        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    )
    RETURNING id, "userId" AS user_id, title, message, type,
              "sourceOutboxId" AS source_outbox_id
''')

_COMPLETE_ATTEMPT = text('''
    UPDATE "NotificationOutboxAttempt"
    SET status = 'SUCCEEDED'::"DownstreamAttemptStatus",
        terminal = TRUE,
        "finishedAt" = CURRENT_TIMESTAMP,
        "errorCategory" = NULL
    WHERE "outboxId" = :outbox_id
      AND "retryCycle" = :retry_cycle
      AND "attemptNumber" = :attempt_number
      AND "workerToken" = :worker_token
      AND status = 'RUNNING'::"DownstreamAttemptStatus"
      AND terminal = FALSE
      AND "finishedAt" IS NULL
''')

_COMPLETE_OUTBOX = text('''
    UPDATE "NotificationOutbox"
    SET status = 'DELIVERED'::"NotificationOutboxStatus",
        "workerToken" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NULL,
        "nextAttemptAt" = NULL,
        "deliveredAt" = CURRENT_TIMESTAMP,
        "errorCategory" = NULL,
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE id = :outbox_id
      AND status = 'PROCESSING'::"NotificationOutboxStatus"
      AND "retryCycle" = :retry_cycle
      AND "attemptCount" = :attempt_number
      AND "workerToken" = :worker_token
      AND "leaseExpiresAt" > clock_timestamp()
''')


class NotificationOutboxMaterializationError(RuntimeError):
    """Classified rejection for invalid events or claims that no longer own work."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        permanent: bool,
        stale_claim: bool = False,
    ):
        super().__init__(message)
        self.code = code
        self.permanent = permanent
        self.stale_claim = stale_claim


@dataclass(frozen=True)
class NotificationMaterializationResult:
    notification_id: str
    outbox_id: str
    replayed: bool


def _mapping(result) -> dict[str, Any] | None:
    row = result.mappings().first()
    return dict(row) if row is not None else None


def _permanent(
    code: str,
    message: str,
) -> NotificationOutboxMaterializationError:
    return NotificationOutboxMaterializationError(
        code,
        message,
        permanent=True,
    )


def _stale(
    code: str,
    message: str,
) -> NotificationOutboxMaterializationError:
    return NotificationOutboxMaterializationError(
        code,
        message,
        permanent=False,
        stale_claim=True,
    )


def _decode_payload(value: Any, event_type: str) -> dict[str, Any]:
    if isinstance(value, (str, bytes, bytearray)):
        try:
            value = json.loads(value)
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise _permanent(
                "invalid_payload",
                "Outbox payload is not valid JSON",
            ) from None

    if not isinstance(value, dict):
        raise _permanent(
            "invalid_payload",
            "Outbox payload must be a JSON object",
        )

    if set(value) != {"contractVersion", "title", "message", "type"}:
        raise _permanent(
            "invalid_payload",
            "Outbox payload fields do not match contract v1",
        )

    if type(value.get("contractVersion")) is not int or value["contractVersion"] != 1:
        raise _permanent(
            "invalid_payload",
            "Outbox payload contract version is unsupported",
        )

    if not all(
        isinstance(value.get(key), str)
        for key in ("title", "message", "type")
    ):
        raise _permanent(
            "invalid_payload",
            "Outbox payload text fields must be strings",
        )

    if event_type == "INSIGHT_COMPLETED":
        expected_title = "Insight Baru Tersedia"
        expected_type = "info"
        message_pattern = r"Insight untuk produk '[\s\S]+' sudah siap\."

    elif event_type == "INSIGHT_HIGH_RISK":
        expected_title = "⚠️ Risiko Tinggi Terdeteksi"
        expected_type = "warning"
        message_pattern = r"Produk '[\s\S]+' memerlukan perhatian segera\."

    else:
        raise _permanent(
            "unsupported_event_type",
            "Outbox event type is not supported",
        )

    if (
        value["title"] != expected_title
        or value["type"] != expected_type
        or not value["message"]
        or len(value["title"]) > 160
        or len(value["message"]) > 2000
        or value["message"].strip() != value["message"]
        or re.fullmatch(message_pattern, value["message"]) is None
    ):
        raise _permanent(
            "invalid_payload",
            "Outbox payload does not match its event contract",
        )

    return value


def _validate_event(outbox: dict[str, Any]) -> dict[str, Any]:
    event_type = outbox.get("event_type")

    suffix_by_type = {
        "INSIGHT_COMPLETED": "completion:v1",
        "INSIGHT_HIGH_RISK": "high-risk:v1",
    }

    suffix = suffix_by_type.get(event_type)

    if suffix is None:
        raise _permanent(
            "unsupported_event_type",
            "Outbox event type is not supported",
        )

    expected_key = f"mf02:insight:{outbox['insight_id']}:{suffix}"

    if outbox.get("event_key") != expected_key:
        raise _permanent(
            "invalid_event_key",
            "Outbox event key does not match its source",
        )

    payload = _decode_payload(outbox.get("payload"), event_type)

    expected_payload_type = (
        "info"
        if event_type == "INSIGHT_COMPLETED"
        else "warning"
    )

    if payload["type"] != expected_payload_type:
        raise _permanent(
            "invalid_payload",
            "Outbox payload type does not match its event",
        )

    return payload


def _same_notification(
    row: dict[str, Any],
    outbox: dict[str, Any],
    payload: dict[str, Any],
) -> bool:
    return (
        row.get("source_outbox_id") == outbox["id"]
        and row.get("user_id") == outbox["owner_user_id"]
        and row.get("title") == payload["title"]
        and row.get("message") == payload["message"]
        and row.get("type") == payload["type"]
    )


def _materialize_once(
    session_factory,
    outbox_id: str,
    worker_token: str | None,
    notification_id_factory: Callable[[], str],
) -> NotificationMaterializationResult:

    with session_factory.begin() as db:
        owner_row = _mapping(
            db.execute(
                _OUTBOX_OWNER,
                {"outbox_id": outbox_id},
            )
        )

        if owner_row is None:
            raise _permanent(
                "outbox_not_found",
                "Outbox event does not exist",
            )

        owner_id = owner_row["owner_user_id"]

        # This is intentionally a plain SELECT.
        # Do not add FOR KEY SHARE here: the runtime role must not need
        # UPDATE privilege on User just to check that the owner exists.
        # The Notification.userId foreign key protects the INSERT if a
        # concurrent transaction removes the owner after this check.
        if _mapping(
            db.execute(
                _OWNER_EXISTS,
                {"owner_user_id": owner_id},
            )
        ) is None:
            raise _stale(
                "owner_unavailable",
                "Outbox owner is being deleted or is no longer available",
            )

        outbox = _mapping(
            db.execute(
                _OUTBOX_FOR_UPDATE,
                {"outbox_id": outbox_id},
            )
        )

        if outbox is None:
            raise _permanent(
                "outbox_not_found",
                "Outbox event does not exist",
            )

        if outbox["owner_user_id"] != owner_id:
            raise _stale(
                "owner_changed",
                "Outbox owner changed while acquiring materialization locks",
            )

        if outbox["status"] == "DELIVERED":
            existing = _mapping(
                db.execute(
                    _NOTIFICATION_BY_SOURCE,
                    {"outbox_id": outbox_id},
                )
            )

            if existing is None:
                raise _permanent(
                    "delivered_notification_missing",
                    "Delivered Outbox has no materialized Notification",
                )

            payload = _validate_event(outbox)

            if not _same_notification(existing, outbox, payload):
                raise _permanent(
                    "materialization_conflict",
                    "Existing Notification does not match the Outbox event",
                )

            return NotificationMaterializationResult(
                existing["id"],
                outbox_id,
                replayed=True,
            )

        if outbox["status"] != "PROCESSING":
            raise _stale(
                "claim_required",
                "Outbox event must have an active processing claim",
            )

        if not worker_token or outbox.get("worker_token") != worker_token:
            raise _stale(
                "ownership_lost",
                "Worker no longer owns the Outbox event",
            )

        lease = _mapping(
            db.execute(
                _LEASE_IS_ACTIVE,
                {"outbox_id": outbox_id},
            )
        )

        if not lease or not lease["active"]:
            raise _stale(
                "lease_expired",
                "Outbox lease has expired",
            )

        attempt_number = outbox["attempt_count"]

        if (
            attempt_number < 1
            or attempt_number > outbox["max_attempts"]
            or outbox["max_attempts"] != 4
        ):
            raise _permanent(
                "invalid_attempt_state",
                "Outbox attempt count violates the delivery contract",
            )

        attempt = _mapping(
            db.execute(
                _ATTEMPT_FOR_UPDATE,
                {
                    "outbox_id": outbox_id,
                    "retry_cycle": outbox["retry_cycle"],
                    "attempt_number": attempt_number,
                },
            )
        )

        if (
            attempt is None
            or attempt["status"] != "RUNNING"
            or attempt["terminal"]
            or attempt["finished_at"] is not None
            or attempt["worker_token"] != worker_token
        ):
            raise _stale(
                "attempt_not_owned",
                "No matching active Outbox attempt exists",
            )

        payload = _validate_event(outbox)

        existing = _mapping(
            db.execute(
                _NOTIFICATION_BY_SOURCE,
                {"outbox_id": outbox_id},
            )
        )

        if existing is not None:
            if not _same_notification(existing, outbox, payload):
                raise _permanent(
                    "materialization_conflict",
                    "Existing Notification does not match the Outbox event",
                )

            notification = existing
            replayed = True

        else:
            notification = _mapping(
                db.execute(
                    _INSERT_NOTIFICATION,
                    {
                        "id": str(notification_id_factory()),
                        "user_id": outbox["owner_user_id"],
                        "source_outbox_id": outbox_id,
                        "title": payload["title"],
                        "message": payload["message"],
                        "type": payload["type"],
                    },
                )
            )

            if notification is None:
                raise RuntimeError(
                    "Notification insert returned no row"
                )

            replayed = False

        attempt_result = db.execute(
            _COMPLETE_ATTEMPT,
            {
                "outbox_id": outbox_id,
                "retry_cycle": outbox["retry_cycle"],
                "attempt_number": attempt_number,
                "worker_token": worker_token,
            },
        )

        if attempt_result.rowcount != 1:
            raise _stale(
                "attempt_not_owned",
                "Outbox attempt ownership changed during materialization",
            )

        outbox_result = db.execute(
            _COMPLETE_OUTBOX,
            {
                "outbox_id": outbox_id,
                "retry_cycle": outbox["retry_cycle"],
                "attempt_number": attempt_number,
                "worker_token": worker_token,
            },
        )

        if outbox_result.rowcount != 1:
            raise _stale(
                "ownership_lost",
                "Outbox claim changed during materialization",
            )

        return NotificationMaterializationResult(
            notification["id"],
            outbox_id,
            replayed,
        )


def _integrity_error_details(error: IntegrityError) -> tuple[str | None, str | None]:
    original = getattr(error, "orig", None)
    diagnostic = getattr(original, "diag", None)

    constraint = getattr(diagnostic, "constraint_name", None)
    sqlstate = (
        getattr(original, "pgcode", None)
        or getattr(original, "sqlstate", None)
    )

    return sqlstate, constraint


def _is_source_outbox_unique_conflict(error: IntegrityError) -> bool:
    sqlstate, constraint = _integrity_error_details(error)

    return (
        sqlstate == "23505"
        and constraint == "Notification_sourceOutboxId_key"
    )


def _is_notification_owner_fk_conflict(error: IntegrityError) -> bool:
    sqlstate, constraint = _integrity_error_details(error)

    return (
        sqlstate == "23503"
        and constraint == "Notification_userId_fkey"
    )


def materialize_notification_outbox(
    session_factory,
    outbox_id: str,
    worker_token: str | None = None,
    *,
    notification_id_factory: Callable[[], str] = uuid.uuid4,
) -> NotificationMaterializationResult:
    """Materialize one claimed event; writes and delivery finalization commit atomically.

    The caller supplies the project's SQLAlchemy session factory. The function
    owns its transaction and requires a live PROCESSING claim for new
    materializations. A committed DELIVERED event is replay-safe and returns
    its existing Notification.
    """

    if not isinstance(outbox_id, str) or not outbox_id:
        raise _permanent(
            "invalid_outbox_id",
            "Outbox id is required",
        )

    try:
        return _materialize_once(
            session_factory,
            outbox_id,
            worker_token,
            notification_id_factory,
        )

    except IntegrityError as error:
        # A concurrent materializer may have committed the same source event.
        # The failed transaction is already rolled back by session_factory.begin().
        if _is_source_outbox_unique_conflict(error):
            return _materialize_once(
                session_factory,
                outbox_id,
                worker_token,
                notification_id_factory,
            )

        # If the User is deleted after the read-only owner check but before
        # Notification INSERT, the database FK is the final concurrency guard.
        # Classify only this exact FK violation as a stale claim.
        if _is_notification_owner_fk_conflict(error):
            raise _stale(
                "owner_unavailable",
                "Outbox owner is being deleted or is no longer available",
            ) from None

        # Never hide unrelated database integrity failures.
        raise
