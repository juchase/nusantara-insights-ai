import json
import importlib.util
import sys
import types
import unittest
import copy
import threading
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch
from sqlalchemy.exc import IntegrityError

# Prevent importing the production engine/session factory in this non-DB test.

utils_db = types.ModuleType("app.utils.db")
utils_db.SessionLocal = Mock(name="SessionLocal")
utils_db.get_db = lambda: None
sys.modules.setdefault("app.utils.db", utils_db)

database_module = types.ModuleType("database")
database_module.get_db = lambda: None
sys.modules.setdefault("database", database_module)

from app.routes import insight as insight_route
from app.services import canonical_insight_generator as canonical
from app.services.product_mapping_service import ProductMappingResolution
import rebuild_product
import rebuild_user
import script as legacy_script

keyword_service_stub = types.ModuleType("app.services.keyword_service")
keyword_service_stub.update_keyword_summary = Mock(name="update_keyword_summary")
saved_forecast_stub = types.ModuleType("app.services.forecasting_v2.saved_forecast_context")
saved_forecast_stub.load_saved_forecast_context = Mock(name="load_saved_forecast_context")
with patch.dict(sys.modules, {
    "app.services.keyword_service": keyword_service_stub,
    "app.services.forecasting_v2.saved_forecast_context": saved_forecast_stub,
}):
    low_confidence_path = Path(__file__).resolve().parents[2] / "test_low_confidence.py"
    low_confidence_spec = importlib.util.spec_from_file_location(
        "low_confidence_adapter_under_test", low_confidence_path,
    )
    low_confidence_adapter = importlib.util.module_from_spec(low_confidence_spec)
    low_confidence_spec.loader.exec_module(low_confidence_adapter)


class FakeRepository:
    def __init__(self, product=None):
        self.product = product or FakeProductRow(
            "sales-1", "Produk", "owner-1", "SALES", "sales-dataset-1", "sales-dataset-1", "owner-1",
            "PROCESSED",
        )
        self.persisted = []
        self.commits = 0
        self.rollbacks = 0
        self.llm_eligible = False
        self.mapping_valid = True
        self.mapping_version = 4
        self.insert_failure = False
        self.lifecycle_transitions = []
        self._context_locks = {}
        self._context_locks_guard = threading.Lock()
        self.before_validation = None

    def get_sales_product(self, db, product_id, owner_user_id):
        return self.product

    def selected_mapping_exists(self, db, product_id, owner_user_id, mapping_id):
        return False

    def should_call_llm(self, db, review_product_id):
        return self.llm_eligible

    def persist_lifecycle(self, db, record, *, active_context, generation_snapshot, validate_fingerprint):
        key = canonical.canonical_serialize(active_context)
        with self._context_locks_guard:
            lock = self._context_locks.setdefault(key, threading.RLock())
        with lock:
            before = copy.deepcopy(self.persisted)
            transitions_before = list(self.lifecycle_transitions)
            try:
                if self.before_validation:
                    self.before_validation(record)
                current_snapshot = validate_fingerprint()
                if canonical.build_generation_key(current_snapshot) != record["generation_key"]:
                    raise canonical.CanonicalInsightError("GENERATION_INPUT_CHANGED", "fingerprint changed", 409)
                if generation_snapshot.mapping is not None and (
                    not self.mapping_valid or generation_snapshot.mapping.version != self.mapping_version
                ):
                    raise canonical.CanonicalInsightError("MAPPING_NOT_VALID", "mapping changed", 409)
                existing = next((item for item in self.persisted if item["generation_key"] == record["generation_key"]), None)
                if existing:
                    if existing["is_stale"]:
                        raise canonical.CanonicalInsightError("GENERATION_STALE", "stale", 409)
                    if not existing["is_active"]:
                        for item in self.persisted:
                            if item["is_active"] and item["active_context"] == key:
                                item["is_active"] = False
                                item["is_stale"] = True
                        existing["is_active"] = True
                        self.lifecycle_transitions.append(("reactivate", existing["id"]))
                    self.commits += 1
                    view = canonical.SqlAlchemyInsightRepository()._persisted_record(existing)
                    return canonical.InsightPersistenceResult(existing["id"], True, view)

                if self.insert_failure:
                    raise RuntimeError("injected insert failure")
                for item in self.persisted:
                    if item["is_active"] and item["active_context"] == key:
                        item["is_active"] = False
                        item["is_stale"] = True
                        self.lifecycle_transitions.append(("stale", item["id"]))
                persisted = {
                    **record, "active_context": key, "is_active": True, "is_stale": False,
                    "generation_snapshot": generation_snapshot,
                }
                self.persisted.append(persisted)
                self.lifecycle_transitions.append(("insert-active", record["id"]))
                self.commits += 1
                view = canonical.SqlAlchemyInsightRepository()._persisted_record(persisted)
                return canonical.InsightPersistenceResult(record["id"], False, view)
            except Exception:
                self.persisted = before
                self.lifecycle_transitions = transitions_before
                self.rollbacks += 1
                raise


class FakeDB:
    def __init__(self, row=None):
        self.row = row
        self.rollbacks = 0
        self.commits = 0
        self.statements = []

    def execute(self, statement, params=None):
        self.statements.append(str(statement))
        return types.SimpleNamespace(fetchone=lambda: self.row, scalar_one=lambda: "OK")

    def rollback(self):
        self.rollbacks += 1

    def commit(self):
        self.commits += 1


class FakeProductRow(tuple):
    _fields = (
        "id", "name", "userId", "type", "datasetId", "joinedDatasetId",
        "datasetOwnerUserId", "datasetStatus", "datasetRowsAccepted",
    )

    def __new__(cls, *values):
        if len(values) == 7:
            values = (*values, "PROCESSED", 0)
        elif len(values) == 8:
            values = (*values, 0)
        return super().__new__(cls, values)

    @property
    def _mapping(self):
        return dict(zip(self._fields, self))


def make_mapping(mapping_id="mapping-1", sales_product_id="sales-1", owner_user_id="owner-1", version=4):
    return types.SimpleNamespace(
        mapping_id=mapping_id,
        owner_user_id=owner_user_id,
        sales_product_id=sales_product_id,
        sales_dataset_id="sales-dataset-1",
        review_product_id="review-1",
        review_dataset_id="review-dataset-1",
        version=version,
        validated_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
    )


def dependencies(*, frequency="D", mapping=None, scope="MAPPED_COMBINED", forecast_error=None):
    repository = FakeRepository()
    calls = {"resolve": [], "forecast": [], "aggregate": [], "rules": [], "executive": [], "prompt": [], "sentiment_trend": []}

    def load_forecast(db, product_id, requested_frequency):
        calls["forecast"].append((product_id, requested_frequency))
        if forecast_error:
            raise forecast_error
        return {
            "status": "success",
            "product_id": product_id,
            "freq": requested_frequency,
            "model_used": f"model-{requested_frequency}",
            "growth": 12.5,
            "growth_display": "meningkat",
            "confidence": {"score": 80, "status": "available", "label": "tinggi", "message": "ok", "color": "green"},
            "validation": {"mae": 1, "rmse": 2, "wape": 0.1, "n_predictions": 4},
            "strategy": "adaptive_selection",
            "model_selected": f"selected-{requested_frequency}",
            "evaluation_status": "success",
            "evaluation_version": "evaluation-v1",
            "forecast": [
                {"date": "2026-12-01", "predicted_sales": 10, "model_version": f"forecasting_v2:{requested_frequency}:model-{requested_frequency}"},
                {"date": "2026-12-02", "predicted_sales": 12, "model_version": f"forecasting_v2:{requested_frequency}:model-{requested_frequency}"},
            ],
            "forecast_summary": {"avg": 11, "min": 10, "max": 12},
        }

    def resolve(db, product_id, owner_user_id, *, product_mapping_id=None):
        calls["resolve"].append((product_id, owner_user_id, product_mapping_id))
        if mapping is None:
            return ProductMappingResolution(status="NOT_FOUND")
        return ProductMappingResolution(status="RESOLVED", mapping=mapping)

    def aggregate(**kwargs):
        calls["aggregate"].append(kwargs)
        mapped = kwargs["scope"] == "MAPPED_COMBINED"
        return {
            "scope": kwargs["scope"],
            "sentiment_available": mapped,
            "positive_percentage": 70 if mapped else None,
            "negative_percentage": 20 if mapped else None,
            "neutral_percentage": 10 if mapped else None,
            "total_reviews": 10 if mapped else None,
            "growth_percentage": 12.5,
            "forecast_trend": "up",
            "top_keyword": "mutu",
            "top_category": "kualitas",
        }

    def structured(**kwargs):
        calls["rules"].append(kwargs)
        return ([{"title": "Temuan", "description": "Bukti terukur."}], ["Periksa kualitas"], ["Rule summary with evidence."])

    def sentiment_trend(*args):
        value = {"status": "available", "trend": "stable"}
        calls["sentiment_trend"].append(value)
        return value

    def executive(**kwargs):
        calls["executive"].append(kwargs)
        return "Executive summary"

    def prompt(**kwargs):
        calls["prompt"].append(kwargs)
        return "prompt"

    deps = canonical.InsightGeneratorDependencies(
        load_forecast_context=load_forecast,
        resolve_mapping=resolve,
        aggregate=aggregate,
        sentiment_trend=sentiment_trend,
        calculate_health=lambda positive, negative, growth: 60,
        health_label=lambda score: "Baik",
        structured_insights=structured,
        executive_summary=executive,
        build_prompt=prompt,
        safe_generate=lambda **kwargs: kwargs["fallback_text"],
        repository=repository,
    )
    return deps, repository, calls


class CanonicalGeneratorTests(unittest.TestCase):
    def test_sales_only_does_not_resolve_mapping_or_read_review_metrics(self):
        deps, repository, calls = dependencies(scope="SALES_ONLY")
        deps.resolve_mapping = Mock(side_effect=AssertionError("SALES_ONLY must not resolve mapping"))
        deps.aggregate = lambda **kwargs: {
            "scope": "SALES_ONLY", "sentiment_available": False,
            "positive_percentage": None, "negative_percentage": None, "neutral_percentage": None,
            "growth_percentage": 12.5, "forecast_trend": "up", "top_keyword": None, "top_category": None,
        }
        result = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"), dependencies=deps,
        )
        self.assertFalse(result.response["sentiment_available"])
        self.assertEqual(result.response["id"], result.insight_id)
        self.assertEqual(result.response["freq"], "D")
        self.assertIsNone(result.response["productMappingId"])
        self.assertEqual(repository.persisted[0]["scope"], "SALES_ONLY")
        self.assertIs(repository.persisted[0]["sentiment_available"], False)
        self.assertEqual(repository.persisted[0]["sentiment"], 0)
        self.assertEqual(calls["forecast"], [("sales-1", "D"), ("sales-1", "D")])
        self.assertRegex(result.generation_key, r"^mf05-insight-v1:[0-9a-f]{64}$")
        self.assertIsNone(result.generation_metadata["llm_configuration"])

    def test_mapped_combined_persists_validated_mapping_provenance(self):
        mapping = make_mapping()
        deps, repository, calls = dependencies(mapping=mapping)
        result = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"), dependencies=deps,
        )
        record = repository.persisted[0]
        self.assertEqual(calls["resolve"], [
            ("sales-1", "owner-1", "mapping-1"),
            ("sales-1", "owner-1", "mapping-1"),
        ])
        self.assertEqual(calls["aggregate"][0]["review_product_id"], "review-1")
        self.assertEqual(record["product_mapping_id"], "mapping-1")
        self.assertEqual(record["mapping_version"], 4)
        self.assertEqual(result.response["scope"], "MAPPED_COMBINED")
        self.assertEqual(result.response["id"], result.insight_id)
        self.assertEqual(result.response["freq"], "D")
        self.assertEqual(result.response["productMappingId"], "mapping-1")
        self.assertRegex(result.generation_key, r"^mf05-insight-v1:[0-9a-f]{64}$")
        self.assertEqual(result.response["generation_key"], result.generation_key)
        self.assertEqual(result.active_context["product_mapping_id"], "mapping-1")

    def test_sentiment_availability_persists_valid_zero_score(self):
        deps, repository, _ = dependencies(mapping=make_mapping())
        deps.aggregate = lambda **kwargs: {
            "scope": "MAPPED_COMBINED", "sentiment_available": True,
            "positive_percentage": 0, "negative_percentage": 70, "neutral_percentage": 30,
            "total_reviews": 10, "growth_percentage": 12.5, "forecast_trend": "up",
            "top_keyword": "mutu", "top_category": "kualitas",
        }
        result = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"),
            dependencies=deps,
        )
        row = repository.persisted[0]
        self.assertEqual(row["sentiment"], 0.0)
        self.assertIs(row["sentiment_available"], True)
        self.assertIs(result.response["sentiment_available"], True)

    def test_sentiment_availability_persists_nonzero_available_score(self):
        deps, repository, _ = dependencies(mapping=make_mapping())
        result = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"),
            dependencies=deps,
        )
        self.assertEqual(repository.persisted[0]["sentiment"], 70.0)
        self.assertIs(repository.persisted[0]["sentiment_available"], True)
        self.assertIs(result.response["sentiment_available"], True)

    def test_unavailable_sentiment_persists_false_with_zero_score(self):
        deps, repository, _ = dependencies(mapping=make_mapping())
        deps.aggregate = lambda **kwargs: {
            "scope": "MAPPED_COMBINED", "sentiment_available": False,
            "positive_percentage": None, "negative_percentage": None, "neutral_percentage": None,
            "growth_percentage": 12.5, "forecast_trend": "up", "top_keyword": None, "top_category": None,
        }
        result = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"),
            dependencies=deps,
        )
        row = repository.persisted[0]
        self.assertEqual(row["scope"], "MAPPED_COMBINED")
        self.assertEqual(row["product_mapping_id"], "mapping-1")
        self.assertEqual(row["sentiment"], 0)
        self.assertIs(row["sentiment_available"], False)
        self.assertIs(result.response["sentiment_available"], False)

    def test_reused_legacy_generation_keeps_availability_unknown(self):
        deps, repository, _ = dependencies(scope="SALES_ONLY")
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)
        repository.persisted[0]["sentiment_available"] = None

        reused = canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)

        self.assertEqual(reused.insight_id, first.insight_id)
        self.assertIsNone(repository.persisted[0]["sentiment_available"])
        self.assertIsNone(reused.response["sentiment_available"])

    def test_repository_routes_insight_persistence_through_security_definer_helper(self):
        repository = canonical.SqlAlchemyInsightRepository()
        self.assertFalse(hasattr(repository, "insert_sql"))
        self.assertFalse(hasattr(repository, "generation_row_sql"))
        candidate = {"sentiment": 0, "sentiment_available": True}
        encoded = repository._candidate_json(candidate)
        self.assertIn('"sentiment_available":true', encoded)
        persisted = repository._persisted_record(candidate)
        self.assertEqual(persisted["sentiment"], 0)
        self.assertIs(persisted["sentiment_available"], True)

    def test_sql_repository_rolls_back_when_atomic_insert_fails(self):
        deps, _, _ = dependencies(mapping=make_mapping())
        canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"),
            dependencies=deps,
        )
        record = dict(deps.repository.persisted[0])
        snapshot = record["generation_snapshot"]
        context = {
            "product_id": "sales-1", "frequency": "D", "scope": "MAPPED_COMBINED",
            "product_mapping_id": "mapping-1",
        }

        class InsertFailingDB(FakeDB):
            def __init__(self):
                super().__init__()
                self.insert_params = None

            def execute(self, statement, params=None):
                rendered = str(statement)
                self.statements.append(rendered)
                if "mf02_apply_insight_lifecycle" in rendered:
                    self.insert_params = params
                    raise RuntimeError("injected atomic insert failure")
                return types.SimpleNamespace(fetchone=lambda: None, fetchall=lambda: [])

        repository = canonical.SqlAlchemyInsightRepository()
        repository._lock_and_validate_inputs = Mock()
        repository._load_generation_row = Mock(return_value=None)
        db = InsertFailingDB()
        with self.assertRaisesRegex(RuntimeError, "injected atomic insert failure"):
            repository.persist_lifecycle(
                db, record, active_context=context, generation_snapshot=snapshot,
                validate_fingerprint=lambda: snapshot,
            )
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)
        candidate = json.loads(db.insert_params["candidate"])
        self.assertIs(candidate["sentiment_available"], True)
        self.assertEqual(db.insert_params["action"], "INSERT")

    def test_missing_mapping_id_is_rejected_before_forecast_or_persistence(self):
        deps, repository, calls = dependencies()
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1"), dependencies=deps,
            )
        self.assertEqual(raised.exception.code, "MAPPING_CONTEXT_REQUIRED")
        self.assertEqual(calls["forecast"], [])
        self.assertEqual(repository.persisted, [])

    def test_owner_mismatch_is_rejected(self):
        deps, repository, _ = dependencies()
        deps.repository.product = ("sales-1", "Produk", "other-owner", "SALES")
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"), dependencies=deps,
            )
        self.assertEqual(raised.exception.code, "PRODUCT_OWNERSHIP_MISMATCH")
        self.assertEqual(repository.persisted, [])

    def test_authoritative_product_row_must_match_requested_product(self):
        deps, repository, calls = dependencies(scope="SALES_ONLY")
        deps.repository.product = FakeProductRow(
            "different-product", "Produk", "owner-1", "SALES", "sales-dataset-1", "sales-dataset-1", "owner-1",
        )
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"),
                dependencies=deps,
            )
        self.assertEqual(raised.exception.code, "PRODUCT_CONTEXT_MISMATCH")
        self.assertEqual(calls["aggregate"], [])
        self.assertEqual(repository.persisted, [])

    def test_sales_dataset_must_be_processed_before_generation(self):
        deps, repository, calls = dependencies(scope="SALES_ONLY")
        repository.product = FakeProductRow(
            "sales-1", "Produk", "owner-1", "SALES", "sales-dataset-1",
            "sales-dataset-1", "owner-1", "PROCESSING",
        )

        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"),
                dependencies=deps,
            )

        self.assertEqual(raised.exception.code, "SALES_DATASET_NOT_READY")
        self.assertEqual(calls["forecast"], [])
        self.assertEqual(repository.persisted, [])

    def test_sales_dataset_status_change_before_persistence_aborts_and_rolls_back(self):
        deps, repository, _ = dependencies(scope="SALES_ONLY")

        def change_dataset_status(_record):
            product = repository.product
            repository.product = FakeProductRow(*product[:7], "FAILED")

        repository.before_validation = change_dataset_status
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"),
                dependencies=deps,
            )

        self.assertEqual(raised.exception.code, "GENERATION_INPUT_CHANGED")
        self.assertEqual(repository.persisted, [])
        self.assertEqual(repository.rollbacks, 1)

    def test_transactional_source_lock_uses_reviewed_function_and_returns_safe_status(self):
        deps, repository, _ = dependencies(scope="SALES_ONLY")
        canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"),
            dependencies=deps,
        )
        snapshot = repository.persisted[0]["generation_snapshot"]
        class StatusDB(FakeDB):
            def execute(self, statement, params=None):
                self.statements.append(str(statement))
                return types.SimpleNamespace(scalar_one=lambda: "GENERATION_INPUT_CHANGED")

        db = StatusDB()
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.SqlAlchemyInsightRepository()._lock_and_validate_inputs(db, snapshot)
        self.assertEqual(raised.exception.code, "GENERATION_INPUT_CHANGED")
        self.assertEqual(db.statements, ["SELECT public.mf02_lock_insight_inputs(CAST(:snapshot AS jsonb))"])

    def test_mapping_lock_function_status_preserves_mapping_conflict_contract(self):
        deps, repository, _ = dependencies(mapping=make_mapping())
        canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"),
            dependencies=deps,
        )
        snapshot = repository.persisted[0]["generation_snapshot"]
        class StatusDB(FakeDB):
            def execute(self, statement, params=None):
                self.statements.append(str(statement))
                self.params = params
                return types.SimpleNamespace(scalar_one=lambda: "MAPPING_NOT_VALID")

        db = StatusDB()
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.SqlAlchemyInsightRepository()._lock_and_validate_inputs(db, snapshot)
        self.assertEqual((raised.exception.code, raised.exception.status_code), ("MAPPING_NOT_VALID", 409))
        import json
        payload = json.loads(db.params["snapshot"])
        self.assertEqual(payload["scope"], "MAPPED_COMBINED")
        self.assertEqual(payload["mapping"]["id"], "mapping-1")
        self.assertEqual(payload["product"]["id"], "sales-1")

    def test_ambiguous_mapping_never_falls_back_to_sales_only(self):
        deps, repository, _ = dependencies()
        deps.resolve_mapping = Mock(return_value=ProductMappingResolution(status="AMBIGUOUS"))
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"), dependencies=deps,
            )
        self.assertEqual(raised.exception.code, "AMBIGUOUS_MAPPING")
        self.assertEqual(repository.persisted, [])

    def test_mapping_id_for_wrong_product_or_owner_is_hidden_as_not_found(self):
        deps, repository, calls = dependencies()
        deps.resolve_mapping = Mock(return_value=ProductMappingResolution(status="NOT_FOUND"))
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "foreign-map"), dependencies=deps,
            )
        self.assertEqual(raised.exception.code, "MAPPING_NOT_FOUND")
        self.assertEqual(raised.exception.status_code, 404)
        self.assertEqual(deps.resolve_mapping.call_args.args[1:3], ("sales-1", "owner-1"))
        self.assertEqual(deps.resolve_mapping.call_args.kwargs["product_mapping_id"], "foreign-map")
        self.assertEqual(repository.persisted, [])

    def test_selected_mapping_that_is_no_longer_valid_is_conflict(self):
        deps, repository, _ = dependencies()
        deps.resolve_mapping = Mock(return_value=ProductMappingResolution(status="NOT_FOUND"))
        repository.selected_mapping_exists = lambda *args: True
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"), dependencies=deps,
            )
        self.assertEqual((raised.exception.code, raised.exception.status_code), ("MAPPING_NOT_VALID", 409))

    def test_implicit_cli_context_refuses_ambiguous_mapping(self):
        db = FakeDB()
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.resolve_adapter_mapping_context(
                db, "sales-1", "owner-1", None, None,
                resolver=lambda *args: ProductMappingResolution(status="AMBIGUOUS"),
            )
        self.assertEqual(raised.exception.code, "AMBIGUOUS_MAPPING")
        self.assertEqual(db.rollbacks, 1)

    def test_frequency_is_bound_to_the_requested_saved_forecast_and_all_outputs(self):
        deps, repository, calls = dependencies(frequency="W")
        result = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "W", "SALES_ONLY", "owner-1"), dependencies=deps,
        )
        self.assertEqual(calls["forecast"], [("sales-1", "W"), ("sales-1", "W")])
        self.assertEqual(repository.persisted[0]["freq"], "W")
        self.assertEqual(repository.persisted[0]["model_version"], "model-W")
        self.assertEqual(result.response["forecast_frequency"], "W")
        self.assertEqual(calls["rules"][0]["growth"], repository.persisted[0]["growth"])
        self.assertEqual(calls["rules"][0]["trend"], repository.persisted[0]["trend"])

    def test_missing_saved_forecast_fails_without_implicit_forecast_generation(self):
        deps, repository, calls = dependencies(forecast_error=LookupError("saved forecast unavailable"))
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"), dependencies=deps,
            )
        self.assertEqual(raised.exception.code, "FORECAST_UNAVAILABLE")
        self.assertEqual(calls["forecast"], [("sales-1", "D")])
        self.assertEqual(repository.persisted, [])

    def test_llm_failure_fallback_is_the_same_rule_summary_persisted_and_returned(self):
        deps, repository, calls = dependencies(mapping=make_mapping())
        repository.llm_eligible = True
        deps.safe_generate = canonical.safe_generate
        with patch("app.services.llm_service.generate_natural_insight", side_effect=RuntimeError("stubbed LLM failure")):
            result = canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"), dependencies=deps,
            )
        self.assertEqual(result.response["summary"], "Rule summary with evidence.")
        self.assertEqual(repository.persisted[0]["summary"], result.response["summary"])
        self.assertTrue(calls["prompt"])

    def test_generation_key_is_deterministic_for_identical_sales_only_context(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=dependencies(scope="SALES_ONLY")[0])
        second = canonical.generate_canonical_insight(FakeDB(), request, dependencies=dependencies(scope="SALES_ONLY")[0])
        self.assertEqual(first.generation_key, second.generation_key)
        self.assertEqual(first.active_context, second.active_context)

    def test_generation_key_is_deterministic_for_identical_mapped_context(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=dependencies(mapping=make_mapping())[0])
        second = canonical.generate_canonical_insight(FakeDB(), request, dependencies=dependencies(mapping=make_mapping())[0])
        self.assertEqual(first.generation_key, second.generation_key)

    def test_sales_forecast_review_and_mapping_material_inputs_change_key(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1")
        base = canonical.generate_canonical_insight(FakeDB(), request, dependencies=dependencies(mapping=make_mapping())[0])

        changed_forecast_deps, _, _ = dependencies(mapping=make_mapping())
        original_loader = changed_forecast_deps.load_forecast_context
        changed_forecast_deps.load_forecast_context = lambda db, pid, freq: {
            **original_loader(db, pid, freq), "growth": 99.0,
        }
        changed_forecast = canonical.generate_canonical_insight(FakeDB(), request, dependencies=changed_forecast_deps)
        self.assertNotEqual(base.generation_key, changed_forecast.generation_key)

        changed_sales_deps, _, _ = dependencies(mapping=make_mapping())
        original_sales_aggregate = changed_sales_deps.aggregate
        changed_sales_deps.aggregate = lambda **kwargs: {
            **original_sales_aggregate(**kwargs), "growth_percentage": 28.0, "forecast_trend": "up",
        }
        changed_sales = canonical.generate_canonical_insight(
            FakeDB(), request, dependencies=changed_sales_deps,
        )
        self.assertNotEqual(base.generation_key, changed_sales.generation_key)

        changed_review_deps, _, _ = dependencies(mapping=make_mapping())
        original_aggregate = changed_review_deps.aggregate
        changed_review_deps.aggregate = lambda **kwargs: {
            **original_aggregate(**kwargs), "negative_percentage": 30,
        }
        changed_review = canonical.generate_canonical_insight(FakeDB(), request, dependencies=changed_review_deps)
        self.assertNotEqual(base.generation_key, changed_review.generation_key)

        changed_eligibility_deps, _, _ = dependencies(mapping=make_mapping())
        changed_eligibility_deps.repository.llm_eligible = True
        changed_eligibility = canonical.generate_canonical_insight(
            FakeDB(), request, dependencies=changed_eligibility_deps,
        )
        self.assertNotEqual(base.generation_key, changed_eligibility.generation_key)

        changed_mapping = make_mapping()
        changed_mapping.version = 5
        changed_mapping_deps = dependencies(mapping=changed_mapping)[0]
        changed_mapping_deps.repository.mapping_version = 5
        changed_mapping_result = canonical.generate_canonical_insight(
            FakeDB(), request, dependencies=changed_mapping_deps,
        )
        self.assertNotEqual(base.generation_key, changed_mapping_result.generation_key)

    def test_sales_only_ignores_mapping_and_review_dependent_inputs(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first_deps = dependencies(scope="SALES_ONLY")[0]
        second_deps = dependencies(scope="SALES_ONLY")[0]
        second_deps.repository.llm_eligible = True
        second_deps.repository.should_call_llm = Mock(side_effect=AssertionError("SALES_ONLY must not read LLM eligibility"))
        second_deps.resolve_mapping = Mock(side_effect=AssertionError("must not resolve mapping"))
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=first_deps)
        second = canonical.generate_canonical_insight(FakeDB(), request, dependencies=second_deps)
        self.assertEqual(first.generation_key, second.generation_key)
        self.assertIsNone(second.active_context["product_mapping_id"])

    def test_identity_fingerprints_exact_aggregation_projection_and_saved_forecast(self):
        deps, _, calls = dependencies(mapping=make_mapping())
        original_loader = deps.load_forecast_context
        forecast_contexts = []

        def load_forecast(db, product_id, frequency):
            context = original_loader(db, product_id, frequency)
            forecast_contexts.append(context)
            return context

        deps.load_forecast_context = load_forecast
        with patch.object(canonical, "build_insight_generation_snapshot", wraps=canonical.build_insight_generation_snapshot) as build:
            canonical.generate_canonical_insight(
                FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"),
                dependencies=deps,
            )
        identity_kwargs = build.call_args.kwargs
        self.assertIs(identity_kwargs["product_row"], deps.repository.product)
        self.assertEqual(identity_kwargs["sales_source_projection"], {
            "growth_percentage": calls["aggregate"][0]["forecast_context"]["growth"],
            "forecast_trend": "up",
        })
        self.assertEqual(identity_kwargs["review"].positive_percentage, 70)
        self.assertEqual(identity_kwargs["review"].negative_percentage, 20)
        self.assertEqual(identity_kwargs["review"].total_reviews, 10)
        self.assertFalse(identity_kwargs["review"].llm_eligible)
        self.assertEqual(identity_kwargs["review"].sentiment_trend, calls["sentiment_trend"][0])
        self.assertEqual(
            identity_kwargs["forecast"].points[0].model_version,
            forecast_contexts[0]["forecast"][0]["model_version"],
        )

    def test_identity_failure_prevents_persistence_and_no_fallback_key_is_created(self):
        deps, repository, _ = dependencies(scope="SALES_ONLY")
        with patch.object(canonical, "build_insight_generation_snapshot", side_effect=ValueError("invalid identity")):
            with self.assertRaises(canonical.CanonicalInsightError) as raised:
                canonical.generate_canonical_insight(
                    FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"),
                    dependencies=deps,
                )
        self.assertEqual(raised.exception.code, "GENERATION_IDENTITY_FAILED")
        self.assertEqual(repository.persisted, [])

    def test_active_same_generation_key_reuses_row_without_lifecycle_transition(self):
        deps, repository, _ = dependencies(scope="SALES_ONLY")
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)
        transitions = list(repository.lifecycle_transitions)
        second = canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)
        self.assertEqual(first.insight_id, second.insight_id)
        self.assertEqual(len(repository.persisted), 1)
        self.assertEqual(repository.lifecycle_transitions, transitions)

    def test_inactive_nonstale_same_key_is_reused_and_reactivated(self):
        deps, repository, _ = dependencies(scope="SALES_ONLY")
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)
        repository.persisted[0]["is_active"] = False
        repository.persisted[0]["is_stale"] = False
        second = canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)
        self.assertEqual(first.insight_id, second.insight_id)
        self.assertEqual(len(repository.persisted), 1)
        self.assertTrue(repository.persisted[0]["is_active"])
        self.assertFalse(repository.persisted[0]["is_stale"])

    def test_new_generation_replaces_active_row_in_same_context(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first_deps, repository, _ = dependencies(scope="SALES_ONLY")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=first_deps)
        second_deps = dependencies(scope="SALES_ONLY")[0]
        second_deps.repository = repository
        original_loader = second_deps.load_forecast_context
        second_deps.load_forecast_context = lambda db, pid, freq: {
            **original_loader(db, pid, freq), "growth": 19.0,
        }
        second = canonical.generate_canonical_insight(FakeDB(), request, dependencies=second_deps)
        rows = {row["id"]: row for row in repository.persisted}
        self.assertNotEqual(first.generation_key, second.generation_key)
        self.assertFalse(rows[first.insight_id]["is_active"])
        self.assertTrue(rows[first.insight_id]["is_stale"])
        self.assertTrue(rows[second.insight_id]["is_active"])
        self.assertFalse(rows[second.insight_id]["is_stale"])

    def test_generation_failure_keeps_previous_active_row(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first_deps, repository, _ = dependencies(scope="SALES_ONLY")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=first_deps)
        failed_deps = dependencies(scope="SALES_ONLY")[0]
        failed_deps.repository = repository
        failed_deps.aggregate = Mock(side_effect=RuntimeError("aggregate failed"))
        with self.assertRaises(RuntimeError):
            canonical.generate_canonical_insight(FakeDB(), request, dependencies=failed_deps)
        self.assertEqual(len(repository.persisted), 1)
        self.assertEqual(repository.persisted[0]["id"], first.insight_id)
        self.assertTrue(repository.persisted[0]["is_active"])
        self.assertFalse(repository.persisted[0]["is_stale"])

    def test_source_fingerprint_change_before_commit_keeps_previous_active_row(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first_deps, repository, _ = dependencies(scope="SALES_ONLY")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=first_deps)
        changed_deps = dependencies(scope="SALES_ONLY")[0]
        changed_deps.repository = repository
        original_loader = changed_deps.load_forecast_context
        calls = {"count": 0}

        def changes_after_candidate(db, product_id, frequency):
            calls["count"] += 1
            result = original_loader(db, product_id, frequency)
            return {**result, "growth": result["growth"] if calls["count"] == 1 else 45.0}

        changed_deps.load_forecast_context = changes_after_candidate
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(FakeDB(), request, dependencies=changed_deps)
        self.assertEqual(raised.exception.code, "GENERATION_INPUT_CHANGED")
        self.assertEqual(len(repository.persisted), 1)
        self.assertEqual(repository.persisted[0]["id"], first.insight_id)
        self.assertTrue(repository.persisted[0]["is_active"])
        self.assertFalse(repository.persisted[0]["is_stale"])

    def test_mapping_revoked_before_lifecycle_cannot_reactivate_old_insight(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1")
        deps, repository, _ = dependencies(mapping=make_mapping())
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)
        repository.mapping_valid = False
        with self.assertRaises(canonical.CanonicalInsightError) as raised:
            canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps)
        self.assertEqual(raised.exception.code, "MAPPING_NOT_VALID")
        self.assertEqual(len(repository.persisted), 1)
        self.assertEqual(repository.persisted[0]["id"], first.insight_id)
        self.assertTrue(repository.persisted[0]["is_active"])

    def test_mapping_version_change_generates_new_key_and_replaces_old_row(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1")
        first_deps, repository, _ = dependencies(mapping=make_mapping())
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=first_deps)
        second_deps = dependencies(mapping=make_mapping(version=5))[0]
        second_deps.repository = repository
        repository.mapping_version = 5
        second = canonical.generate_canonical_insight(FakeDB(), request, dependencies=second_deps)
        self.assertNotEqual(first.generation_key, second.generation_key)
        old = next(row for row in repository.persisted if row["id"] == first.insight_id)
        new = next(row for row in repository.persisted if row["id"] == second.insight_id)
        self.assertTrue(old["is_stale"])
        self.assertTrue(new["is_active"])

    def test_sales_only_and_mapped_combined_have_separate_active_identities(self):
        repository = FakeRepository()
        sales_deps = dependencies(scope="SALES_ONLY")[0]
        sales_deps.repository = repository
        mapped_deps = dependencies(mapping=make_mapping())[0]
        mapped_deps.repository = repository
        sales = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"), dependencies=sales_deps,
        )
        mapped = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "MAPPED_COMBINED", "owner-1", "mapping-1"), dependencies=mapped_deps,
        )
        self.assertNotEqual(sales.insight_id, mapped.insight_id)
        self.assertEqual(len([row for row in repository.persisted if row["is_active"] and not row["is_stale"]]), 2)

    def test_different_generations_for_same_context_are_serialized(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first_deps, repository, _ = dependencies(scope="SALES_ONLY")
        second_deps = dependencies(scope="SALES_ONLY")[0]
        second_deps.repository = repository
        original_loader = second_deps.load_forecast_context
        second_deps.load_forecast_context = lambda db, pid, freq: {
            **original_loader(db, pid, freq), "growth": 30.0,
        }
        first_entered = threading.Event()
        release_first = threading.Event()
        second_validated = threading.Event()
        second_attempting = threading.Event()

        def hold_first(record):
            if threading.current_thread().name == "insight-writer-a":
                first_entered.set()
                if not release_first.wait(timeout=5):
                    raise TimeoutError("test did not release first writer")
            else:
                second_validated.set()

        repository.before_validation = hold_first
        original_persist = repository.persist_lifecycle

        def observe_second(db, record, **kwargs):
            if threading.current_thread().name == "insight-writer-b":
                second_attempting.set()
            return original_persist(db, record, **kwargs)

        repository.persist_lifecycle = observe_second
        results, errors = [], []

        def run(deps):
            try:
                results.append(canonical.generate_canonical_insight(FakeDB(), request, dependencies=deps))
            except Exception as exc:
                errors.append(exc)

        first_thread = threading.Thread(target=run, args=(first_deps,), name="insight-writer-a")
        second_thread = threading.Thread(target=run, args=(second_deps,), name="insight-writer-b")
        first_thread.start()
        self.assertTrue(first_entered.wait(timeout=5))
        second_thread.start()
        self.assertTrue(second_attempting.wait(timeout=5))
        self.assertFalse(second_validated.is_set())
        release_first.set()
        first_thread.join(timeout=5)
        second_thread.join(timeout=5)
        self.assertFalse(first_thread.is_alive())
        self.assertFalse(second_thread.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(len(results), 2)
        self.assertEqual(len([row for row in repository.persisted if row["is_active"] and not row["is_stale"]]), 1)

    def test_insert_failure_rolls_back_deactivation_of_previous_generation(self):
        request = canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1")
        first_deps, repository, _ = dependencies(scope="SALES_ONLY")
        first = canonical.generate_canonical_insight(FakeDB(), request, dependencies=first_deps)
        failed_deps = dependencies(scope="SALES_ONLY")[0]
        failed_deps.repository = repository
        original_loader = failed_deps.load_forecast_context
        failed_deps.load_forecast_context = lambda db, pid, freq: {
            **original_loader(db, pid, freq), "growth": 44.0,
        }
        repository.insert_failure = True
        with self.assertRaisesRegex(RuntimeError, "injected insert failure"):
            canonical.generate_canonical_insight(FakeDB(), request, dependencies=failed_deps)
        self.assertEqual(len(repository.persisted), 1)
        self.assertEqual(repository.persisted[0]["id"], first.insight_id)
        self.assertTrue(repository.persisted[0]["is_active"])
        self.assertFalse(repository.persisted[0]["is_stale"])
        self.assertIn("sentiment_available", repository.persisted[0])
        self.assertGreater(repository.rollbacks, 0)

    def test_unique_conflict_rolls_back_then_reuses_only_matching_active_winner(self):
        deps, _, _ = dependencies(scope="SALES_ONLY")
        generated = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"), dependencies=deps,
        )
        snapshot = deps.repository.persisted[0]["generation_snapshot"]
        record = {**deps.repository.persisted[0], "generation_key": generated.generation_key}
        context = generated.active_context
        winner_record = canonical.SqlAlchemyInsightRepository()._persisted_record(record)
        row = {
            "id": generated.insight_id, "generation_key": generated.generation_key,
            "product_id": "sales-1", "scope": "SALES_ONLY", "product_mapping_id": None,
            "mapping_version": None, "mapping_validated_at": None,
            "mapping_review_product_id": None, "mapping_sales_product_id": None,
            "freq": "D", "is_active": True, "is_stale": False, **winner_record,
        }

        class Row:
            _mapping = row

        repository = canonical.SqlAlchemyInsightRepository()
        unique_violation = types.SimpleNamespace(
            pgcode="23505", diag=types.SimpleNamespace(constraint_name="Insight_pkey"),
        )
        repository._run_lifecycle = Mock(side_effect=IntegrityError("insert", {}, unique_violation))
        repository._lock_and_validate_inputs = Mock()
        repository._load_generation_row = Mock(return_value=Row())
        db = FakeDB()
        reused = repository.persist_lifecycle(
            db, record, active_context=context, generation_snapshot=snapshot,
            validate_fingerprint=lambda: snapshot,
        )
        self.assertEqual(db.rollbacks, 1)
        self.assertEqual(db.commits, 0)
        self.assertTrue(reused.reused)
        self.assertEqual(reused.insight_id, generated.insight_id)
        repository._load_generation_row.assert_called_once_with(db, generated.generation_key)

    def test_generation_key_conflict_is_an_explicit_recoverable_identity_conflict(self):
        error = IntegrityError(
            "insert", {}, types.SimpleNamespace(
                pgcode="23505", diag=types.SimpleNamespace(constraint_name="Insight_generationKey_conflict"),
            ),
        )
        self.assertTrue(canonical.SqlAlchemyInsightRepository._is_recoverable_insight_conflict(error))

    def test_unrelated_integrity_error_is_not_conflict_recovered(self):
        deps, _, _ = dependencies(scope="SALES_ONLY")
        generated = canonical.generate_canonical_insight(
            FakeDB(), canonical.InsightGenerationInput("sales-1", "D", "SALES_ONLY", "owner-1"), dependencies=deps,
        )
        snapshot = deps.repository.persisted[0]["generation_snapshot"]
        record = {**deps.repository.persisted[0], "generation_key": generated.generation_key}
        repository = canonical.SqlAlchemyInsightRepository()
        foreign_key_violation = types.SimpleNamespace(
            pgcode="23503", diag=types.SimpleNamespace(constraint_name="Insight_product_owner_fkey"),
        )
        repository._run_lifecycle = Mock(side_effect=IntegrityError("insert", {}, foreign_key_violation))
        repository._reuse_conflict_winner = Mock()
        db = FakeDB()
        with self.assertRaises(IntegrityError):
            repository.persist_lifecycle(
                db, record, active_context=generated.active_context, generation_snapshot=snapshot,
                validate_fingerprint=lambda: snapshot,
            )
        self.assertEqual(db.rollbacks, 1)
        repository._reuse_conflict_winner.assert_not_called()


class AdapterTests(unittest.TestCase):
    def assert_adapter_did_not_persist_insight(self, db):
        writes = ("INSERT INTO \"INSIGHT\"", "UPDATE \"INSIGHT\"")
        self.assertFalse(any(statement.lstrip().upper().startswith(writes) for statement in db.statements))

    def test_fastapi_adapter_calls_canonical_service_with_explicit_context(self):
        db = FakeDB(("sales-1", "owner-1"))
        result = types.SimpleNamespace(
            response={"scope": "MAPPED_COMBINED", "generation_key": "mf05-insight-v1:abc"},
            product_name="Produk", owner_user_id="owner-1", risk_level="low",
        )
        with patch.object(insight_route.os, "getenv", return_value="stubbed-secret"), \
            patch.object(insight_route, "resolve_adapter_mapping_context", return_value=("MAPPED_COMBINED", "mapping-1")), \
            patch.object(insight_route, "generate_canonical_insight", return_value=result) as generate:
            response = insight_route.generate_insight_from_saved_forecast(
                "sales-1", payload={"frequency": "W", "scope": "MAPPED_COMBINED", "productMappingId": "mapping-1"},
                x_internal_api_secret="stubbed-secret", db=db,
            )
        self.assertEqual(response, {"scope": "MAPPED_COMBINED", "generation_key": "mf05-insight-v1:abc"})
        request = generate.call_args.args[1]
        self.assertEqual((request.sales_product_id, request.owner_user_id, request.frequency, request.scope, request.product_mapping_id),
                         ("sales-1", "owner-1", "W", "MAPPED_COMBINED", "mapping-1"))
        self.assert_adapter_did_not_persist_insight(db)

    def test_product_cli_adapter_calls_canonical_without_creating_forecast(self):
        db = FakeDB(("owner-1",))
        result = types.SimpleNamespace(generation_key="mf05-insight-v1:cli-key")
        with patch.object(rebuild_product, "resolve_adapter_mapping_context", return_value=("SALES_ONLY", None)), \
             patch.object(rebuild_product, "generate_canonical_insight", return_value=result) as generate:
            actual = rebuild_product.generate_insight_for_product("sales-1", db, frequency="W", scope="SALES_ONLY")
        self.assertIs(actual, result)
        self.assertEqual(actual.generation_key, "mf05-insight-v1:cli-key")
        request = generate.call_args.args[1]
        self.assertEqual((request.sales_product_id, request.owner_user_id, request.frequency, request.scope),
                         ("sales-1", "owner-1", "W", "SALES_ONLY"))
        self.assert_adapter_did_not_persist_insight(db)
        self.assertFalse(any('"PREDICTION"' in statement.upper() and statement.lstrip().upper().startswith(
            ("INSERT", "UPDATE", "DELETE")
        ) for statement in db.statements))

    def test_product_rebuild_owns_commit_and_rollback(self):
        result = types.SimpleNamespace(
            insight_id="insight-1", product_name="Produk", scope="SALES_ONLY", frequency="D",
        )

        class Session(FakeDB):
            def __init__(self):
                super().__init__(FakeProductRow("sales-1", "Produk", "owner-1", "SALES", "dataset-1", "dataset-1", "owner-1"))
                self.closed = False

            def close(self):
                self.closed = True

        success_session = Session()
        with patch.object(rebuild_product, "SessionLocal", return_value=success_session), \
             patch.object(rebuild_product, "resolve_adapter_mapping_context", return_value=("SALES_ONLY", None)), \
             patch.object(rebuild_product, "generate_canonical_insight", return_value=result):
            rebuild_product.rebuild_product("sales-1")
        self.assertEqual(success_session.commits, 1)
        self.assertEqual(success_session.rollbacks, 0)
        self.assertTrue(success_session.closed)

        failed_session = Session()
        with patch.object(rebuild_product, "SessionLocal", return_value=failed_session), \
             patch.object(rebuild_product, "resolve_adapter_mapping_context", return_value=("SALES_ONLY", None)), \
             patch.object(rebuild_product, "generate_canonical_insight", side_effect=RuntimeError("failed")):
            with self.assertRaisesRegex(RuntimeError, "failed"):
                rebuild_product.rebuild_product("sales-1")
        self.assertEqual(failed_session.commits, 0)
        self.assertEqual(failed_session.rollbacks, 1)
        self.assertTrue(failed_session.closed)

    def test_bulk_rebuild_commits_each_success_before_next_product(self):
        class Session:
            def __init__(self):
                self.commits = 0
                self.rollbacks = 0
                self.closed = False

            def execute(self, *_args, **_kwargs):
                return types.SimpleNamespace(fetchall=lambda: [("sales-1",), ("sales-2",)])

            def commit(self):
                self.commits += 1

            def rollback(self):
                self.rollbacks += 1

            def close(self):
                self.closed = True

        session = Session()
        successful = types.SimpleNamespace(
            insight_id="insight-1", product_name="Produk 1", scope="SALES_ONLY", frequency="D",
        )
        with patch.object(rebuild_user, "SessionLocal", return_value=session), \
             patch.object(rebuild_user, "generate_insight_for_product", side_effect=[successful, RuntimeError("failed")]):
            result = rebuild_user.rebuild_user("owner-1")
        self.assertEqual(result["succeeded"], [successful])
        self.assertEqual(len(result["failed"]), 1)
        self.assertEqual(session.commits, 1)
        self.assertEqual(session.rollbacks, 1)
        self.assertTrue(session.closed)

    def test_user_and_legacy_script_are_adapters_not_separate_writers(self):
        session = types.SimpleNamespace(
            statements=[], close=lambda: None, commit=Mock(), rollback=Mock(),
        )

        def record_product_query(statement, *args, **kwargs):
            session.statements.append(str(statement))
            return types.SimpleNamespace(fetchall=lambda: [("sales-1",)])

        session.execute = record_product_query
        result_item = types.SimpleNamespace(
            insight_id="insight-1", product_name="Produk", scope="SALES_ONLY", frequency="W",
            generation_key="mf05-insight-v1:bulk-key",
        )
        with patch.object(rebuild_user, "SessionLocal", return_value=session), \
             patch.object(rebuild_user, "generate_insight_for_product", return_value=result_item) as generate:
            result = rebuild_user.rebuild_user("owner-1", frequency="W", scope="SALES_ONLY")
        self.assertEqual(result["succeeded"], [result_item])
        self.assertEqual(result["succeeded"][0].generation_key, "mf05-insight-v1:bulk-key")
        generate.assert_called_once()
        self.assertEqual(generate.call_args.kwargs["owner_user_id"], "owner-1")
        self.assertEqual(legacy_script.main, rebuild_user.main)
        self.assert_adapter_did_not_persist_insight(session)
        session.commit.assert_called_once()

    def test_low_confidence_adapter_delegates_validated_mapping_to_shared_product_adapter(self):
        db = types.SimpleNamespace(rollback=Mock(), commit=Mock(), close=Mock(), execute=Mock())
        result_item = types.SimpleNamespace(
            insight_id="insight-1", product_name="Produk", scope="MAPPED_COMBINED", frequency="W",
            generation_key="mf05-insight-v1:low-confidence-key", response={"confidence": 55},
        )
        with patch.object(low_confidence_adapter, "get_lowest_confidence_products", return_value=[
            ("sales-1", "Produk", 40),
        ]), patch.object(low_confidence_adapter, "SessionLocal", return_value=db), \
             patch.object(low_confidence_adapter, "resolve_validated_product_mapping",
                          return_value=ProductMappingResolution(status="RESOLVED", mapping=make_mapping())) as resolve_mapping, \
             patch.object(low_confidence_adapter, "_require_processed_sales_dataset") as require_dataset, \
             patch.object(low_confidence_adapter, "_require_saved_forecast") as require_forecast, \
             patch.object(low_confidence_adapter, "update_keyword_summary") as update_keywords, \
             patch.object(low_confidence_adapter, "generate_insight_for_product", return_value=result_item) as generate, \
             patch("builtins.print"):
            result = low_confidence_adapter.rebuild_low_confidence_products(
                "owner-1", frequency="W", scope="MAPPED_COMBINED", product_id="sales-1",
                product_mapping_id="mapping-1",
            )

        self.assertEqual(result["succeeded"], [result_item])
        resolve_mapping.assert_called_once_with(
            db, "sales-1", "owner-1", product_mapping_id="mapping-1",
        )
        require_forecast.assert_called_once_with(db, "sales-1", "W")
        require_dataset.assert_called_once_with(db, "sales-1", "owner-1")
        update_keywords.assert_called_once_with("review-1")
        generate.assert_called_once_with(
            "sales-1", db, frequency="W", scope="MAPPED_COMBINED",
            product_mapping_id="mapping-1", owner_user_id="owner-1",
        )
        db.execute.assert_not_called()
        db.commit.assert_called_once()
        db.close.assert_called_once()

    def test_low_confidence_ambiguous_mapping_fails_closed_before_generation(self):
        db = types.SimpleNamespace(rollback=Mock(), close=Mock(), execute=Mock())
        with patch.object(low_confidence_adapter, "get_lowest_confidence_products", return_value=[
            ("sales-1", "Produk", 40),
        ]), patch.object(low_confidence_adapter, "SessionLocal", return_value=db), \
             patch.object(low_confidence_adapter, "resolve_validated_product_mapping",
                          return_value=ProductMappingResolution(status="AMBIGUOUS")), \
             patch.object(low_confidence_adapter, "generate_insight_for_product") as generate, \
             patch("builtins.print"):
            result = low_confidence_adapter.rebuild_low_confidence_products(
                "owner-1", frequency="D", scope="MAPPED_COMBINED",
                product_id="sales-1", product_mapping_id="mapping-1",
            )

        self.assertEqual(result["failed"], [("sales-1", "AMBIGUOUS_MAPPING")])
        generate.assert_not_called()
        db.execute.assert_not_called()
        db.rollback.assert_called_once()
        db.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
