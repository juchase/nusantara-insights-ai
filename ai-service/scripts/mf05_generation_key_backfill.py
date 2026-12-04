"""Operational R1.1 backfill for legacy Insight generation keys.

This module never loads dotenv and never creates an Engine at import time.
Callers may inject a SQLAlchemy Engine into ``run_backfill``. The CLI reads a
database URL only from an explicitly named process environment variable.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from dataclasses import asdict, dataclass
from typing import Any

from sqlalchemy import bindparam, create_engine, text


LEGACY_KEY_PREFIX = "mf05-legacy-v1:"

_COLUMN_SQL = text("""
    SELECT data_type
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'Insight'
      AND column_name = 'generationKey'
""")
_NULL_COUNT_SQL = text('''
    SELECT COUNT(*)
    FROM "Insight"
    WHERE "generationKey" IS NULL
''')
_DUPLICATE_COUNT_SQL = text('''
    SELECT COUNT(*)
    FROM (
        SELECT "generationKey"
        FROM "Insight"
        WHERE "generationKey" IS NOT NULL
        GROUP BY "generationKey"
        HAVING COUNT(*) > 1
    ) AS duplicate_keys
''')
_COLLISION_COUNT_SQL = text('''
    SELECT COUNT(*)
    FROM "Insight" AS candidate
    WHERE candidate."generationKey" IS NULL
      AND EXISTS (
          SELECT 1
          FROM "Insight" AS existing
          WHERE existing."generationKey" =
              'mf05-legacy-v1:' || candidate."id"::text
      )
''')
_SCOPE_COUNT_SQL = text('''
    SELECT scope::text, COUNT(*)
    FROM "Insight"
    WHERE "generationKey" IS NULL
    GROUP BY scope::text
''')
_INVALID_MAPPED_SQL = text('''
    SELECT COUNT(*)
    FROM "Insight" AS i
    LEFT JOIN "ProductMapping" AS m
      ON m.id = i."productMappingId"
    WHERE i."generationKey" IS NULL
      AND (
        (i.scope = 'MAPPED_COMBINED' AND (
          i."productMappingId" IS NULL
          OR i."mappingVersion" IS NULL
          OR i."mappingValidatedAt" IS NULL
          OR i."mappingReviewProductId" IS NULL
          OR i."mappingSalesProductId" IS NULL
          OR i."mappingSalesProductId" IS DISTINCT FROM i."productId"
          OR (
            NOT i."isStale"
            AND (
              m.id IS NULL
              OR m.status::text IS DISTINCT FROM 'VALIDATED'
              OR i."productMappingId" IS DISTINCT FROM m.id
              OR i."mappingSalesProductId" IS DISTINCT FROM m."salesProductId"
              OR i."mappingReviewProductId" IS DISTINCT FROM m."reviewProductId"
              OR i."mappingVersion" IS DISTINCT FROM m.version
              OR i."mappingValidatedAt" IS DISTINCT FROM m."lastValidatedAt"
            )
          )
        ))
        OR (i.scope <> 'MAPPED_COMBINED' AND (
          i."productMappingId" IS NOT NULL
          OR i."mappingVersion" IS NOT NULL
          OR i."mappingValidatedAt" IS NOT NULL
          OR i."mappingReviewProductId" IS NOT NULL
          OR i."mappingSalesProductId" IS NOT NULL
        ))
      )
''')
_BATCH_SELECT_SQL = text('''
    SELECT "id"
    FROM "Insight"
    WHERE "generationKey" IS NULL
    ORDER BY "id"
    LIMIT :batch_size
    FOR UPDATE
''')
_BATCH_UPDATE_SQL = text('''
    UPDATE "Insight"
    SET "generationKey" = 'mf05-legacy-v1:' || "id"::text
    WHERE "id" IN :ids
      AND "generationKey" IS NULL
    RETURNING "id"
''').bindparams(bindparam("ids", expanding=True))

_TARGET_IDENTITY_SQL = text("""
    SELECT current_database(), inet_server_addr()::text, inet_server_port()
""")


@dataclass(frozen=True)
class OperatorConfirmations:
    writers_drained: bool = False
    mapping_revokes_paused: bool = False
    single_worker: bool = False
    target_database: str | None = None
    target_host: str | None = None
    target_port: str | None = None

    @property
    def complete(self) -> bool:
        return (
            self.writers_drained
            and self.mapping_revokes_paused
            and self.single_worker
            and all(value not in (None, "") for value in (
                self.target_database, self.target_host, self.target_port
            ))
        )


@dataclass(frozen=True)
class TargetIdentity:
    database: str
    host: str | None
    port: int | None

    @property
    def confirmation_values(self) -> tuple[str, str, str]:
        return (
            self.database,
            self.host if self.host is not None else "null",
            str(self.port) if self.port is not None else "null",
        )


@dataclass(frozen=True)
class PreflightReport:
    column_type: str | None
    null_candidates: int | None
    duplicate_groups: int | None
    legacy_key_collisions: int | None
    mapped_candidates: int | None
    sales_only_candidates: int | None
    other_scope_candidates: int | None
    invalid_mapping_candidates: int | None

    @property
    def safe(self) -> bool:
        return (
            self.column_type == "text"
            and self.null_candidates is not None
            and self.duplicate_groups == 0
            and self.legacy_key_collisions == 0
            and self.invalid_mapping_candidates == 0
        )


@dataclass(frozen=True)
class BackfillReport:
    status: str
    target_database: str | None
    target_host: str | None
    target_port: int | None
    generation_key_column_type: str | None
    total_candidates_initial: int
    processed: int
    skipped: int
    batches_succeeded: int
    null_remaining: int | None
    duplicate_groups: int | None
    legacy_key_collisions: int | None
    failures: int
    failure_category: str | None
    duration_seconds: float
    mapped_candidates: int
    sales_only_candidates: int
    other_scope_candidates: int
    invalid_mapping_candidates: int | None


class OperatorConfirmationError(ValueError):
    """Write mode was requested without all operational confirmations."""


class BatchUpdateMismatch(RuntimeError):
    """Locked batch rows did not all receive their deterministic key."""


def build_legacy_generation_key(insight_id: str) -> str:
    if not isinstance(insight_id, str) or not insight_id:
        raise ValueError("Insight ID harus berupa string non-kosong.")
    return f"{LEGACY_KEY_PREFIX}{insight_id}"


def _scalar(connection: Any, statement: Any) -> Any:
    row = connection.execute(statement).fetchone()
    return None if row is None else row[0]


def _inspect_connection(connection: Any) -> PreflightReport:
    column_type = _scalar(connection, _COLUMN_SQL)
    if column_type != "text":
        return PreflightReport(
            column_type=column_type,
            null_candidates=None,
            duplicate_groups=None,
            legacy_key_collisions=None,
            mapped_candidates=None,
            sales_only_candidates=None,
            other_scope_candidates=None,
            invalid_mapping_candidates=None,
        )

    null_candidates = int(_scalar(connection, _NULL_COUNT_SQL) or 0)
    duplicate_groups = int(_scalar(connection, _DUPLICATE_COUNT_SQL) or 0)
    collisions = int(_scalar(connection, _COLLISION_COUNT_SQL) or 0)
    invalid_mapped = int(_scalar(connection, _INVALID_MAPPED_SQL) or 0)
    scope_counts = {
        str(scope): int(count)
        for scope, count in connection.execute(_SCOPE_COUNT_SQL).fetchall()
    }
    mapped = scope_counts.get("MAPPED_COMBINED", 0)
    sales_only = scope_counts.get("SALES_ONLY", 0)
    other = sum(
        count for scope, count in scope_counts.items()
        if scope not in {"MAPPED_COMBINED", "SALES_ONLY"}
    )
    return PreflightReport(
        column_type="text",
        null_candidates=null_candidates,
        duplicate_groups=duplicate_groups,
        legacy_key_collisions=collisions,
        mapped_candidates=mapped,
        sales_only_candidates=sales_only,
        other_scope_candidates=other,
        invalid_mapping_candidates=invalid_mapped,
    )


def inspect_database(engine: Any, *, expected_target: TargetIdentity | None = None) -> PreflightReport:
    """Read-only inspection; uses only an injected SQLAlchemy-compatible Engine."""
    with engine.begin() as connection:
        if expected_target is not None and _target_identity(connection) != expected_target:
            raise RuntimeError("Identitas target berubah selama inspeksi.")
        return _inspect_connection(connection)


def _target_identity(connection: Any) -> TargetIdentity:
    row = connection.execute(_TARGET_IDENTITY_SQL).fetchone()
    if row is None or not row[0]:
        raise RuntimeError("Identitas target database tidak tersedia.")
    return TargetIdentity(
        database=str(row[0]),
        host=None if row[1] is None else str(row[1]),
        port=None if row[2] is None else int(row[2]),
    )


def inspect_target(engine: Any) -> TargetIdentity:
    """Return non-secret database identity without inspecting the connection URL."""
    with engine.begin() as connection:
        return _target_identity(connection)


def _base_report(
    status: str,
    preflight: PreflightReport,
    target: TargetIdentity,
    *,
    processed: int = 0,
    skipped: int = 0,
    batches_succeeded: int = 0,
    null_remaining: int | None = None,
    duplicate_groups: int | None = None,
    collisions: int | None = None,
    failures: int = 0,
    failure_category: str | None = None,
    duration: float = 0.0,
) -> BackfillReport:
    return BackfillReport(
        status=status,
        target_database=target.database,
        target_host=target.host,
        target_port=target.port,
        generation_key_column_type=preflight.column_type,
        total_candidates_initial=preflight.null_candidates or 0,
        processed=processed,
        skipped=skipped,
        batches_succeeded=batches_succeeded,
        null_remaining=null_remaining,
        duplicate_groups=duplicate_groups,
        legacy_key_collisions=collisions,
        failures=failures,
        failure_category=failure_category,
        duration_seconds=round(duration, 3),
        mapped_candidates=preflight.mapped_candidates or 0,
        sales_only_candidates=preflight.sales_only_candidates or 0,
        other_scope_candidates=preflight.other_scope_candidates or 0,
        invalid_mapping_candidates=preflight.invalid_mapping_candidates,
    )


def _category(exc: BaseException) -> str:
    original = getattr(exc, "orig", None)
    sqlstate = getattr(original, "sqlstate", None) or getattr(original, "pgcode", None)
    if isinstance(sqlstate, str) and sqlstate:
        return f"{type(exc).__name__}:SQLSTATE-{sqlstate}"
    return type(exc).__name__


def run_backfill(
    engine: Any,
    *,
    batch_size: int = 250,
    dry_run: bool = False,
    confirmations: OperatorConfirmations | None = None,
) -> BackfillReport:
    """Inspect or backfill through an injected Engine; never creates a connection implicitly."""
    if batch_size < 1:
        raise ValueError("batch_size harus lebih besar dari nol.")
    if not dry_run and not (confirmations and confirmations.complete):
        raise OperatorConfirmationError(
            "Write mode memerlukan konfirmasi seluruh writer/lifecycle dihentikan, mapping revoke dijeda, "
            "single worker, dan identitas target database/host/port."
        )

    started = time.monotonic()
    target = inspect_target(engine)
    if not dry_run and confirmations is not None:
        if target.confirmation_values != (
            confirmations.target_database,
            confirmations.target_host,
            confirmations.target_port,
        ):
            empty = PreflightReport(None, None, None, None, None, None, None, None)
            return _base_report(
                "blocked", empty, target,
                failure_category="target_identity_mismatch",
                duration=time.monotonic() - started,
            )
    preflight = inspect_database(engine, expected_target=target)
    if not preflight.safe:
        return _base_report(
            "blocked", preflight, target,
            skipped=preflight.null_candidates or 0,
            null_remaining=preflight.null_candidates,
            duplicate_groups=preflight.duplicate_groups,
            collisions=preflight.legacy_key_collisions,
            failure_category="preflight_unsafe",
            duration=time.monotonic() - started,
        )
    if dry_run:
        return _base_report(
            "dry_run", preflight, target,
            null_remaining=preflight.null_candidates,
            duplicate_groups=preflight.duplicate_groups,
            collisions=preflight.legacy_key_collisions,
            duration=time.monotonic() - started,
        )

    processed = 0
    batches = 0
    skipped = 0
    failures = 0
    failure_category = None
    try:
        while True:
            with engine.begin() as connection:
                if _target_identity(connection) != target:
                    raise RuntimeError("Identitas target berubah selama backfill.")
                ids = [row[0] for row in connection.execute(
                    _BATCH_SELECT_SQL, {"batch_size": batch_size}
                ).fetchall()]
                if not ids:
                    break
                updated_ids = [row[0] for row in connection.execute(
                    _BATCH_UPDATE_SQL, {"ids": ids}
                ).fetchall()]
                if set(updated_ids) != set(ids):
                    raise BatchUpdateMismatch("Batch UPDATE tidak memproses semua row yang dikunci.")
            processed += len(ids)
            batches += 1
    except Exception as exc:
        failures = 1
        failure_category = _category(exc)
        try:
            final = inspect_database(engine, expected_target=target)
        except Exception:
            final = None
        return _base_report(
            "failed", preflight, target,
            processed=processed,
            skipped=(final.null_candidates if final else max(0, (preflight.null_candidates or 0) - processed)) or 0,
            batches_succeeded=batches,
            null_remaining=final.null_candidates if final else None,
            duplicate_groups=final.duplicate_groups if final else None,
            collisions=final.legacy_key_collisions if final else None,
            failures=failures,
            failure_category=failure_category,
            duration=time.monotonic() - started,
        )

    try:
        final = inspect_database(engine, expected_target=target)
    except Exception as exc:
        return _base_report(
            "failed", preflight, target,
            processed=processed,
            skipped=0,
            batches_succeeded=batches,
            null_remaining=None,
            failures=1,
            failure_category=f"final_verification:{_category(exc)}",
            duration=time.monotonic() - started,
        )

    verified = (
        final.safe
        and final.null_candidates == 0
        and final.duplicate_groups == 0
        and final.legacy_key_collisions == 0
        and final.invalid_mapping_candidates == 0
    )
    return _base_report(
        "completed" if verified else "failed",
        preflight,
        target,
        processed=processed,
        skipped=final.null_candidates or 0,
        batches_succeeded=batches,
        null_remaining=final.null_candidates,
        duplicate_groups=final.duplicate_groups,
        collisions=final.legacy_key_collisions,
        failures=0 if verified else 1,
        failure_category=None if verified else "final_verification_failed",
        duration=time.monotonic() - started,
    )


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="MF05 R1.1 legacy generationKey backfill")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="Inspeksi read-only; tidak mengubah row.")
    mode.add_argument("--write", action="store_true", help="Jalankan backfill per transaksi batch.")
    parser.add_argument("--batch-size", type=int, default=250)
    parser.add_argument("--database-url-env", default="MF05_BACKFILL_DATABASE_URL")
    parser.add_argument(
        "--confirm-writers-drained", action="store_true",
        help=("Confirm ALL Insight writers and lifecycle mutators are paused: FastAPI Insight generation, "
              "canonical lifecycle writer, "
              "rebuild scripts, CLI/manual jobs, workers and other jobs that INSERT, UPDATE, activate, "
              "deactivate, or stale Insight rows."),
    )
    parser.add_argument(
        "--confirm-mapping-revokes-paused", action="store_true",
        help=("Confirm ALL ProductMapping status mutations are paused for the backfill, including revoke, "
              "invalidation, validation/status changes, and any other mutation that can change mapping "
              "status or validity."),
    )
    parser.add_argument("--confirm-single-worker", action="store_true")
    parser.add_argument("--confirm-target-database")
    parser.add_argument("--confirm-target-host", help="Use literal 'null' when PostgreSQL reports no host address.")
    parser.add_argument("--confirm-target-port", help="Use literal 'null' when PostgreSQL reports no port.")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    confirmations = OperatorConfirmations(
        writers_drained=args.confirm_writers_drained,
        mapping_revokes_paused=args.confirm_mapping_revokes_paused,
        single_worker=args.confirm_single_worker,
        target_database=args.confirm_target_database,
        target_host=args.confirm_target_host,
        target_port=args.confirm_target_port,
    )
    if args.batch_size < 1:
        print(json.dumps({"status": "blocked", "failure_category": "invalid_batch_size"}))
        return 2
    if args.write and not confirmations.complete:
        print(json.dumps({"status": "blocked", "failure_category": "operator_confirmation_required"}))
        return 2

    database_url = os.environ.get(args.database_url_env)
    if not database_url:
        print(json.dumps({"status": "blocked", "failure_category": "database_url_environment_variable_missing"}))
        return 2

    engine = None
    try:
        engine = create_engine(database_url, hide_parameters=True, pool_pre_ping=True)
        report = run_backfill(
            engine,
            batch_size=args.batch_size,
            dry_run=args.dry_run,
            confirmations=confirmations,
        )
        print(json.dumps(asdict(report), sort_keys=True))
        return 0 if report.status in {"dry_run", "completed"} else 2
    except Exception as exc:
        print(json.dumps({"status": "failed", "failures": 1, "failure_category": _category(exc)}))
        return 1
    finally:
        if engine is not None:
            engine.dispose()


if __name__ == "__main__":
    sys.exit(main())
