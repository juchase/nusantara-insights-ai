import sys
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


AI_SERVICE_ROOT = Path(__file__).resolve().parents[2]
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

# Import the CLI adapter with inert DB/keyword modules; no application config or DB is loaded.
db_module = types.ModuleType("app.utils.db")
db_module.SessionLocal = lambda: None
db_module.get_db = lambda: None
sys.modules.setdefault("app.utils.db", db_module)
keyword_module = types.ModuleType("app.services.keyword_service")
keyword_module.NEGATIVE_STANDALONE = set()
keyword_module.update_keyword_summary = lambda product_id: True
sys.modules.setdefault("app.services.keyword_service", keyword_module)

import test_low_confidence as low_confidence
from app.services.canonical_insight_generator import CanonicalInsightError
from app.services.product_mapping_service import ProductMappingResolution


class FakeSession:
    def __init__(self):
        self.rollback_count = 0
        self.commit_count = 0
        self.closed = False

    def commit(self):
        self.commit_count += 1

    def rollback(self):
        self.rollback_count += 1

    def close(self):
        self.closed = True


def result(confidence=72):
    return SimpleNamespace(
        insight_id="insight-new",
        product_name="Produk",
        owner_user_id="owner-1",
        scope="SALES_ONLY",
        frequency="D",
        response={"confidence": confidence},
    )


class LowConfidenceAdapterTests(unittest.TestCase):
    def setUp(self):
        self.session = FakeSession()
        self.products = [("sales-1", "Produk", 12.0)]

    def run_adapter(self, **kwargs):
        with patch.object(low_confidence, "SessionLocal", return_value=self.session), \
             patch.object(low_confidence, "get_lowest_confidence_products", return_value=self.products), \
             patch.object(low_confidence, "generate_insight_for_product", return_value=result()) as generate, \
             patch.object(low_confidence, "update_keyword_summary") as update, \
             patch.object(low_confidence, "load_saved_forecast_context", side_effect=lambda db, product_id, frequency: {
                 "product_id": product_id, "freq": frequency, "status": "success"
             }), \
             patch.object(low_confidence, "_require_processed_sales_dataset") as require_dataset, \
             patch.object(low_confidence, "resolve_validated_product_mapping", return_value=ProductMappingResolution(
                 status="RESOLVED",
                 mapping=SimpleNamespace(mapping_id="mapping-1", review_product_id="review-1"),
             )) as resolve:
            outcome = low_confidence.rebuild_low_confidence_products("owner-1", **kwargs)
        if kwargs.get("scope") == "MAPPED_COMBINED":
            require_dataset.assert_called_once_with(self.session, "sales-1", "owner-1")
        return outcome, generate, update, resolve

    def test_low_confidence_candidates_use_canonical_result_contract(self):
        outcome, generate, _, _ = self.run_adapter()
        self.assertEqual(len(outcome["succeeded"]), 1)
        self.assertEqual(outcome["failed"], [])
        generate.assert_called_once_with(
            "sales-1", self.session, frequency="D", scope="SALES_ONLY",
            product_mapping_id=None, owner_user_id="owner-1",
        )

    def test_normal_confidence_result_is_reported_without_dictionary_assumption(self):
        normal_result = result(confidence=84)
        with patch.object(low_confidence, "SessionLocal", return_value=self.session), \
             patch.object(low_confidence, "get_lowest_confidence_products", return_value=self.products), \
             patch.object(low_confidence, "generate_insight_for_product", return_value=normal_result), \
             patch.object(low_confidence, "update_keyword_summary"), \
             patch("builtins.print") as print_output:
            outcome = low_confidence.rebuild_low_confidence_products("owner-1")
        self.assertEqual(outcome["succeeded"], [normal_result])
        self.assertTrue(any("confidence baru: 84" in str(call) for call in print_output.call_args_list))

    def test_mapped_context_requires_explicit_product_and_mapping(self):
        with patch.object(low_confidence, "get_lowest_confidence_products") as get_products:
            with self.assertRaisesRegex(ValueError, "--product-id dan --product-mapping-id"):
                low_confidence.rebuild_low_confidence_products("owner-1", scope="MAPPED_COMBINED")
        get_products.assert_not_called()

    def test_ambiguous_mapping_is_reported_and_never_falls_back(self):
        with patch.object(low_confidence, "SessionLocal", return_value=self.session), \
             patch.object(low_confidence, "get_lowest_confidence_products", return_value=self.products), \
             patch.object(low_confidence, "resolve_validated_product_mapping", return_value=ProductMappingResolution(status="AMBIGUOUS")), \
             patch.object(low_confidence, "generate_insight_for_product") as generate, \
             patch.object(low_confidence, "update_keyword_summary") as update:
            outcome = low_confidence.rebuild_low_confidence_products(
                "owner-1", scope="MAPPED_COMBINED", product_id="sales-1", product_mapping_id="mapping-1"
            )
        self.assertEqual(outcome["failed"], [("sales-1", "AMBIGUOUS_MAPPING")])
        generate.assert_not_called()
        update.assert_not_called()

    def test_missing_saved_forecast_fails_before_keyword_refresh_or_generation(self):
        with patch.object(low_confidence, "SessionLocal", return_value=self.session), \
             patch.object(low_confidence, "get_lowest_confidence_products", return_value=self.products), \
             patch.object(low_confidence, "resolve_validated_product_mapping", return_value=ProductMappingResolution(
                 status="RESOLVED",
                 mapping=SimpleNamespace(mapping_id="mapping-1", review_product_id="review-1"),
             )), \
             patch.object(low_confidence, "_require_processed_sales_dataset"), \
             patch.object(low_confidence, "load_saved_forecast_context", side_effect=LookupError("missing")), \
             patch.object(low_confidence, "generate_insight_for_product") as generate, \
             patch.object(low_confidence, "update_keyword_summary") as update:
            outcome = low_confidence.rebuild_low_confidence_products(
                "owner-1", scope="MAPPED_COMBINED", product_id="sales-1", product_mapping_id="mapping-1"
            )
        self.assertEqual(outcome["failed"], [("sales-1", "FORECAST_UNAVAILABLE")])
        generate.assert_not_called()
        update.assert_not_called()

    def test_mixed_model_version_forecast_fails_before_keyword_refresh_or_generation(self):
        with patch.object(low_confidence, "SessionLocal", return_value=self.session), \
             patch.object(low_confidence, "get_lowest_confidence_products", return_value=self.products), \
             patch.object(low_confidence, "resolve_validated_product_mapping", return_value=ProductMappingResolution(
                 status="RESOLVED",
                 mapping=SimpleNamespace(mapping_id="mapping-1", review_product_id="review-1"),
             )), \
             patch.object(low_confidence, "_require_processed_sales_dataset"), \
             patch.object(low_confidence, "load_saved_forecast_context", side_effect=LookupError("inconsistent modelVersion")), \
             patch.object(low_confidence, "generate_insight_for_product") as generate, \
             patch.object(low_confidence, "update_keyword_summary") as update:
            outcome = low_confidence.rebuild_low_confidence_products(
                "owner-1", scope="MAPPED_COMBINED", product_id="sales-1", product_mapping_id="mapping-1"
            )
        self.assertEqual(outcome["failed"], [("sales-1", "FORECAST_UNAVAILABLE")])
        generate.assert_not_called()
        update.assert_not_called()

    def test_unprocessed_sales_dataset_is_rejected_before_keyword_update(self):
        dataset_not_ready = CanonicalInsightError(
            "SALES_DATASET_NOT_READY", "Dataset SALES harus PROCESSED atau PARTIAL dengan baris diterima", 409
        )
        with patch.object(low_confidence, "SessionLocal", return_value=self.session), \
             patch.object(low_confidence, "get_lowest_confidence_products", return_value=self.products), \
             patch.object(low_confidence, "resolve_validated_product_mapping", return_value=ProductMappingResolution(
                 status="RESOLVED",
                 mapping=SimpleNamespace(mapping_id="mapping-1", review_product_id="review-1"),
             )), \
             patch.object(low_confidence, "_require_processed_sales_dataset", side_effect=dataset_not_ready) as require_dataset, \
             patch.object(low_confidence, "load_saved_forecast_context") as load_forecast, \
             patch.object(low_confidence, "generate_insight_for_product") as generate, \
             patch.object(low_confidence, "update_keyword_summary") as update:
            outcome = low_confidence.rebuild_low_confidence_products(
                "owner-1", scope="MAPPED_COMBINED", product_id="sales-1", product_mapping_id="mapping-1"
            )

        self.assertEqual(outcome["failed"], [("sales-1", "SALES_DATASET_NOT_READY")])
        require_dataset.assert_called_once_with(self.session, "sales-1", "owner-1")
        load_forecast.assert_not_called()
        update.assert_not_called()
        generate.assert_not_called()

    def test_dataset_status_check_uses_canonical_owner_scoped_product_lookup(self):
        with patch.object(
            low_confidence.SqlAlchemyInsightRepository,
            "get_sales_product",
            return_value=("sales-1", "Produk", "owner-1", "SALES", "dataset-1", "dataset-1", "owner-1", "PROCESSED", 10),
        ) as lookup:
            low_confidence._require_processed_sales_dataset(self.session, "sales-1", "owner-1")
        lookup.assert_called_once_with(self.session, "sales-1", "owner-1")

    def test_dataset_status_check_rejects_unprocessed_sales_product(self):
        with patch.object(
            low_confidence.SqlAlchemyInsightRepository,
            "get_sales_product",
            return_value=("sales-1", "Produk", "owner-1", "SALES", "dataset-1", "dataset-1", "owner-1", "PROCESSING", 0),
        ):
            with self.assertRaises(CanonicalInsightError) as raised:
                low_confidence._require_processed_sales_dataset(self.session, "sales-1", "owner-1")

        self.assertEqual(raised.exception.code, "SALES_DATASET_NOT_READY")

    def test_one_dataset_failure_does_not_stop_later_product(self):
        products = [
            ("sales-1", "Produk 1", 12.0),
            ("sales-2", "Produk 2", 13.0),
        ]
        dataset_not_ready = CanonicalInsightError(
            "SALES_DATASET_NOT_READY", "Dataset SALES harus PROCESSED atau PARTIAL dengan baris diterima", 409
        )
        with patch.object(low_confidence, "SessionLocal", return_value=self.session), \
             patch.object(low_confidence, "get_lowest_confidence_products", return_value=products), \
             patch.object(low_confidence, "resolve_validated_product_mapping", side_effect=[
                 ProductMappingResolution(status="RESOLVED", mapping=SimpleNamespace(mapping_id="mapping-1", review_product_id="review-1")),
                 ProductMappingResolution(status="RESOLVED", mapping=SimpleNamespace(mapping_id="mapping-2", review_product_id="review-2")),
             ]), \
             patch.object(low_confidence, "_require_processed_sales_dataset", side_effect=[dataset_not_ready, None]), \
             patch.object(low_confidence, "load_saved_forecast_context", side_effect=lambda db, pid, freq: {
                 "product_id": pid, "freq": freq, "status": "success",
             }), \
             patch.object(low_confidence, "update_keyword_summary") as update, \
             patch.object(low_confidence, "generate_insight_for_product", return_value=result()) as generate:
            outcome = low_confidence.rebuild_low_confidence_products(
                "owner-1", scope="MAPPED_COMBINED", product_id="sales-1", product_mapping_id="mapping-1"
            )

        self.assertEqual(outcome["failed"], [("sales-1", "SALES_DATASET_NOT_READY")])
        self.assertEqual(len(outcome["succeeded"]), 1)
        update.assert_called_once_with("review-2")
        generate.assert_called_once_with(
            "sales-2", self.session, frequency="D", scope="MAPPED_COMBINED",
            product_mapping_id="mapping-2", owner_user_id="owner-1",
        )

    def test_valid_mapped_context_refreshes_review_keyword_summary_and_is_explicit(self):
        outcome, generate, update, resolve = self.run_adapter(
            scope="MAPPED_COMBINED", product_id="sales-1", product_mapping_id="mapping-1", frequency="W"
        )
        self.assertEqual(len(outcome["succeeded"]), 1)
        resolve.assert_called_once_with(self.session, "sales-1", "owner-1", product_mapping_id="mapping-1")
        update.assert_called_once_with("review-1")
        generate.assert_called_once_with(
            "sales-1", self.session, frequency="W", scope="MAPPED_COMBINED",
            product_mapping_id="mapping-1", owner_user_id="owner-1",
        )


if __name__ == "__main__":
    unittest.main()
