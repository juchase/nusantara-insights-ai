"""Pure MF05 Insight input snapshots and deterministic generation identity.

Field provenance (kept here so callers can build snapshots without guessing):
- `owner_user_id`, `sales_product_id`, `name`: owner-scoped Product lookup in
  `SqlAlchemyInsightRepository.get_sales_product`; `sales_dataset_id` is read
  from the same joined row's `Product.datasetId`, with `Dataset.ownerUserId`
  and `Dataset.type` validated against the Product and requested owner.
- Sales-derived aggregate input: canonical generation passes the exact growth
  and trend projection returned by `aggregate_product_metrics`, which receives
  the same saved forecast context as the generator. The identity path does not
  issue a second Sales query; the raw daily-sales fingerprinter remains useful
  for callers that actually have the V2 daily history rows.
- Forecast: `saved_forecast_context.load_saved_forecast_context` returns
  prediction dates/values/model versions, selection/evaluation metadata,
  confidence, growth and summary consumed by the canonical generator/response.
- Mapping: `product_mapping_service.resolve_validated_product_mapping`
  validates owner, mapping ID/version/status, Review/Sales Product and Dataset
  identities. `validated_at` is stored for provenance but omitted from key.
- Review: `aggregation_service.aggregate_product_metrics` counts canonical
  sentiment and reads top Review dates for trend; repository
  `should_call_llm` reads negative/neutral text only to decide eligibility,
  represented here as a boolean rather than storing review text.
- KeywordSummary: aggregation service passes its top keyword/category to the
  rule engine, so those resolved values are the material projection.
- Versions/LLM parameters: `prompt_builder`, `insight_engine`, and
  `llm_service` (model ID, temperature, max tokens, prompt character limit and
  stream setting). No credential or endpoint is included.

This module intentionally has no application/database imports. Input extraction
and persistence remain separate phases.
"""

from __future__ import annotations

import hashlib
import json
import unicodedata
from dataclasses import dataclass, fields, is_dataclass
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any, Iterable, Mapping


GENERATION_KEY_PREFIX = "mf05-insight-v1:"
CANONICAL_SENTIMENTS = frozenset({"positive", "negative", "neutral"})


@dataclass(frozen=True)
class ProductIdentity:
    owner_user_id: str
    sales_product_id: str
    sales_dataset_id: str
    name: str


@dataclass(frozen=True)
class MappingIdentity:
    product_mapping_id: str
    version: int
    status: str
    owner_user_id: str
    sales_product_id: str
    sales_dataset_id: str
    review_product_id: str
    review_dataset_id: str
    # Informative provenance timestamp: version/status identify material state.
    validated_at: datetime | None = None


@dataclass(frozen=True)
class SalesRecord:
    date: date | datetime | str
    quantity: int | float | Decimal


@dataclass(frozen=True)
class ForecastPoint:
    prediction_date: date | datetime | str
    predicted_sales: int | float | Decimal
    model_version: str | None


@dataclass(frozen=True)
class ForecastEvaluation:
    status: str
    version: str | None
    mae: int | float | Decimal | None
    rmse: int | float | Decimal | None
    wape: int | float | Decimal | None
    n_predictions: int


@dataclass(frozen=True)
class ForecastConfidence:
    score: int | float | Decimal | None
    status: str
    reason: str | None
    label: str
    message: str
    color: str


@dataclass(frozen=True)
class SavedForecastSnapshot:
    frequency: str
    points: tuple[ForecastPoint, ...]
    selected_model: str | None
    model_used: str | None
    strategy: str
    fallback_used: bool
    evaluation: ForecastEvaluation
    confidence: ForecastConfidence
    growth: int | float | Decimal
    growth_display: str
    summary_average: int | float | Decimal
    summary_minimum: int | float | Decimal
    summary_maximum: int | float | Decimal


@dataclass(frozen=True)
class ReviewObservation:
    review_id: str
    review_date: date | datetime | str
    sentiment: str


@dataclass(frozen=True)
class ReviewIdentity:
    review_product_id: str
    review_dataset_id: str
    observations: tuple[ReviewObservation, ...]
    llm_eligible: bool
    top_keyword: str | None
    top_category: str | None
    positive_percentage: int | float | Decimal | None = None
    negative_percentage: int | float | Decimal | None = None
    neutral_percentage: int | float | Decimal | None = None
    total_reviews: int | None = None
    sentiment_available: bool | None = None
    sentiment_trend: Mapping[str, Any] | None = None


@dataclass(frozen=True)
class PipelineVersions:
    aggregation: str
    rules: str
    prompt: str
    output_contract: str
    llm_policy: str


@dataclass(frozen=True)
class LlmConfiguration:
    model_identifier: str
    temperature: int | float | Decimal
    max_tokens: int
    max_prompt_chars: int
    stream: bool
    model_artifact_version: str | None = None


@dataclass(frozen=True)
class LlmReviewSample:
    review_id: str
    review_date: date | datetime | str
    review_text: str | None


@dataclass(frozen=True)
class InsightGenerationSnapshot:
    product: ProductIdentity
    frequency: str
    scope: str
    sales_source_fingerprint: str
    forecast: SavedForecastSnapshot
    versions: PipelineVersions
    llm_configuration: LlmConfiguration
    mapping: MappingIdentity | None = None
    review: ReviewIdentity | None = None
    # Timestamps/diagnostic annotations may be retained by callers for reports,
    # but this field is deliberately excluded from the generation identity.
    informational_metadata: Mapping[str, Any] | None = None


def _text(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def _required_id(value: str, field_name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field_name} must be a non-empty string")
    return _text(value.strip())


def _optional_text(value: str | None) -> str | None:
    if value is None or not isinstance(value, str):
        return None
    normalized = _text(value)
    return None if not normalized.strip() else normalized


def _normalized_frequency(value: str) -> str:
    normalized = _text(value.strip()).upper() if isinstance(value, str) else ""
    if normalized not in {"D", "W"}:
        raise ValueError("frequency must be D or W")
    return normalized


def _normalized_date(value: date | datetime | str) -> str:
    if isinstance(value, datetime):
        # Prisma Prediction/Sales timestamps are PostgreSQL timestamps without
        # timezone in the current schema; interpret naive values consistently as UTC.
        normalized = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
        return normalized.isoformat(timespec="microseconds").replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, str):
        source = _text(value.strip())
        if not source:
            raise ValueError("date value must not be empty")
        try:
            if len(source) == 10:
                return date.fromisoformat(source).isoformat()
            parsed = datetime.fromisoformat(source[:-1] + "+00:00" if source.endswith("Z") else source)
        except ValueError as exc:
            raise ValueError(f"date value is not ISO-8601: {source!r}") from exc
        normalized = parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)
        return normalized.isoformat(timespec="microseconds").replace("+00:00", "Z")
    raise TypeError("date values must be date, datetime, or ISO-8601 strings")


def _sales_day(value: date | datetime | str) -> str:
    """Match Forecasting V2's DATE(date) / SUM(quantity) input projection."""
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            value = value.astimezone(timezone.utc)
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    normalized = _normalized_date(value)
    return normalized[:10]


def _number_token(value: int | float | Decimal) -> dict[str, str]:
    if isinstance(value, bool):
        raise TypeError("boolean is not a numeric fingerprint value")
    try:
        number = value if isinstance(value, Decimal) else Decimal(str(value))
    except (InvalidOperation, ValueError) as exc:
        raise TypeError("numeric fingerprint value is invalid") from exc
    if not number.is_finite():
        raise ValueError("non-finite numeric fingerprint value is not allowed")
    if number == 0:
        normalized = "0"
    else:
        normalized = format(number.normalize(), "f")
    return {"$number": normalized}


def product_identity_from_authoritative_row(row: Any, expected_owner_user_id: str) -> ProductIdentity:
    """Build Product identity only from the owner-scoped Product/Dataset query row.

    Expected aliases are selected by SqlAlchemyInsightRepository.get_sales_product:
    id, name, userId, type, datasetId, joinedDatasetId, datasetOwnerUserId. The
    Product foreign key must equal the joined Dataset primary key; a standalone
    caller-provided datasetId is never accepted.
    """
    row_values = row._mapping if hasattr(row, "_mapping") else row
    if not isinstance(row_values, Mapping):
        raise TypeError("authoritative Product/Dataset row mapping is required")
    expected_owner = _required_id(expected_owner_user_id, "expected_owner_user_id")
    owner_id = _required_id(row_values.get("userId"), "Product.userId")
    dataset_owner_id = _required_id(row_values.get("datasetOwnerUserId"), "Dataset.ownerUserId")
    if owner_id != expected_owner or dataset_owner_id != owner_id:
        raise ValueError("Product/Dataset owner does not match verified owner")
    dataset_id = _required_id(row_values.get("datasetId"), "Product.datasetId")
    joined_dataset_id = _required_id(row_values.get("joinedDatasetId"), "Dataset.id")
    if dataset_id != joined_dataset_id:
        raise ValueError("Product/Dataset identity does not match")
    if row_values.get("type") != "SALES":
        raise ValueError("Insight generation requires a SALES Dataset")
    return ProductIdentity(
        owner_user_id=owner_id,
        sales_product_id=_required_id(row_values.get("id"), "Product.id"),
        sales_dataset_id=dataset_id,
        name=_text(row_values.get("name")) if isinstance(row_values.get("name"), str) else "",
    )


def select_stable_llm_review_sample(
    rows: Iterable[LlmReviewSample],
    *,
    limit: int = 10,
) -> tuple[LlmReviewSample, ...]:
    """Select recent rows deterministically; ties use Review primary key DESC."""
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise ValueError("sample limit must be a positive integer")
    materialized = tuple(rows)
    for row in materialized:
        _required_id(row.review_id, "review_id")
    return tuple(sorted(
        materialized,
        key=lambda row: (_normalized_date(row.review_date), _required_id(row.review_id, "review_id")),
        reverse=True,
    )[:limit])


def llm_eligibility_from_sample(
    total_negative_neutral: int,
    samples: Iterable[LlmReviewSample],
    negative_standalone: Iterable[str],
) -> bool:
    """Match canonical repository eligibility without retaining Review text in the key."""
    if isinstance(total_negative_neutral, bool) or not isinstance(total_negative_neutral, int):
        raise ValueError("negative/neutral review count must be an integer")
    if total_negative_neutral >= 10:
        return True
    words = tuple(negative_standalone)
    return any(
        isinstance(row.review_text, str)
        and any(word in row.review_text.lower() for word in words)
        for row in samples
    )


def _canonical_value(value: Any) -> Any:
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float, Decimal)):
        return _number_token(value)
    if isinstance(value, (datetime, date)):
        return _normalized_date(value)
    if isinstance(value, str):
        return _text(value)
    if is_dataclass(value):
        return _canonical_value({field.name: getattr(value, field.name) for field in fields(value)})
    if isinstance(value, Mapping):
        normalized_items = []
        for key, item in value.items():
            if not isinstance(key, str):
                raise TypeError("canonical object keys must be strings")
            normalized_items.append((_text(key), item))
        if len({key for key, _ in normalized_items}) != len(normalized_items):
            raise ValueError("object keys collide after Unicode NFC normalization")
        return {key: _canonical_value(item) for key, item in sorted(normalized_items)}
    if isinstance(value, (tuple, list)):
        return [_canonical_value(item) for item in value]
    raise TypeError(f"unsupported canonical fingerprint type: {type(value).__name__}")


def canonical_serialize(value: Any) -> bytes:
    """Serialize a supported value to deterministic UTF-8 canonical JSON.

    Null stays JSON null; an empty string stays an empty string. Optional text
    fields that are semantically absent are normalized to None by the builder.
    Integers/floats/Decimals with the same finite numeric value share one token.
    """
    normalized = _canonical_value(value)
    return json.dumps(
        normalized,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def build_sales_source_fingerprint(records: Iterable[SalesRecord]) -> str:
    """Hash daily SUM(quantity), matching the V2 history aggregation exactly."""
    daily_totals: dict[str, Decimal] = {}
    for record in records:
        if isinstance(record.quantity, bool):
            raise TypeError("Sales quantity must be numeric")
        try:
            quantity = record.quantity if isinstance(record.quantity, Decimal) else Decimal(str(record.quantity))
        except (InvalidOperation, ValueError) as exc:
            raise TypeError("Sales quantity must be numeric") from exc
        if not quantity.is_finite():
            raise ValueError("Sales quantity must be finite")
        day = _sales_day(record.date)
        daily_totals[day] = daily_totals.get(day, Decimal("0")) + quantity
    rows = [{"date": day, "quantity": daily_totals[day]} for day in sorted(daily_totals)]
    return hashlib.sha256(canonical_serialize(rows)).hexdigest()


def build_sales_projection_fingerprint(projection: Mapping[str, Any]) -> str:
    """Fingerprint the exact Sales-derived projection consumed by aggregation.

    Canonical generation receives saved forecast context rather than reading
    Sales rows itself. In the current path, aggregation consumes its growth
    value and derives forecast trend from that value. Hash that consumed
    projection instead of issuing a second, potentially inconsistent Sales
    query for the identity.
    """
    return hashlib.sha256(canonical_serialize(projection)).hexdigest()


def build_insight_generation_snapshot(
    *,
    product_row: Any,
    expected_owner_user_id: str,
    frequency: str,
    scope: str,
    sales_records: Iterable[SalesRecord],
    sales_source_projection: Mapping[str, Any] | None = None,
    forecast: SavedForecastSnapshot,
    versions: PipelineVersions,
    llm_configuration: LlmConfiguration,
    mapping: MappingIdentity | None = None,
    review: ReviewIdentity | None = None,
    informational_metadata: Mapping[str, Any] | None = None,
) -> InsightGenerationSnapshot:
    """Validate context and normalize order before creating the immutable snapshot."""
    normalized_frequency = _normalized_frequency(frequency)
    normalized_scope = _text(scope.strip()).upper() if isinstance(scope, str) else ""
    if normalized_scope not in {"SALES_ONLY", "MAPPED_COMBINED"}:
        raise ValueError("scope must be SALES_ONLY or MAPPED_COMBINED")
    if not isinstance(forecast, SavedForecastSnapshot):
        raise TypeError("forecast must be a SavedForecastSnapshot")
    if _normalized_frequency(forecast.frequency) != normalized_frequency:
        raise ValueError("saved forecast frequency does not match Insight context")
    for field in fields(versions):
        _required_id(getattr(versions, field.name), f"versions.{field.name}")
    product = product_identity_from_authoritative_row(product_row, expected_owner_user_id)
    if normalized_scope == "SALES_ONLY":
        # Review inputs are intentionally ignored for SALES_ONLY identity.
        mapping = None
        review = None
    else:
        if mapping is None or review is None:
            raise ValueError("MAPPED_COMBINED requires validated mapping and Review context")
        if mapping.status != "VALIDATED":
            raise ValueError("MAPPED_COMBINED requires a VALIDATED mapping")
        if mapping.owner_user_id != product.owner_user_id:
            raise ValueError("mapping owner does not match Insight owner")
        if mapping.sales_product_id != product.sales_product_id:
            raise ValueError("mapping Sales Product does not match Insight Product")
        if mapping.sales_dataset_id != product.sales_dataset_id:
            raise ValueError("mapping Sales Dataset does not match Insight Product Dataset")
        if mapping.review_product_id != review.review_product_id or mapping.review_dataset_id != review.review_dataset_id:
            raise ValueError("mapping Review context does not match Review fingerprint")
        if not isinstance(review.llm_eligible, bool):
            raise ValueError("review llm_eligible must be boolean")
        if review.llm_eligible:
            _required_id(versions.prompt, "versions.prompt")
            _required_id(llm_configuration.model_identifier, "llm_configuration.model_identifier")
            if llm_configuration.max_tokens < 1 or llm_configuration.max_prompt_chars < 1:
                raise ValueError("LLM token and prompt limits must be positive")

    normalized_points = tuple(sorted(
        (
            ForecastPoint(
                prediction_date=_normalized_date(point.prediction_date),
                predicted_sales=point.predicted_sales,
                model_version=_optional_text(point.model_version),
            )
            for point in forecast.points
        ),
        key=lambda point: (_normalized_date(point.prediction_date), canonical_serialize(point)),
    ))
    normalized_observations: tuple[ReviewObservation, ...] = ()
    if review is not None:
        observations = [
            row for row in review.observations
            if row.sentiment in CANONICAL_SENTIMENTS
        ]
        normalized_observations = tuple(sorted(
            observations,
            key=lambda row: (_normalized_date(row.review_date), _required_id(row.review_id, "review_id")),
        ))
        review = ReviewIdentity(
            review_product_id=_required_id(review.review_product_id, "review_product_id"),
            review_dataset_id=_required_id(review.review_dataset_id, "review_dataset_id"),
            observations=normalized_observations,
            llm_eligible=review.llm_eligible,
            top_keyword=_optional_text(review.top_keyword),
            top_category=_optional_text(review.top_category),
            positive_percentage=review.positive_percentage,
            negative_percentage=review.negative_percentage,
            neutral_percentage=review.neutral_percentage,
            total_reviews=review.total_reviews,
            sentiment_available=review.sentiment_available,
            sentiment_trend=review.sentiment_trend,
        )

    normalized_mapping = None
    if mapping is not None:
        if isinstance(mapping.version, bool) or not isinstance(mapping.version, int) or mapping.version < 1:
            raise ValueError("mapping version must be a positive integer")
        normalized_mapping = MappingIdentity(
            product_mapping_id=_required_id(mapping.product_mapping_id, "product_mapping_id"),
            version=mapping.version,
            status=mapping.status,
            owner_user_id=_required_id(mapping.owner_user_id, "mapping.owner_user_id"),
            sales_product_id=_required_id(mapping.sales_product_id, "mapping.sales_product_id"),
            sales_dataset_id=_required_id(mapping.sales_dataset_id, "mapping.sales_dataset_id"),
            review_product_id=_required_id(mapping.review_product_id, "mapping.review_product_id"),
            review_dataset_id=_required_id(mapping.review_dataset_id, "mapping.review_dataset_id"),
            validated_at=mapping.validated_at,
        )

    normalized_forecast = SavedForecastSnapshot(
        frequency=normalized_frequency,
        points=normalized_points,
        selected_model=_optional_text(forecast.selected_model),
        model_used=_optional_text(forecast.model_used),
        strategy=forecast.strategy,
        fallback_used=forecast.fallback_used,
        evaluation=forecast.evaluation,
        confidence=forecast.confidence,
        growth=forecast.growth,
        growth_display=forecast.growth_display,
        summary_average=forecast.summary_average,
        summary_minimum=forecast.summary_minimum,
        summary_maximum=forecast.summary_maximum,
    )
    normalized_product = ProductIdentity(
        owner_user_id=_required_id(product.owner_user_id, "owner_user_id"),
        sales_product_id=_required_id(product.sales_product_id, "sales_product_id"),
        sales_dataset_id=_required_id(product.sales_dataset_id, "sales_dataset_id"),
        name=_text(product.name),
    )
    if sales_source_projection is not None and tuple(sales_records):
        raise ValueError("provide Sales records or consumed Sales projection, not both")
    sales_fingerprint = (
        build_sales_projection_fingerprint(sales_source_projection)
        if sales_source_projection is not None
        else build_sales_source_fingerprint(sales_records)
    )
    if review is not None:
        review = ReviewIdentity(
            review_product_id=_required_id(review.review_product_id, "review_product_id"),
            review_dataset_id=_required_id(review.review_dataset_id, "review_dataset_id"),
            observations=review.observations,
            llm_eligible=review.llm_eligible,
            top_keyword=_optional_text(review.top_keyword),
            top_category=_optional_text(review.top_category),
            positive_percentage=review.positive_percentage,
            negative_percentage=review.negative_percentage,
            neutral_percentage=review.neutral_percentage,
            total_reviews=review.total_reviews,
            sentiment_available=review.sentiment_available,
            sentiment_trend=review.sentiment_trend,
        )
        if review.total_reviews is not None and (
            isinstance(review.total_reviews, bool)
            or not isinstance(review.total_reviews, int)
            or review.total_reviews < 0
        ):
            raise ValueError("Review total must not be negative")
        if review.sentiment_available is not None and not isinstance(review.sentiment_available, bool):
            raise ValueError("Review sentiment availability must be boolean")
    return InsightGenerationSnapshot(
        product=normalized_product,
        frequency=normalized_frequency,
        scope=normalized_scope,
        sales_source_fingerprint=sales_fingerprint,
        forecast=normalized_forecast,
        versions=versions,
        llm_configuration=llm_configuration,
        mapping=normalized_mapping,
        review=review,
        informational_metadata=informational_metadata,
    )


def snapshot_payload(snapshot: InsightGenerationSnapshot) -> dict[str, Any]:
    """Return only material, versioned inputs; informational metadata is omitted."""
    payload: dict[str, Any] = {
        "identity_version": 1,
        "owner_user_id": snapshot.product.owner_user_id,
        "sales_product_id": snapshot.product.sales_product_id,
        "sales_dataset_id": snapshot.product.sales_dataset_id,
        "product_name": snapshot.product.name,
        "frequency": snapshot.frequency,
        "scope": snapshot.scope,
        "sales_source_fingerprint": snapshot.sales_source_fingerprint,
        "forecast": snapshot.forecast,
        "versions": {
            "aggregation": snapshot.versions.aggregation,
            "rules": snapshot.versions.rules,
            "output_contract": snapshot.versions.output_contract,
        },
    }
    if snapshot.mapping is not None and snapshot.review is not None:
        payload["mapping"] = {
            "product_mapping_id": snapshot.mapping.product_mapping_id,
            "version": snapshot.mapping.version,
            "status": snapshot.mapping.status,
            "owner_user_id": snapshot.mapping.owner_user_id,
            "sales_product_id": snapshot.mapping.sales_product_id,
            "sales_dataset_id": snapshot.mapping.sales_dataset_id,
            "review_product_id": snapshot.mapping.review_product_id,
            "review_dataset_id": snapshot.mapping.review_dataset_id,
        }
        review_observations = [
            {"review_date": row.review_date, "sentiment": row.sentiment}
            for row in snapshot.review.observations
        ]
        # Row UUIDs only provide deterministic extraction ordering; they do not
        # affect aggregation/rules, so hash the semantic multiset without IDs.
        review_observations.sort(key=canonical_serialize)
        payload["review"] = {
            "review_product_id": snapshot.review.review_product_id,
            "review_dataset_id": snapshot.review.review_dataset_id,
            "observations": review_observations,
            "llm_eligible": snapshot.review.llm_eligible,
            "top_keyword": snapshot.review.top_keyword,
            "top_category": snapshot.review.top_category,
            "positive_percentage": snapshot.review.positive_percentage,
            "negative_percentage": snapshot.review.negative_percentage,
            "neutral_percentage": snapshot.review.neutral_percentage,
            "total_reviews": snapshot.review.total_reviews,
            "sentiment_available": snapshot.review.sentiment_available,
            "sentiment_trend": snapshot.review.sentiment_trend,
        }
        if snapshot.review.llm_eligible:
            payload["versions"]["prompt"] = snapshot.versions.prompt
            payload["versions"]["llm_policy"] = snapshot.versions.llm_policy
            payload["llm_configuration"] = snapshot.llm_configuration
    return payload


def build_generation_key(snapshot: InsightGenerationSnapshot) -> str:
    digest = hashlib.sha256(canonical_serialize(snapshot_payload(snapshot))).hexdigest()
    return f"{GENERATION_KEY_PREFIX}{digest}"
