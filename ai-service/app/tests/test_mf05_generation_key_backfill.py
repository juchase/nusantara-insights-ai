import sys
import unittest
from copy import deepcopy
from dataclasses import asdict
import json
from pathlib import Path
from unittest.mock import patch

AI_SERVICE_ROOT = Path(__file__).resolve().parents[2]
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

from scripts.mf05_generation_key_backfill import (
    OperatorConfirmationError,
    OperatorConfirmations,
    build_legacy_generation_key,
    _parser,
    run_backfill,
)


class FakeResult:
    def __init__(self, rows):
        self.rows = list(rows)

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return list(self.rows)


class FakeTransaction:
    def __init__(self, connection):
        self.connection = connection

    def __enter__(self):
        self.connection.engine.transaction_count += 1
        self.connection.transaction_id = self.connection.engine.transaction_count
        self.connection.rows_before = deepcopy(self.connection.engine.rows)
        return self.connection

    def __exit__(self, exc_type, exc, traceback):
        if exc_type is None:
            self.connection.engine.committed_transactions += 1
        else:
            self.connection.engine.rolled_back_transactions += 1
            self.connection.engine.rows = self.connection.rows_before
        return False


class FakeConnection:
    def __init__(self, engine):
        self.engine = engine
        self.transaction_id = None
        self.rows_before = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False

    def execute(self, statement, params=None):
        query = " ".join(str(statement).split())
        normalized = query.lower()
        params = params or {}

        if "current_database()" in normalized:
            return FakeResult([(self.engine.target_database, self.engine.target_host, self.engine.target_port)])
        if "information_schema.columns" in normalized:
            return FakeResult([(self.engine.column_type,)] if self.engine.column_type else [])
        if 'group by "generationkey"' in normalized and "duplicate_keys" in normalized:
            return FakeResult([(self.engine.duplicate_groups(),)])
        if "candidate.\"generationkey\" is null" in normalized:
            return FakeResult([(self.engine.collision_count(),)])
        if 'left join "productmapping"' in normalized:
            return FakeResult([(self.engine.invalid_mapped_candidates,)])
        if 'group by scope::text' in normalized:
            counts = {}
            for row in self.engine.rows:
                if row["generationKey"] is None:
                    counts[row["scope"]] = counts.get(row["scope"], 0) + 1
            return FakeResult(sorted(counts.items()))
        if 'count(*)' in normalized and 'where "generationkey" is null' in normalized:
            return FakeResult([(sum(row["generationKey"] is None for row in self.engine.rows),)])
        if normalized.startswith('select "id" from "insight"'):
            assert 'where "generationkey" is null' in normalized
            assert 'for update' in normalized
            assert "skip locked" not in normalized
            limit = params["batch_size"]
            rows = [row for row in sorted(self.engine.rows, key=lambda value: value["id"])
                    if row["generationKey"] is None][:limit]
            if not rows and self.engine.insert_null_on_empty_select:
                self.engine.rows.append(self.engine.new_row("late-null"))
                self.engine.insert_null_on_empty_select = False
            return FakeResult([(row["id"],) for row in rows])
        if normalized.startswith('update "insight"'):
            self.engine.update_queries.append(query)
            self.engine.update_transaction_ids.append(self.transaction_id)
            assert 'set "generationkey" = ' in normalized
            assert 'where "id" in' in normalized
            assert 'and "generationkey" is null' in normalized
            assert "updatedat" not in normalized
            assert "sentiment" not in normalized
            if self.engine.fail_on_update_number == len(self.engine.update_queries):
                raise RuntimeError("synthetic fake batch failure")
            ids = set(params["ids"])
            updated = []
            for row in self.engine.rows:
                if row["id"] in ids and row["generationKey"] is None:
                    row["generationKey"] = build_legacy_generation_key(row["id"])
                    updated.append((row["id"],))
            if self.engine.create_duplicate_after_update and len(self.engine.rows) > 1:
                self.engine.rows[-1]["generationKey"] = self.engine.rows[0]["generationKey"]
                self.engine.create_duplicate_after_update = False
            if self.engine.return_no_updated_ids:
                return FakeResult([])
            return FakeResult(updated)
        raise AssertionError(f"Unexpected SQL in fake connection: {query}")

    def begin(self):
        return FakeTransaction(self)


class FakeEngine:
    def __init__(self, rows=None):
        self.rows = rows or []
        self.column_type = "text"
        self.invalid_mapped_candidates = 0
        self.forced_duplicate_groups = None
        self.forced_collision_count = None
        self.fail_on_update_number = None
        self.insert_null_on_empty_select = False
        self.create_duplicate_after_update = False
        self.return_no_updated_ids = False
        self.transaction_count = 0
        self.committed_transactions = 0
        self.rolled_back_transactions = 0
        self.update_queries = []
        self.update_transaction_ids = []
        self.target_database = "mf05_fake_db"
        self.target_host = "127.0.0.1"
        self.target_port = 55432
        self.connection_url = "postgresql://fake-user:fake-password@127.0.0.1/mf05_fake_db?secret=fake"

    @staticmethod
    def new_row(insight_id, *, generation_key=None, scope="SALES_ONLY"):
        return {
            "id": insight_id,
            "generationKey": generation_key,
            "scope": scope,
            "sentimentAvailable": None,
            "sentimentScore": 0.0,
            "productMappingId": None,
            "mappingVersion": None,
            "mappingValidatedAt": None,
            "mappingReviewProductId": None,
            "mappingSalesProductId": None,
            "isActive": False,
            "isStale": True,
            "updatedAt": "unchanged",
        }

    def connect(self):
        return FakeConnection(self)

    def begin(self):
        return FakeTransaction(FakeConnection(self))

    def duplicate_groups(self):
        if self.forced_duplicate_groups is not None:
            return self.forced_duplicate_groups
        keys = [row["generationKey"] for row in self.rows if row["generationKey"] is not None]
        return sum(1 for count in __import__("collections").Counter(keys).values() if count > 1)

    def collision_count(self):
        if self.forced_collision_count is not None:
            return self.forced_collision_count
        keys = {row["generationKey"] for row in self.rows if row["generationKey"] is not None}
        return sum(
            1 for row in self.rows if row["generationKey"] is None
            and build_legacy_generation_key(row["id"]) in keys
        )


class BackfillTests(unittest.TestCase):
    def setUp(self):
        self.confirmations = OperatorConfirmations(
            writers_drained=True,
            mapping_revokes_paused=True,
            single_worker=True,
            target_database="mf05_fake_db",
            target_host="127.0.0.1",
            target_port="55432",
        )

    def test_legacy_key_uses_exact_prefix_and_id(self):
        self.assertEqual(build_legacy_generation_key("legacy-42"), "mf05-legacy-v1:legacy-42")

    def test_only_null_rows_are_candidates_and_existing_key_is_preserved(self):
        engine = FakeEngine([
            FakeEngine.new_row("old-1"),
            FakeEngine.new_row("already-keyed", generation_key="custom-existing-key"),
        ])
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "completed")
        self.assertEqual(report.processed, 1)
        self.assertEqual(engine.rows[0]["generationKey"], "mf05-legacy-v1:old-1")
        self.assertEqual(engine.rows[1]["generationKey"], "custom-existing-key")

    def test_dry_run_does_not_update(self):
        engine = FakeEngine([FakeEngine.new_row("old-1")])
        report = run_backfill(engine, dry_run=True)
        self.assertEqual(report.status, "dry_run")
        self.assertEqual(report.total_candidates_initial, 1)
        self.assertEqual(engine.update_queries, [])

    def test_write_requires_all_operator_confirmations_before_connecting(self):
        engine = FakeEngine([FakeEngine.new_row("old-1")])
        with self.assertRaises(OperatorConfirmationError):
            run_backfill(engine)
        self.assertEqual(engine.transaction_count, 0)
        self.assertEqual(engine.update_queries, [])

    def test_each_batch_uses_its_own_transaction(self):
        engine = FakeEngine([FakeEngine.new_row(f"id-{i}") for i in range(5)])
        report = run_backfill(engine, batch_size=2, confirmations=self.confirmations)
        self.assertEqual(report.batches_succeeded, 3)
        self.assertEqual(len(engine.update_queries), 3)
        self.assertEqual(len(set(engine.update_transaction_ids)), 3)

    def test_failed_batch_rolls_back_and_stops(self):
        engine = FakeEngine([FakeEngine.new_row("a"), FakeEngine.new_row("b")])
        engine.fail_on_update_number = 1
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "failed")
        self.assertEqual(report.failures, 1)
        self.assertEqual(report.batches_succeeded, 0)
        self.assertEqual(engine.rolled_back_transactions, 1)
        self.assertTrue(all(row["generationKey"] is None for row in engine.rows))

    def test_batch_mismatch_rolls_back_partial_key_updates(self):
        engine = FakeEngine([FakeEngine.new_row("a"), FakeEngine.new_row("b")])
        engine.return_no_updated_ids = True
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "failed")
        self.assertEqual(engine.rolled_back_transactions, 1)
        self.assertTrue(all(row["generationKey"] is None for row in engine.rows))

    def test_interruption_can_resume_using_only_remaining_null_rows(self):
        engine = FakeEngine([FakeEngine.new_row(f"id-{i}") for i in range(4)])
        engine.fail_on_update_number = 2
        interrupted = run_backfill(engine, batch_size=2, confirmations=self.confirmations)
        self.assertEqual(interrupted.status, "failed")
        self.assertEqual(interrupted.processed, 2)
        engine.fail_on_update_number = None
        resumed = run_backfill(engine, batch_size=2, confirmations=self.confirmations)
        self.assertEqual(resumed.total_candidates_initial, 2)
        self.assertEqual(resumed.processed, 2)
        self.assertTrue(all(row["generationKey"] == build_legacy_generation_key(row["id"]) for row in engine.rows))

    def test_duplicate_preflight_blocks_all_updates(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        engine.forced_duplicate_groups = 1
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "blocked")
        self.assertEqual(report.failure_category, "preflight_unsafe")
        self.assertEqual(engine.update_queries, [])

    def test_legacy_key_collision_preflight_blocks_all_updates(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        engine.forced_collision_count = 1
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "blocked")
        self.assertEqual(report.legacy_key_collisions, 1)
        self.assertEqual(engine.update_queries, [])

    def test_final_verification_detects_new_null_after_empty_batch(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        engine.insert_null_on_empty_select = True
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "failed")
        self.assertEqual(report.null_remaining, 1)
        self.assertEqual(report.failure_category, "final_verification_failed")

    def test_final_verification_detects_duplicate_key(self):
        engine = FakeEngine([FakeEngine.new_row("a"), FakeEngine.new_row("b")])
        engine.create_duplicate_after_update = True
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "failed")
        self.assertGreater(report.duplicate_groups, 0)

    def test_final_inspection_exception_is_reported_without_unbound_local(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        successful_inspection = __import__(
            "scripts.mf05_generation_key_backfill", fromlist=["inspect_database"]
        ).inspect_database
        with patch(
            "scripts.mf05_generation_key_backfill.inspect_database",
            side_effect=[successful_inspection(engine), RuntimeError("synthetic final inspection failure")],
        ):
            report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "failed")
        self.assertTrue(report.failure_category.startswith("final_verification:"))
        self.assertIsNone(report.null_remaining)
        self.assertEqual(report.failures, 1)

    def test_preflight_inspection_exception_is_not_final_verification_failure(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        with patch(
            "scripts.mf05_generation_key_backfill.inspect_database",
            side_effect=RuntimeError("synthetic preflight inspection failure"),
        ):
            with self.assertRaisesRegex(RuntimeError, "preflight"):
                run_backfill(engine, confirmations=self.confirmations)

    def test_writer_drain_confirmation_names_every_writer_class(self):
        help_text = " ".join(_parser().format_help().lower().split())
        for expected in (
            "fastapi insight generation", "canonical lifecycle writer", "rebuild scripts",
            "cli/manual jobs", "workers", "lifecycle",
        ):
            self.assertIn(expected, help_text)

    def test_mapping_pause_help_covers_all_mapping_status_mutations(self):
        help_text = " ".join(_parser().format_help().lower().split())
        self.assertIn("--confirm-mapping-revokes-paused", help_text)
        for expected in ("all productmapping status mutations", "revoke", "invalidation",
                         "validation/status changes", "status or validity"):
            self.assertIn(expected, help_text)

    def test_report_contains_only_non_secret_target_identity(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        report_json = json.dumps(asdict(run_backfill(engine, dry_run=True)))
        self.assertIn('"target_database": "mf05_fake_db"', report_json)
        self.assertIn('"target_host": "127.0.0.1"', report_json)
        self.assertIn('"target_port": 55432', report_json)
        self.assertNotIn("fake-user", report_json)
        self.assertNotIn("fake-password", report_json)
        self.assertNotIn("secret=fake", report_json)

    def test_write_requires_target_identity_confirmation(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        confirmations = OperatorConfirmations(True, True, True)
        with self.assertRaises(OperatorConfirmationError):
            run_backfill(engine, confirmations=confirmations)
        self.assertEqual(engine.transaction_count, 0)
        self.assertEqual(engine.update_queries, [])

    def test_write_requires_mapping_mutation_pause_confirmation(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        confirmations = OperatorConfirmations(
            writers_drained=True,
            mapping_revokes_paused=False,
            single_worker=True,
            target_database="mf05_fake_db",
            target_host="127.0.0.1",
            target_port="55432",
        )
        with self.assertRaises(OperatorConfirmationError):
            run_backfill(engine, confirmations=confirmations)
        self.assertEqual(engine.transaction_count, 0)
        self.assertEqual(engine.update_queries, [])

    def test_mismatched_target_identity_blocks_before_updates(self):
        engine = FakeEngine([FakeEngine.new_row("a")])
        confirmations = OperatorConfirmations(
            True, True, True, "other_database", "127.0.0.1", "55432"
        )
        report = run_backfill(engine, confirmations=confirmations)
        self.assertEqual(report.status, "blocked")
        self.assertEqual(report.failure_category, "target_identity_mismatch")
        self.assertEqual(engine.update_queries, [])

    def test_update_changes_only_generation_key(self):
        row = FakeEngine.new_row("mapped-old", scope="LEGACY_UNVERIFIED")
        before = dict(row)
        engine = FakeEngine([row])
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "completed")
        after = dict(engine.rows[0])
        after.pop("generationKey")
        before.pop("generationKey")
        self.assertEqual(after, before)
        self.assertEqual(len(engine.update_queries), 1)
        self.assertIn('SET "generationKey" =', engine.update_queries[0])

    def test_invalid_mapping_candidate_blocks_before_update(self):
        engine = FakeEngine([FakeEngine.new_row("mapped", scope="MAPPED_COMBINED")])
        engine.invalid_mapped_candidates = 1
        report = run_backfill(engine, confirmations=self.confirmations)
        self.assertEqual(report.status, "blocked")
        self.assertEqual(report.invalid_mapping_candidates, 1)
        self.assertEqual(engine.update_queries, [])


if __name__ == "__main__":
    unittest.main()
