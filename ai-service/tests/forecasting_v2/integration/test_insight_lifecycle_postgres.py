"""MF05 lifecycle tests for the explicitly guarded disposable PostgreSQL target.

These tests are intentionally not run as part of the current implementation task.
They require the isolated development baseline, including its SQL-only migration.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from threading import Event
from time import monotonic, sleep
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.services.canonical_insight_generator import SqlAlchemyInsightRepository
from app.services.insight_generation_identity import (
    ForecastConfidence,
    ForecastEvaluation,
    ForecastPoint,
    LlmConfiguration,
    MappingIdentity,
    PipelineVersions,
    ReviewIdentity,
    SavedForecastSnapshot,
    build_generation_key,
    build_insight_generation_snapshot,
)
from mf05_lifecycle_sync import advisory_lock_wait_matches, blocked_query_matches


def _wait_for_advisory_blocker(test_engine, waiter_pid, blocker_pid, timeout=5):
    """Require the waiter to be blocked by this PID on the same advisory lock."""
    deadline = monotonic() + timeout
    statement = text("""
        SELECT waiting.pid AS waiter_pid, held.pid AS blocker_pid,
               waiting.locktype AS waiter_locktype, held.locktype AS blocker_locktype,
               waiting.database AS waiter_database, held.database AS blocker_database,
               waiting.classid AS waiter_classid, held.classid AS blocker_classid,
               waiting.objid AS waiter_objid, held.objid AS blocker_objid,
               waiting.objsubid AS waiter_objsubid, held.objsubid AS blocker_objsubid,
               waiting.granted AS waiter_granted, held.granted AS blocker_granted,
               activity.wait_event_type, activity.wait_event,
               pg_blocking_pids(waiting.pid) AS blocking_pids
        FROM pg_locks AS waiting
        JOIN pg_locks AS held
          ON held.locktype='advisory'
         AND held.database IS NOT DISTINCT FROM waiting.database
         AND held.classid IS NOT DISTINCT FROM waiting.classid
         AND held.objid IS NOT DISTINCT FROM waiting.objid
         AND held.objsubid IS NOT DISTINCT FROM waiting.objsubid
        JOIN pg_stat_activity AS activity ON activity.pid=waiting.pid
        WHERE waiting.pid=:waiter_pid AND waiting.locktype='advisory' AND NOT waiting.granted
          AND held.pid=:blocker_pid AND held.granted
    """)
    while monotonic() < deadline:
        with test_engine.connect() as observer:
            row = observer.execute(statement, {
                "waiter_pid": waiter_pid,
                "blocker_pid": blocker_pid,
            }).mappings().first()
            if row and advisory_lock_wait_matches(dict(row), waiter_pid, blocker_pid):
                return True
        sleep(0.01)
    return False


def _wait_for_blocked_query(test_engine, waiter_pid, blocker_pid, query_fragment, timeout=5):
    """Require PostgreSQL to report the intended statement blocked by a specific PID."""
    deadline = monotonic() + timeout
    statement = text("""
        SELECT activity.pid, activity.wait_event_type, activity.query,
               pg_blocking_pids(activity.pid) AS blocking_pids
        FROM pg_stat_activity AS activity WHERE activity.pid=:waiter_pid
    """)
    while monotonic() < deadline:
        with test_engine.connect() as observer:
            row = observer.execute(statement, {
                "waiter_pid": waiter_pid,
            }).mappings().first()
            if row and blocked_query_matches(dict(row), waiter_pid, blocker_pid, query_fragment):
                return True
        sleep(0.01)
    return False


@pytest.fixture
def insight_context(mf05_test_engine):
    ids = {
        "owner": str(uuid4()),
        "sales_dataset": str(uuid4()),
        "review_dataset": str(uuid4()),
        "sales_product": str(uuid4()),
        "review_product": str(uuid4()),
        "mapping": str(uuid4()),
    }
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with mf05_test_engine.begin() as connection:
        connection.execute(text('''
            INSERT INTO "User" (id, email, "createdAt", "updatedAt")
            VALUES (:id, :email, :now, :now)
        '''), {"id": ids["owner"], "email": f'{ids["owner"]}@mf05-lifecycle.test', "now": now})
        for dataset_key, dataset_type in (("sales_dataset", "SALES"), ("review_dataset", "REVIEW")):
            connection.execute(text('''
                INSERT INTO "Dataset" (id, "ownerUserId", type, source, status, "createdAt", "updatedAt")
                VALUES (:id, :owner, CAST(:dataset_type AS "DatasetType"), 'mf05-lifecycle-test',
                        CAST('PROCESSED' AS "DatasetStatus"), :now, :now)
            '''), {"id": ids[dataset_key], "owner": ids["owner"], "dataset_type": dataset_type, "now": now})
        for product_key, dataset_key, name in (
            ("sales_product", "sales_dataset", "Lifecycle Sales Product"),
            ("review_product", "review_dataset", "Lifecycle Review Product"),
        ):
            connection.execute(text('''
                INSERT INTO "Product" (id, "userId", "datasetId", name)
                VALUES (:id, :owner, :dataset, :name)
            '''), {"id": ids[product_key], "owner": ids["owner"], "dataset": ids[dataset_key], "name": name})
    try:
        yield ids
    finally:
        with mf05_test_engine.begin() as connection:
            connection.execute(text('DELETE FROM "NotificationOutbox" WHERE "ownerUserId"=:owner'), {"owner": ids["owner"]})
            connection.execute(text('''
                DELETE FROM "Insight" WHERE "productId" IN (:sales_product, :review_product)
            '''), {"sales_product": ids["sales_product"], "review_product": ids["review_product"]})
            connection.execute(text('DELETE FROM "ProductMappingStatusEvent" WHERE "productMappingId"=:id'), {"id": ids["mapping"]})
            connection.execute(text('DELETE FROM "DatasetProcessingStage" WHERE "ownerUserId"=:owner'), {"owner": ids["owner"]})
            connection.execute(text('DELETE FROM "ProductMapping" WHERE id=:id'), {"id": ids["mapping"]})
            connection.execute(text('DELETE FROM "Review" WHERE "productId"=:id'), {"id": ids["review_product"]})
            connection.execute(text('DELETE FROM "Sales" WHERE "productId"=:id'), {"id": ids["sales_product"]})
            connection.execute(text('DELETE FROM "Prediction" WHERE "productId"=:id'), {"id": ids["sales_product"]})
            connection.execute(text('DELETE FROM "ForecastModelSelection" WHERE "productId"=:id'), {"id": ids["sales_product"]})
            connection.execute(text('DELETE FROM "KeywordSummary" WHERE "productId"=:id'), {"id": ids["review_product"]})
            connection.execute(text('DELETE FROM "Product" WHERE id IN (:sales_product, :review_product)'), {
                "sales_product": ids["sales_product"], "review_product": ids["review_product"],
            })
            connection.execute(text('DELETE FROM "Dataset" WHERE id IN (:sales_dataset, :review_dataset)'), {
                "sales_dataset": ids["sales_dataset"], "review_dataset": ids["review_dataset"],
            })
            connection.execute(text('DELETE FROM "User" WHERE id=:owner'), {"owner": ids["owner"]})


def _validated_mapping(mf05_test_engine, ids):
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with mf05_test_engine.begin() as connection:
        connection.execute(text('''
            INSERT INTO "ProductMapping" (
                id, "ownerUserId", "reviewDatasetId", "salesDatasetId", "reviewProductId",
                "salesProductId", status, version, "createdByUserId", "createdAt", "updatedAt"
            ) VALUES (
                :id, :owner, :review_dataset, :sales_dataset, :review_product,
                :sales_product, CAST('PENDING' AS "ProductMappingStatus"), 1, :owner, :now, :now
            )
        '''), {
            "id": ids["mapping"], "owner": ids["owner"],
            "review_dataset": ids["review_dataset"], "sales_dataset": ids["sales_dataset"],
            "review_product": ids["review_product"], "sales_product": ids["sales_product"], "now": now,
        })
        connection.execute(text("SELECT set_config('app.user_id', :owner, true)"), {"owner": ids["owner"]})
        connection.execute(text("SELECT set_config('app.mapping_reason', 'integration validation', true)"))
        connection.execute(text('''
            UPDATE "ProductMapping"
            SET status=CAST('VALIDATED' AS "ProductMappingStatus"), "updatedAt"=:now
            WHERE id=:id
        '''), {"id": ids["mapping"], "now": now})
        row = connection.execute(text('''
            SELECT id, "ownerUserId", "reviewProductId", "salesProductId", "reviewDatasetId",
                   "salesDatasetId", version, "lastValidatedAt"
            FROM "ProductMapping" WHERE id=:id
        '''), {"id": ids["mapping"]}).one()
    return MappingIdentity(
        product_mapping_id=row[0], owner_user_id=row[1], review_product_id=row[2],
        sales_product_id=row[3], review_dataset_id=row[4], sales_dataset_id=row[5],
        version=row[6], status="VALIDATED", validated_at=row[7],
    )


def _review_context(mapping):
    return ReviewIdentity(
        review_product_id=mapping.review_product_id,
        review_dataset_id=mapping.review_dataset_id,
        observations=(),
        llm_eligible=False,
        top_keyword=None,
        top_category=None,
        positive_percentage=0,
        negative_percentage=0,
        neutral_percentage=0,
        total_reviews=0,
        sentiment_available=False,
        sentiment_trend=None,
    )


def _snapshot(ids, *, growth=12.0, mapping=None):
    forecast = SavedForecastSnapshot(
        frequency="D",
        points=(ForecastPoint(date(2026, 12, 1), 10, "forecasting_v2:D:naive"),),
        selected_model="naive", model_used="naive", strategy="test", fallback_used=False,
        evaluation=ForecastEvaluation("success", "evaluation-v1", 1.0, 1.0, 0.1, 1),
        confidence=ForecastConfidence(75, "available", None, "high", "test", "green"),
        growth=growth, growth_display="meningkat", summary_average=10, summary_minimum=10, summary_maximum=10,
    )
    return build_insight_generation_snapshot(
        product_row={
            "id": ids["sales_product"], "name": "Lifecycle Sales Product", "userId": ids["owner"],
            "type": "SALES", "datasetId": ids["sales_dataset"],
            "joinedDatasetId": ids["sales_dataset"], "datasetOwnerUserId": ids["owner"],
        },
        expected_owner_user_id=ids["owner"], frequency="D",
        scope="MAPPED_COMBINED" if mapping else "SALES_ONLY",
        sales_records=(), sales_source_projection={"growth_percentage": growth, "forecast_trend": "up"},
        forecast=forecast,
        versions=PipelineVersions("aggregation-v1", "rules-v1", "prompt-v1", "output-v1", "llm-v1"),
        llm_configuration=LlmConfiguration("qwen-test", 0.2, 512, 4000, False),
        mapping=mapping,
        review=_review_context(mapping) if mapping else None,
    )


def _record(ids, snapshot, *, insight_id=None):
    key = build_generation_key(snapshot)
    mapping = snapshot.mapping
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    return {
        "id": insight_id or str(uuid4()), "generation_key": key,
        "product_id": ids["sales_product"], "owner_user_id": ids["owner"],
        "product_name": snapshot.product.name, "scope": snapshot.scope,
        "product_mapping_id": mapping.product_mapping_id if mapping else None,
        "mapping_version": mapping.version if mapping else None,
        "mapping_validated_at": mapping.validated_at if mapping else None,
        "mapping_review_product_id": mapping.review_product_id if mapping else None,
        "mapping_sales_product_id": mapping.sales_product_id if mapping else None,
        "summary": "Rule summary", "executive_summary": "Executive summary",
        "insights": "[]", "recommendations": "[]", "sentiment": 0.0,
        "sentiment_available": False, "issue": "unavailable", "trend": "up", "growth": 12.0, "risk": "low",
        "health_score": 75, "llm_used": False, "model": None, "confidence": 75.0,
        "confidence_label": "high", "confidence_message": "test", "confidence_color": "green",
        "freq": snapshot.frequency, "model_version": "naive", "created_at": now, "updated_at": now,
    }


_DIRECT_INSIGHT_INSERT_SQL = text('''
    INSERT INTO "Insight" (
        id, "generationKey", "productId", "ownerUserId", scope, "productMappingId", "mappingVersion",
        "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId",
        "isActive", "isStale", summary, "executiveSummary", insights, recommendations,
        "sentimentScore", "sentimentAvailable", "dominantIssue", "demandTrend", "demandGrowthPct",
        "riskLevel", "healthScore", "llmUsed", "llmModel", confidence,
        "confidenceLabel", "confidenceMessage", "confidenceColor", freq,
        "modelVersion", "createdAt", "updatedAt"
    ) VALUES (
        :id, :generation_key, :product_id, :owner_user_id, CAST(:scope AS "InsightScope"),
        :product_mapping_id, :mapping_version, :mapping_validated_at,
        :mapping_review_product_id, :mapping_sales_product_id, TRUE, FALSE,
        :summary, :executive_summary, CAST(:insights AS jsonb),
        CAST(:recommendations AS jsonb), :sentiment, :sentiment_available, :issue, :trend, :growth,
        :risk, :health_score, :llm_used, :model, :confidence, :confidence_label,
        :confidence_message, :confidence_color, CAST(:freq AS text),
        :model_version, :created_at, :updated_at
    )
''')


def _worker_error_summary(errors):
    if not errors:
        return "no worker exception captured yet"
    parts = []
    for exc in errors:
        original = getattr(exc, "orig", None)
        code = (
            getattr(original, "sqlstate", None)
            or getattr(original, "pgcode", None)
            or getattr(exc, "code", None)
        )
        message = " ".join(str(exc).split())
        if len(message) > 300:
            message = message[:297] + "..."
        parts.append(f"{type(exc).__name__}[{code or 'no_code'}]: {message}")
    return " | ".join(parts)


def _persist(repo, session, ids, snapshot, *, insight_id=None, validate=None):
    record = _record(ids, snapshot, insight_id=insight_id)
    context = {
        "product_id": ids["sales_product"], "frequency": snapshot.frequency,
        "scope": snapshot.scope,
        "product_mapping_id": snapshot.mapping.product_mapping_id if snapshot.mapping else None,
    }
    return repo.persist_lifecycle(
        session, record, active_context=context, generation_snapshot=snapshot,
        validate_fingerprint=validate or (lambda: snapshot),
    )


def _active_rows(mf05_test_engine, product_id):
    with mf05_test_engine.connect() as connection:
        return connection.execute(text('''
            SELECT id, "generationKey", "isActive", "isStale"
            FROM "Insight" WHERE "productId"=:product_id ORDER BY "createdAt", id
        '''), {"product_id": product_id}).fetchall()


def test_two_connections_same_generation_key_reuse_one_active_row(mf05_test_engine, insight_context):
    ids = insight_context
    repo = SqlAlchemyInsightRepository()
    snapshot = _snapshot(ids)
    first_locked, release_first = Event(), Event()
    second_connected = Event()
    pids, results, errors = {}, [], []

    def writer(name, validator=None):
        connection = mf05_test_engine.connect()
        session = Session(bind=connection, autoflush=False)
        try:
            pids[name] = session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            if name == "second":
                second_connected.set()
            result = _persist(repo, session, ids, snapshot, validate=validator)
            session.commit()
            results.append(result)
        except Exception as exc:
            errors.append(exc)
            session.rollback()
        finally:
            session.close()
            connection.close()

    def first_validator():
        first_locked.set()
        if not release_first.wait(timeout=10):
            raise TimeoutError("test did not release first same-key transaction")
        return snapshot

    with ThreadPoolExecutor(max_workers=2) as pool:
        first_future = pool.submit(writer, "first", first_validator)
        second_future = None
        try:
            assert first_locked.wait(timeout=5), (
                "first worker did not reach fingerprint validation while holding context lock; "
                f"worker_errors={_worker_error_summary(errors)}"
            )
            second_future = pool.submit(writer, "second")
            assert second_connected.wait(timeout=5), "second PostgreSQL connection was not established"
            assert _wait_for_advisory_blocker(mf05_test_engine, pids["second"], pids["first"]), (
                f"second worker did not wait on the first worker's advisory lock "
                f"(waiter_pid={pids['second']}, blocker_pid={pids['first']})"
            )
        finally:
            release_first.set()
        first_future.result(timeout=10)
        assert second_future is not None
        second_future.result(timeout=10)
    assert errors == [], f"worker errors: {_worker_error_summary(errors)}"
    assert len(set(pids.values())) == 2
    assert len(results) == 2
    assert results[0].insight_id == results[1].insight_id
    assert sorted(result.reused for result in results) == [False, True]
    rows = _active_rows(mf05_test_engine, ids["sales_product"])
    assert len(rows) == 1 and rows[0][1] == build_generation_key(snapshot)
    assert rows[0][2:] == (True, False)


def test_two_different_keys_same_context_serialize_and_replace(mf05_test_engine, insight_context):
    ids = insight_context
    repo = SqlAlchemyInsightRepository()
    first_snapshot = _snapshot(ids, growth=12.0)
    second_snapshot = _snapshot(ids, growth=33.0)
    first_locked, release_first = Event(), Event()
    pids, second_connected, results, errors = {}, Event(), [], []

    def first_validator():
        first_locked.set()
        if not release_first.wait(timeout=10):
            raise TimeoutError("test did not release first lifecycle transaction")
        return first_snapshot

    def writer(snapshot, validator=None, *, is_second=False):
        connection = mf05_test_engine.connect()
        session = Session(bind=connection, autoflush=False)
        try:
            pid = session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            pids["second" if is_second else "first"] = pid
            if is_second:
                second_connected.set()
            result = _persist(repo, session, ids, snapshot, validate=validator)
            session.commit()
            results.append(result)
        except Exception as exc:
            errors.append(exc)
            session.rollback()
        finally:
            session.close()
            connection.close()

    def second_validator():
        return second_snapshot

    with ThreadPoolExecutor(max_workers=2) as pool:
        first_future = pool.submit(writer, first_snapshot, first_validator)
        second_future = None
        try:
            assert first_locked.wait(timeout=5), (
                "first worker did not acquire the context lock; "
                f"worker_errors={_worker_error_summary(errors)}"
            )
            second_future = pool.submit(writer, second_snapshot, second_validator, is_second=True)
            assert second_connected.wait(timeout=5), "second PostgreSQL connection was not established"
            assert _wait_for_advisory_blocker(mf05_test_engine, pids["second"], pids["first"]), (
                "different-key worker did not wait on the shared active-context advisory lock "
                f"(waiter_pid={pids['second']}, blocker_pid={pids['first']})"
            )
        finally:
            release_first.set()
        first_future.result(timeout=10)
        assert second_future is not None
        second_future.result(timeout=10)
    assert errors == [], f"worker errors: {_worker_error_summary(errors)}"
    rows = _active_rows(mf05_test_engine, ids["sales_product"])
    active = [row for row in rows if row[2] and not row[3]]
    stale = [row for row in rows if not row[2] and row[3]]
    assert len(active) == 1 and active[0][1] == build_generation_key(second_snapshot)
    assert len(stale) == 1 and stale[0][1] == build_generation_key(first_snapshot)


def test_insert_failure_after_deactivation_rolls_back_old_active_row(mf05_test_engine, insight_context):
    ids = insight_context
    repo = SqlAlchemyInsightRepository()
    first_snapshot = _snapshot(ids, growth=12.0)
    second_snapshot = _snapshot(ids, growth=23.0)
    with mf05_test_engine.connect() as connection:
        session = Session(bind=connection, autoflush=False)
        first = _persist(repo, session, ids, first_snapshot)
        session.commit()
        session.close()
    with mf05_test_engine.connect() as connection:
        session = Session(bind=connection, autoflush=False)
        with pytest.raises(IntegrityError):
            _persist(repo, session, ids, second_snapshot, insight_id=first.insight_id)
        session.rollback()
        session.close()
    rows = _active_rows(mf05_test_engine, ids["sales_product"])
    active = [row for row in rows if row[2] and not row[3]]
    assert len(active) == 1 and active[0][1] == build_generation_key(first_snapshot)


def test_unique_generation_key_conflict_revalidates_and_reuses_winner(mf05_test_engine, insight_context):
    ids = insight_context
    repo = SqlAlchemyInsightRepository()
    snapshot = _snapshot(ids)
    winner = _record(ids, snapshot)
    canonical_connection = mf05_test_engine.connect()
    canonical_session = Session(bind=canonical_connection, autoflush=False)
    raw_connection = mf05_test_engine.connect()
    raw_session = Session(bind=raw_connection, autoflush=False)
    validation_calls = []
    lookup_count = [0]
    original_load_generation_row = repo._load_generation_row

    def validate_fingerprint():
        validation_calls.append(True)
        return snapshot

    def load_with_stale_first_lookup(db, generation_key):
        # Simulate a concurrent winner committed between the canonical lookup
        # and the lifecycle write. The next call must see the committed winner.
        lookup_count[0] += 1
        if lookup_count[0] == 1:
            return None
        return original_load_generation_row(db, generation_key)

    repo._load_generation_row = load_with_stale_first_lookup

    try:
        canonical_pid = canonical_session.execute(text("SELECT pg_backend_pid()")).scalar_one()
        raw_pid = raw_session.execute(text("SELECT pg_backend_pid()")).scalar_one()
        assert canonical_pid != raw_pid, "conflict participants must use independent PostgreSQL sessions"

        raw_session.execute(_DIRECT_INSIGHT_INSERT_SQL, winner)
        raw_session.commit()
        result = _persist(repo, canonical_session, ids, snapshot, validate=validate_fingerprint)
    finally:
        repo._load_generation_row = original_load_generation_row
        if raw_session.in_transaction():
            raw_session.rollback()
        raw_session.close()
        raw_connection.close()
        canonical_session.close()
        canonical_connection.close()

    assert result.reused is True
    assert result.insight_id == winner["id"]
    assert len(validation_calls) == 2, "fingerprint must be revalidated after rollback before winner reuse"
    rows = _active_rows(mf05_test_engine, ids["sales_product"])
    assert len(rows) == 1 and rows[0][0] == winner["id"]
    assert rows[0][1] == build_generation_key(snapshot)
    assert rows[0][2:] == (True, False)


def test_mapping_revoke_wins_before_generation_revalidation(mf05_test_engine, insight_context):
    ids = insight_context
    mapping = _validated_mapping(mf05_test_engine, ids)
    snapshot = _snapshot(ids, mapping=mapping)
    repo = SqlAlchemyInsightRepository()
    release_revoke = Event()
    pids, revoking, errors = {}, Event(), []

    def revoke():
        connection = mf05_test_engine.connect()
        session = Session(bind=connection, autoflush=False)
        try:
            pids["revoker"] = session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            session.execute(text("SELECT set_config('app.user_id', :owner, true)"), {"owner": ids["owner"]})
            session.execute(text("SELECT set_config('app.mapping_reason', 'integration revoke', true)"))
            session.execute(text('''
                UPDATE "ProductMapping" SET status=CAST('REVOKED' AS "ProductMappingStatus")
                WHERE id=:id
            '''), {"id": ids["mapping"]})
            revoking.set()
            if not release_revoke.wait(timeout=10):
                raise TimeoutError("test did not release mapping revoke transaction")
            session.commit()
        except Exception as exc:
            errors.append(exc)
            session.rollback()
        finally:
            session.close()
            connection.close()

    def generate():
        connection = mf05_test_engine.connect()
        session = Session(bind=connection, autoflush=False)
        try:
            pids["generator"] = session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            _persist(repo, session, ids, snapshot)
            errors.append(AssertionError("revoked mapping was accepted"))
        except Exception as exc:
            if getattr(exc, "code", None) != "MAPPING_NOT_VALID":
                errors.append(exc)
            session.rollback()
        finally:
            session.close()
            connection.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        revoke_future = pool.submit(revoke)
        generator_future = None
        try:
            assert revoking.wait(timeout=5), "revoker did not hold the ProductMapping row lock"
            generator_future = pool.submit(generate)
            deadline = monotonic() + 5
            while "generator" not in pids and monotonic() < deadline:
                sleep(0.01)
            assert "generator" in pids, "generator PostgreSQL connection was not established"
            assert _wait_for_blocked_query(
                mf05_test_engine, pids["generator"], pids["revoker"], "mf02_lock_insight_inputs"
            ), (
                "generator was not blocked by the revoking transaction on ProductMapping revalidation "
                f"(waiter_pid={pids['generator']}, blocker_pid={pids['revoker']})"
            )
        finally:
            release_revoke.set()
        revoke_future.result(timeout=10)
        assert generator_future is not None
        generator_future.result(timeout=10)
    assert errors == []
    assert _active_rows(mf05_test_engine, ids["sales_product"]) == []


def test_partial_active_context_index_rejects_direct_duplicate(mf05_test_engine, insight_context):
    ids = insight_context
    repo = SqlAlchemyInsightRepository()
    first_snapshot = _snapshot(ids, growth=11)
    second_snapshot = _snapshot(ids, growth=19)
    with mf05_test_engine.connect() as connection:
        session = Session(bind=connection, autoflush=False)
        _persist(repo, session, ids, first_snapshot)
        session.commit()
        session.close()
    with mf05_test_engine.connect() as connection:
        session = Session(bind=connection, autoflush=False)
        with pytest.raises(IntegrityError):
            session.execute(_DIRECT_INSIGHT_INSERT_SQL, _record(ids, second_snapshot))
            session.commit()
        session.rollback()
        session.close()
    rows = _active_rows(mf05_test_engine, ids["sales_product"])
    assert len(rows) == 1 and rows[0][2:] == (True, False)


def test_mapped_partial_active_context_index_rejects_direct_duplicate(mf05_test_engine, insight_context):
    ids = insight_context
    mapping = _validated_mapping(mf05_test_engine, ids)
    repo = SqlAlchemyInsightRepository()
    first_snapshot = _snapshot(ids, growth=11, mapping=mapping)
    second_snapshot = _snapshot(ids, growth=19, mapping=mapping)
    with mf05_test_engine.connect() as connection:
        session = Session(bind=connection, autoflush=False)
        _persist(repo, session, ids, first_snapshot)
        session.commit()
        session.close()
    with mf05_test_engine.connect() as connection:
        session = Session(bind=connection, autoflush=False)
        with pytest.raises(IntegrityError):
            session.execute(_DIRECT_INSIGHT_INSERT_SQL, _record(ids, second_snapshot))
            session.commit()
        session.rollback()
        session.close()
    rows = _active_rows(mf05_test_engine, ids["sales_product"])
    assert len(rows) == 1 and rows[0][2:] == (True, False)
