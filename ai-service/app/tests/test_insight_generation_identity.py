import sys
import unittest
from dataclasses import replace
from datetime import date, datetime, timezone, timedelta
from decimal import Decimal
from pathlib import Path

AI_SERVICE_ROOT = Path(__file__).resolve().parents[2]
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

from app.services.insight_generation_identity import (
    ForecastConfidence,
    ForecastEvaluation,
    ForecastPoint,
    LlmConfiguration,
    MappingIdentity,
    PipelineVersions,
    LlmReviewSample,
    ReviewIdentity,
    ReviewObservation,
    SalesRecord,
    SavedForecastSnapshot,
    build_generation_key,
    build_insight_generation_snapshot,
    canonical_serialize,
    llm_eligibility_from_sample,
    product_identity_from_authoritative_row,
    select_stable_llm_review_sample,
)
from app.services.insight_generation_versions import (
    CURRENT_LLM_CONFIGURATION,
    CURRENT_PIPELINE_VERSIONS,
)
from app.services import llm_service


def common_values():
    product_row = {
        "id": "sales-product-1",
        "name": "Kopi Susu",
        "userId": "owner-1",
        "type": "SALES",
        "datasetId": "sales-dataset-1",
        "joinedDatasetId": "sales-dataset-1",
        "datasetOwnerUserId": "owner-1",
    }
    mapping = MappingIdentity(
        "mapping-1", 3, "VALIDATED", "owner-1", "sales-product-1", "sales-dataset-1",
        "review-product-1", "review-dataset-1", datetime(2026, 1, 2, tzinfo=timezone.utc),
    )
    review = ReviewIdentity(
        "review-product-1", "review-dataset-1",
        (
            ReviewObservation("review-2", date(2026, 1, 2), "negative"),
            ReviewObservation("review-1", date(2026, 1, 1), "positive"),
        ),
        True,
        "rasa",
        "kualitas",
    )
    forecast = SavedForecastSnapshot(
        "D",
        (
            ForecastPoint(date(2026, 1, 3), Decimal("12.00"), "forecasting_v2:D:model-x"),
            ForecastPoint(date(2026, 1, 2), 10.0, "forecasting_v2:D:model-x"),
        ),
        "model-x", "model-x", "adaptive_selection", False,
        ForecastEvaluation("success", "eval-v2", 1.2, 1.8, 0.1, 7),
        ForecastConfidence(80, "available", None, "tinggi", "baik", "green"),
        12.5, "meningkat", 11.0, 9.0, 13.0,
    )
    versions = PipelineVersions("agg-v1", "rules-v2", "prompt-v3", "insight-output-v1", "llm-policy-v1")
    llm = LlmConfiguration("qwen2.5-1.5b-instruct", 0.1, 500, 4000, False, None)
    sales = (SalesRecord(date(2026, 1, 1), 5), SalesRecord(date(2026, 1, 2), Decimal("7.0")))
    return product_row, mapping, review, forecast, versions, llm, sales


def snapshot(*, scope="MAPPED_COMBINED", **changes):
    product_row, mapping, review, forecast, versions, llm, sales = common_values()
    values = {
        "product_row": product_row,
        "expected_owner_user_id": "owner-1",
        "frequency": "D",
        "scope": scope,
        "sales_records": sales,
        "forecast": forecast,
        "versions": versions,
        "llm_configuration": llm,
        "mapping": mapping if scope == "MAPPED_COMBINED" else None,
        "review": review if scope == "MAPPED_COMBINED" else None,
    }
    values.update(changes)
    return build_insight_generation_snapshot(**values)


class GenerationIdentityTests(unittest.TestCase):
    def test_identical_snapshot_has_identical_prefixed_sha256_key(self):
        key = build_generation_key(snapshot())
        self.assertRegex(key, r"^mf05-insight-v1:[0-9a-f]{64}$")
        self.assertEqual(key, build_generation_key(snapshot()))

    def test_product_or_owner_change_changes_key(self):
        base = snapshot()
        product_row, *_ = common_values()
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(
                product_row={**product_row, "id": "sales-product-2"},
                mapping=replace(base.mapping, sales_product_id="sales-product-2"),
            )),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(
                product_row={**product_row, "userId": "owner-2", "datasetOwnerUserId": "owner-2"},
                expected_owner_user_id="owner-2",
                mapping=replace(base.mapping, owner_user_id="owner-2"),
            )),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(product_row={**product_row, "name": "Kopi Hitam"})),
        )

    def test_frequency_and_scope_are_part_of_identity(self):
        base = snapshot()
        weekly_forecast = replace(base.forecast, frequency="W")
        weekly = snapshot(frequency="W", forecast=weekly_forecast)
        self.assertNotEqual(build_generation_key(base), build_generation_key(weekly))
        self.assertNotEqual(build_generation_key(base), build_generation_key(snapshot(scope="SALES_ONLY")))

    def test_mapping_id_and_version_change_key(self):
        base = snapshot()
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(mapping=replace(base.mapping, product_mapping_id="mapping-2"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(mapping=replace(base.mapping, version=4))),
        )

    def test_sales_source_change_changes_key(self):
        base = snapshot()
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(sales_records=base_sales_with_quantity(8))),
        )

    def test_sales_row_order_and_same_day_partition_are_non_material(self):
        base = snapshot()
        equivalent_rows = (
            SalesRecord(date(2026, 1, 2), 3),
            SalesRecord(date(2026, 1, 1), 5),
            SalesRecord(date(2026, 1, 2), 4),
        )
        equivalent = snapshot(sales_records=equivalent_rows)
        self.assertEqual(build_generation_key(base), build_generation_key(equivalent))

    def test_review_sentiment_date_and_keyword_projection_change_mapped_key(self):
        base = snapshot()
        review = base.review
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(review=replace(review, observations=(
                replace(review.observations[0], sentiment="negative"), *review.observations[1:]
            )))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(review=replace(review, top_keyword="aroma"))),
        )
        changed_date = replace(
            review,
            observations=(replace(review.observations[0], review_date=date(2026, 1, 4)), *review.observations[1:]),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(review=changed_date)),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(review=replace(review, llm_eligible=False))),
        )

    def test_saved_forecast_points_model_confidence_and_evaluation_change_key(self):
        base = snapshot()
        forecast = base.forecast
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(forecast=replace(forecast, points=(
                replace(forecast.points[0], predicted_sales=13), *forecast.points[1:]
            )))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(forecast=replace(forecast, model_used="model-y"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(forecast=replace(forecast, confidence=replace(forecast.confidence, score=70)))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(forecast=replace(forecast, evaluation=replace(forecast.evaluation, wape=0.2)))),
        )

    def test_rule_prompt_output_and_effective_llm_configuration_versions_change_key(self):
        base = snapshot()
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(versions=replace(base.versions, rules="rules-v3"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(versions=replace(base.versions, aggregation="aggregation-v2"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(versions=replace(base.versions, prompt="prompt-v4"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(versions=replace(base.versions, output_contract="output-v2"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(versions=replace(base.versions, llm_policy="safe-generate-v2"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(llm_configuration=replace(base.llm_configuration, model_identifier="model-z"))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(llm_configuration=replace(base.llm_configuration, temperature=0.2))),
        )
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(llm_configuration=replace(base.llm_configuration, model_artifact_version="sha256:artifact-2"))),
        )

    def test_input_order_does_not_change_key(self):
        base = snapshot()
        reverse_forecast = replace(base.forecast, points=tuple(reversed(base.forecast.points)))
        reverse_review = replace(base.review, observations=tuple(reversed(base.review.observations)))
        reverse_sales = tuple(reversed(common_values()[-1]))
        reordered = snapshot(forecast=reverse_forecast, review=reverse_review, sales_records=reverse_sales)
        self.assertEqual(build_generation_key(base), build_generation_key(reordered))

    def test_nfc_and_nfd_strings_have_same_key(self):
        base = snapshot()
        product_row, *_ = common_values()
        decomposed_name = "Cafe\u0301 Susu"
        composed_name = "Caf\u00e9 Susu"
        left = snapshot(product_row={**product_row, "name": decomposed_name})
        right = snapshot(product_row={**product_row, "name": composed_name})
        self.assertEqual(build_generation_key(left), build_generation_key(right))

    def test_informational_timestamps_do_not_change_key(self):
        base = snapshot()
        different_timestamp = datetime(2030, 5, 4, tzinfo=timezone(timedelta(hours=7)))
        changed = snapshot(
            mapping=replace(base.mapping, validated_at=different_timestamp),
            informational_metadata={"generated_at": "2030-05-04T00:00:00Z", "request_order": 999},
        )
        self.assertEqual(build_generation_key(base), build_generation_key(changed))

    def test_review_row_ids_are_non_material(self):
        base = snapshot()
        changed_ids = replace(
            base.review,
            observations=tuple(
                replace(row, review_id=f"reimported-{index}")
                for index, row in enumerate(base.review.observations)
            ),
        )
        self.assertEqual(
            build_generation_key(base),
            build_generation_key(snapshot(review=changed_ids)),
        )

    def test_sales_only_ignores_review_and_llm_inputs(self):
        base = snapshot(scope="SALES_ONLY")
        alternate = snapshot(
            scope="SALES_ONLY",
            review=common_values()[2],
            mapping=common_values()[1],
            versions=replace(base.versions, prompt="unrelated-prompt-version"),
            llm_configuration=replace(base.llm_configuration, model_identifier="unrelated-model"),
        )
        self.assertEqual(build_generation_key(base), build_generation_key(alternate))

    def test_authoritative_sales_dataset_comes_from_owner_scoped_product_dataset_row(self):
        product_row, *_ = common_values()
        identity = product_identity_from_authoritative_row(product_row, "owner-1")
        self.assertEqual(identity.sales_dataset_id, "sales-dataset-1")
        self.assertEqual(snapshot().product.sales_dataset_id, identity.sales_dataset_id)
        source = (AI_SERVICE_ROOT / "app/services/canonical_insight_generator.py").read_text(encoding="utf-8")
        self.assertIn('p."datasetId" AS "datasetId"', source)
        self.assertIn('d.id AS "joinedDatasetId"', source)
        self.assertIn('d."ownerUserId" AS "datasetOwnerUserId"', source)
        self.assertIn('d.id=p."datasetId" AND d."ownerUserId"=p."userId"', source)
        self.assertIn('AND d."ownerUserId"=:owner_user_id', source)
        with self.assertRaisesRegex(ValueError, "owner"):
            product_identity_from_authoritative_row(
                {**product_row, "datasetOwnerUserId": "owner-other"}, "owner-1",
            )
        with self.assertRaisesRegex(ValueError, "owner"):
            product_identity_from_authoritative_row(
                {**product_row, "userId": "owner-other"}, "owner-1",
            )
        with self.assertRaisesRegex(ValueError, "SALES Dataset"):
            product_identity_from_authoritative_row({**product_row, "type": "REVIEW"}, "owner-1")
        with self.assertRaisesRegex(ValueError, "identity"):
            product_identity_from_authoritative_row(
                {**product_row, "joinedDatasetId": "dataset-other"}, "owner-1",
            )

    def test_same_date_llm_sample_is_stable_across_query_order(self):
        samples = (
            LlmReviewSample("review-a", datetime(2026, 4, 2), "biasa"),
            LlmReviewSample("review-c", datetime(2026, 4, 2), "buruk"),
            LlmReviewSample("review-b", datetime(2026, 4, 2), "kurang"),
        )
        left = select_stable_llm_review_sample(samples, limit=2)
        right = select_stable_llm_review_sample(reversed(samples), limit=2)
        self.assertEqual(tuple(row.review_id for row in left), ("review-c", "review-b"))
        self.assertEqual(left, right)

    def test_llm_eligibility_changes_identity_only_when_selected_sample_changes_decision(self):
        samples = (
            LlmReviewSample("review-a", date(2026, 4, 2), "biasa"),
            LlmReviewSample("review-b", date(2026, 4, 2), "buruk sekali"),
        )
        selected = select_stable_llm_review_sample(samples, limit=1)
        eligible = llm_eligibility_from_sample(1, selected, ("buruk",))
        ineligible = llm_eligibility_from_sample(1, (samples[0],), ("buruk",))
        self.assertTrue(eligible)
        self.assertFalse(ineligible)
        base = snapshot()
        self.assertNotEqual(
            build_generation_key(base),
            build_generation_key(snapshot(review=replace(base.review, llm_eligible=False))),
        )

    def test_canonical_repository_review_sample_query_has_stable_primary_key_tiebreak(self):
        source = (AI_SERVICE_ROOT / "app/services/canonical_insight_generator.py").read_text(encoding="utf-8")
        self.assertIn('ORDER BY "reviewDate" DESC, id DESC LIMIT 10', source)
        self.assertIn('SELECT id, "reviewDate", "reviewText" FROM "Review"', source)

    def test_canonical_version_source_exposes_explicit_processor_and_actual_llm_settings(self):
        self.assertEqual(CURRENT_PIPELINE_VERSIONS.aggregation, "aggregation-v1")
        self.assertEqual(CURRENT_PIPELINE_VERSIONS.rules, "rules-v1")
        self.assertEqual(CURRENT_PIPELINE_VERSIONS.prompt, "prompt-v1")
        self.assertEqual(CURRENT_PIPELINE_VERSIONS.output_contract, "insight-output-v1")
        self.assertEqual(CURRENT_PIPELINE_VERSIONS.llm_policy, "safe-generate-v1")
        self.assertEqual(CURRENT_LLM_CONFIGURATION.model_identifier, "qwen2.5-1.5b-instruct")
        self.assertEqual(CURRENT_LLM_CONFIGURATION.temperature, 0.1)
        self.assertEqual(CURRENT_LLM_CONFIGURATION.max_tokens, 500)
        self.assertEqual(CURRENT_LLM_CONFIGURATION.max_prompt_chars, 4000)
        self.assertIsNone(CURRENT_LLM_CONFIGURATION.model_artifact_version)
        self.assertEqual(CURRENT_LLM_CONFIGURATION.model_identifier, llm_service.MODEL_ID)
        self.assertEqual(CURRENT_LLM_CONFIGURATION.temperature, llm_service.TEMPERATURE)
        self.assertEqual(CURRENT_LLM_CONFIGURATION.max_tokens, llm_service.MAX_TOKENS)
        self.assertEqual(CURRENT_LLM_CONFIGURATION.max_prompt_chars, llm_service.MAX_PROMPT_CHARS)
        self.assertEqual(CURRENT_LLM_CONFIGURATION.stream, llm_service.STREAM)

    def test_null_empty_optional_values_and_number_representation_are_consistent(self):
        base = snapshot()
        forecast = base.forecast
        null_model = replace(forecast.points[0], model_version=None)
        blank_model = replace(forecast.points[0], model_version="  ")
        null_snapshot = snapshot(forecast=replace(forecast, points=(null_model, *forecast.points[1:])))
        blank_snapshot = snapshot(forecast=replace(forecast, points=(blank_model, *forecast.points[1:])))
        self.assertEqual(build_generation_key(null_snapshot), build_generation_key(blank_snapshot))
        self.assertNotEqual(canonical_serialize({"value": None}), canonical_serialize({"value": ""}))
        self.assertEqual(canonical_serialize({"n": Decimal("1.00")}), canonical_serialize({"n": 1}))
        self.assertEqual(canonical_serialize({"n": -0.0}), canonical_serialize({"n": 0}))

    def test_context_mismatch_or_unvalidated_mapping_is_rejected(self):
        base = snapshot()
        with self.assertRaisesRegex(ValueError, "VALIDATED"):
            snapshot(mapping=replace(base.mapping, status="REVOKED"))
        with self.assertRaisesRegex(ValueError, "Sales Dataset"):
            snapshot(mapping=replace(base.mapping, sales_dataset_id="other-dataset"))

    def test_dates_are_normalized_to_utc(self):
        self.assertEqual(
            canonical_serialize({"at": datetime(2026, 1, 1, 7, tzinfo=timezone(timedelta(hours=7)))}),
            canonical_serialize({"at": datetime(2026, 1, 1, 0, tzinfo=timezone.utc)}),
        )


def base_sales_with_quantity(quantity):
    return (SalesRecord(date(2026, 1, 1), 5), SalesRecord(date(2026, 1, 2), quantity))


if __name__ == "__main__":
    unittest.main()
