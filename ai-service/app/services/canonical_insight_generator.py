from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime
from typing import Any, Callable

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.services.aggregation_service import aggregate_product_metrics, calculate_sentiment_trend
from app.services.forecasting_v2.saved_forecast_context import load_saved_forecast_context
from app.services.health_score_service import calculate_health_score, get_health_label
from app.services.insight_availability import health_score_context, sentiment_snapshot, valid_growth_value
from app.services.insight_generation_identity import (
    ForecastConfidence,
    ForecastEvaluation,
    ForecastPoint,
    GENERATION_KEY_PREFIX,
    LlmReviewSample,
    MappingIdentity,
    ReviewIdentity,
    SavedForecastSnapshot,
    build_generation_key,
    build_insight_generation_snapshot,
    canonical_serialize,
    llm_eligibility_from_sample,
)
from app.services.insight_generation_versions import CURRENT_LLM_CONFIGURATION, CURRENT_PIPELINE_VERSIONS
from app.services.insight_engine import generate_executive_summary, generate_structured_insights
from app.services.keyword_service import NEGATIVE_STANDALONE
from app.services.llm_service import safe_generate
from app.services.product_mapping_service import (
    ProductMappingResolution,
    insight_scope_for_mapping_resolution,
    resolve_validated_product_mapping,
)
from app.services.prompt_builder import build_prompt


class CanonicalInsightError(RuntimeError):
    def __init__(self, code: str, message: str, status_code: int):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


@dataclass(frozen=True)
class InsightGenerationInput:
    sales_product_id: str
    frequency: str
    scope: str
    owner_user_id: str
    product_mapping_id: str | None = None


@dataclass(frozen=True)
class InsightGenerationResult:
    response: dict[str, Any]
    insight_id: str
    product_name: str
    owner_user_id: str
    risk_level: str
    scope: str
    frequency: str
    generation_key: str
    active_context: dict[str, str | None]
    generation_metadata: dict[str, Any]


@dataclass
class InsightGeneratorDependencies:
    load_forecast_context: Callable = load_saved_forecast_context
    resolve_mapping: Callable = resolve_validated_product_mapping
    aggregate: Callable = aggregate_product_metrics
    sentiment_trend: Callable = calculate_sentiment_trend
    calculate_health: Callable = calculate_health_score
    health_label: Callable = get_health_label
    sentiment_snapshot: Callable = sentiment_snapshot
    valid_growth: Callable = valid_growth_value
    structured_insights: Callable = generate_structured_insights
    executive_summary: Callable = generate_executive_summary
    build_prompt: Callable = build_prompt
    safe_generate: Callable = safe_generate
    repository: Any = None


@dataclass(frozen=True)
class InsightPersistenceResult:
    insight_id: str
    reused: bool
    persisted_record: dict[str, Any]


class SqlAlchemyInsightRepository:
    """The single atomic lifecycle and persistence boundary for Insight rows."""

    insert_sql = text("""
        INSERT INTO "Insight" (
            id, "generationKey", "productId", scope, "productMappingId", "mappingVersion",
            "mappingValidatedAt", "mappingReviewProductId", "mappingSalesProductId",
            "isActive", "isStale", summary, "executiveSummary", insights, recommendations,
            "sentimentScore", "sentimentAvailable", "dominantIssue", "demandTrend", "demandGrowthPct",
            "riskLevel", "healthScore", "llmUsed", "llmModel", "confidence",
            "confidenceLabel", "confidenceMessage", "confidenceColor", "freq",
            "modelVersion", "createdAt", "updatedAt"
        ) VALUES (
            :id, :generation_key, :product_id, CAST(:scope AS "InsightScope"), :product_mapping_id, :mapping_version,
            :mapping_validated_at, :mapping_review_product_id, :mapping_sales_product_id,
            TRUE, FALSE, :summary, :executive_summary, :insights, :recommendations,
            :sentiment, :sentiment_available, :issue, :trend, :growth, :risk, :health_score,
            :llm_used, :model, :confidence, :confidence_label, :confidence_message,
            :confidence_color, CAST(:freq AS text), :model_version, :created_at, :updated_at
        )
    """)

    outbox_insert_sql = text('''
        INSERT INTO "NotificationOutbox" (
            id, "eventKey", "insightId", "eventType", "ownerUserId", payload, "updatedAt"
        ) VALUES (
            :id, :event_key, :insight_id,
            CAST(:event_type AS "NotificationOutboxEventType"),
            :owner_user_id, CAST(:payload AS jsonb), CURRENT_TIMESTAMP
        )
        ON CONFLICT DO NOTHING
    ''')

    generation_row_sql = text('''
        SELECT id, "generationKey" AS generation_key, "productId" AS product_id,
               scope::text AS scope, "productMappingId" AS product_mapping_id,
               "mappingVersion" AS mapping_version,
               "mappingValidatedAt" AS mapping_validated_at,
               "mappingReviewProductId" AS mapping_review_product_id,
               "mappingSalesProductId" AS mapping_sales_product_id,
               "freq"::text AS freq, "isActive" AS is_active, "isStale" AS is_stale,
               summary, "executiveSummary" AS executive_summary, insights, recommendations,
               "sentimentScore" AS sentiment, "sentimentAvailable" AS sentiment_available,
               "dominantIssue" AS issue,
               "demandTrend" AS trend, "demandGrowthPct" AS growth,
               "riskLevel" AS risk, "healthScore" AS health_score,
               "llmUsed" AS llm_used, "llmModel" AS model, confidence,
               "confidenceLabel" AS confidence_label,
               "confidenceMessage" AS confidence_message,
               "confidenceColor" AS confidence_color,
               "modelVersion" AS model_version
        FROM "Insight" WHERE "generationKey"=:generation_key FOR UPDATE
    ''')

    context_lock_sql = text("SELECT pg_advisory_xact_lock(:lock_key)")

    def _context_lock_key(self, active_context: dict[str, str | None]) -> int:
        digest = hashlib.sha256(canonical_serialize(active_context)).digest()[:8]
        return int.from_bytes(digest, byteorder="big", signed=True)

    def _validate_candidate(self, record, active_context, snapshot) -> None:
        expected_context = {
            "product_id": snapshot.product.sales_product_id,
            "frequency": snapshot.frequency,
            "scope": snapshot.scope,
            "product_mapping_id": snapshot.mapping.product_mapping_id if snapshot.mapping else None,
        }
        if active_context != expected_context:
            raise CanonicalInsightError("ACTIVE_CONTEXT_MISMATCH", "Active context tidak cocok dengan generation identity", 409)
        if record.get("generation_key") != build_generation_key(snapshot):
            raise CanonicalInsightError("GENERATION_IDENTITY_MISMATCH", "Generation key tidak cocok dengan snapshot", 409)
        if (
            record.get("product_id") != expected_context["product_id"]
            or record.get("scope") != expected_context["scope"]
            or record.get("freq") != expected_context["frequency"]
            or record.get("product_mapping_id") != expected_context["product_mapping_id"]
        ):
            raise CanonicalInsightError("PERSISTENCE_CONTEXT_MISMATCH", "Kandidat Insight tidak cocok dengan active context", 409)
        expected_mapping = snapshot.mapping
        expected_provenance = (
            expected_mapping.version if expected_mapping else None,
            expected_mapping.validated_at if expected_mapping else None,
            expected_mapping.review_product_id if expected_mapping else None,
            expected_mapping.sales_product_id if expected_mapping else None,
        )
        candidate_provenance = (
            record.get("mapping_version"), record.get("mapping_validated_at"),
            record.get("mapping_review_product_id"), record.get("mapping_sales_product_id"),
        )
        if candidate_provenance != expected_provenance:
            raise CanonicalInsightError("MAPPING_PROVENANCE_MISMATCH", "Provenance kandidat tidak cocok dengan snapshot", 409)

    def _row_matches_context(self, row, active_context, snapshot) -> bool:
        row_context = {
            "product_id": row["product_id"], "frequency": row["freq"],
            "scope": row["scope"], "product_mapping_id": row["product_mapping_id"],
        }
        mapping = snapshot.mapping
        expected_provenance = (
            mapping.version if mapping else None,
            mapping.validated_at if mapping else None,
            mapping.review_product_id if mapping else None,
            mapping.sales_product_id if mapping else None,
        )
        row_provenance = (
            row["mapping_version"], row["mapping_validated_at"],
            row["mapping_review_product_id"], row["mapping_sales_product_id"],
        )
        return row_context == active_context and row_provenance == expected_provenance

    def _lock_and_validate_product(self, db, snapshot) -> None:
        row = db.execute(text('''
            SELECT p.id, p.name, p."userId", p."datasetId", d.type::text,
                   d."ownerUserId", d.status::text
            FROM "Product" p
            JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
            WHERE p.id=:product_id AND p."userId"=:owner_user_id
            FOR UPDATE OF p, d
        '''), {
            "product_id": snapshot.product.sales_product_id,
            "owner_user_id": snapshot.product.owner_user_id,
        }).fetchone()
        if not row:
            raise CanonicalInsightError("PRODUCT_NOT_FOUND", "Sales Product tidak ditemukan saat persistensi", 404)
        if (
            row[0] != snapshot.product.sales_product_id
            or row[1] != snapshot.product.name
            or row[2] != snapshot.product.owner_user_id
            or row[3] != snapshot.product.sales_dataset_id
            or row[4] != "SALES"
            or row[5] != snapshot.product.owner_user_id
            or row[6] != "PROCESSED"
        ):
            raise CanonicalInsightError("GENERATION_INPUT_CHANGED", "Kepemilikan, identitas, atau status Dataset berubah selama generasi", 409)

    def _lock_and_validate_mapping(self, db, snapshot) -> None:
        mapping = snapshot.mapping
        if snapshot.scope == "SALES_ONLY":
            if mapping is not None:
                raise CanonicalInsightError("MAPPING_SCOPE_CONFLICT", "SALES_ONLY tidak boleh membawa mapping", 409)
            return
        if snapshot.scope != "MAPPED_COMBINED" or mapping is None:
            raise CanonicalInsightError("MAPPING_CONTEXT_REQUIRED", "MAPPED_COMBINED memerlukan mapping tervalidasi", 409)
        row = db.execute(text('''
            SELECT m.id, m."ownerUserId", m."reviewProductId", m."salesProductId",
                   m."reviewDatasetId", m."salesDatasetId", m.version,
                   m."lastValidatedAt", m.status::text, m."lastValidatedByUserId",
                   rp."userId", rp."datasetId", rd."ownerUserId", rd.type::text, rd.status::text,
                   sp."userId", sp."datasetId", sd."ownerUserId", sd.type::text, sd.status::text
            FROM "ProductMapping" m
            JOIN "Product" rp ON rp.id=m."reviewProductId"
            JOIN "Dataset" rd ON rd.id=rp."datasetId"
            JOIN "Product" sp ON sp.id=m."salesProductId"
            JOIN "Dataset" sd ON sd.id=sp."datasetId"
            WHERE m.id=:mapping_id
            FOR UPDATE OF m, rp, rd
        '''), {"mapping_id": mapping.product_mapping_id}).fetchone()
        expected = (
            mapping.product_mapping_id, mapping.owner_user_id, mapping.review_product_id,
            mapping.sales_product_id, mapping.review_dataset_id, mapping.sales_dataset_id,
            mapping.version, mapping.validated_at, "VALIDATED",
        )
        actual = tuple(row[:9]) if row else None
        if (
            actual != expected
            or row[9] is None
            or row[10] != mapping.owner_user_id
            or row[11] != mapping.review_dataset_id
            or row[12] != mapping.owner_user_id
            or row[13] != "REVIEW"
            or row[14] != "PROCESSED"
            or row[15] != mapping.owner_user_id
            or row[16] != mapping.sales_dataset_id
            or row[17] != mapping.owner_user_id
            or row[18] != "SALES"
            or row[19] != "PROCESSED"
        ):
            raise CanonicalInsightError("MAPPING_NOT_VALID", "ProductMapping berubah atau tidak lagi tervalidasi", 409)

    def _lock_fingerprint_inputs(self, db, snapshot):
        """Freeze rows consumed by the refreshed fingerprint through commit."""
        params = {"product_id": snapshot.product.sales_product_id, "frequency": snapshot.frequency}
        db.execute(text('SELECT id FROM "Sales" WHERE "productId"=:product_id FOR SHARE'), params).fetchall()
        db.execute(text('''
            SELECT id FROM "Prediction"
            WHERE "productId"=:product_id AND freq=CAST(:frequency AS "ForecastFrequency")
            FOR SHARE
        '''), params).fetchall()
        db.execute(text('''
            SELECT id FROM "ForecastModelSelection"
            WHERE "productId"=:product_id AND frequency=:frequency
            FOR SHARE
        '''), params).fetchall()
        if snapshot.mapping is not None:
            review_params = {"product_id": snapshot.mapping.review_product_id}
            db.execute(text('SELECT id FROM "Review" WHERE "productId"=:product_id FOR SHARE'), review_params).fetchall()
            db.execute(text('SELECT id FROM "KeywordSummary" WHERE "productId"=:product_id FOR SHARE'), review_params).fetchall()

    def _deactivate_context(self, db, active_context, *, except_id=None):
        mapping_clause = '"productMappingId"=:mapping_id' if active_context["product_mapping_id"] else '"productMappingId" IS NULL'
        except_clause = 'AND id<>:except_id' if except_id else ""
        params = {
            "product_id": active_context["product_id"],
            "scope": active_context["scope"],
            "frequency": active_context["frequency"],
            "mapping_id": active_context["product_mapping_id"],
            "now": datetime.now(),
        }
        if except_id:
            params["except_id"] = except_id
        db.execute(text(f'''
            UPDATE "Insight"
            SET "isActive"=FALSE, "isStale"=TRUE, "staleAt"=:now,
                "staleReason"='superseded by a newer generation', "updatedAt"=:now
            WHERE "productId"=:product_id
              AND scope=CAST(:scope AS "InsightScope")
              AND freq IS NOT DISTINCT FROM CAST(:frequency AS text)
              AND {mapping_clause}
              AND "isActive" AND NOT "isStale" {except_clause}
        '''), params)

    def _persisted_record(self, record):
        return {
            "summary": record.get("summary"),
            "executive_summary": record.get("executive_summary"),
            "insights": json.loads(record["insights"]) if isinstance(record.get("insights"), str) else record.get("insights"),
            "recommendations": json.loads(record["recommendations"]) if isinstance(record.get("recommendations"), str) else record.get("recommendations"),
            "sentiment": record.get("sentiment"), "issue": record.get("issue"),
            "sentiment_available": record.get("sentiment_available"),
            "trend": record.get("trend"), "growth": record.get("growth"),
            "risk": record.get("risk"), "health_score": record.get("health_score"),
            "llm_used": record.get("llm_used"), "model": record.get("model"),
            "confidence": record.get("confidence"), "confidence_label": record.get("confidence_label"),
            "confidence_message": record.get("confidence_message"), "confidence_color": record.get("confidence_color"),
            "model_version": record.get("model_version"), "freq": record.get("freq"),
        }

    def _row_record(self, row):
        return dict(row._mapping) if hasattr(row, "_mapping") else dict(zip(row.keys(), row))

    def _result(self, insight_id, reused, record):
        return InsightPersistenceResult(str(insight_id), reused, self._persisted_record(record))

    def _enqueue_notification_outbox(self, db, record, *, insight_id=None) -> None:
        """Append durable notification events in the current Insight transaction."""
        insight_id = str(insight_id or record["id"])
        product_name = record["product_name"]
        events = [
            (
                "INSIGHT_COMPLETED",
                "completion:v1",
                "Insight Baru Tersedia",
                f"Insight untuk produk '{product_name}' sudah siap.",
                "info",
            ),
        ]
        if record["risk"] == "high":
            events.append((
                "INSIGHT_HIGH_RISK",
                "high-risk:v1",
                "⚠️ Risiko Tinggi Terdeteksi",
                f"Produk '{product_name}' memerlukan perhatian segera.",
                "warning",
            ))

        for event_type, key_suffix, title, message, notification_type in events:
            payload = json.dumps({
                "contractVersion": 1,
                "title": title,
                "message": message,
                "type": notification_type,
            }, ensure_ascii=False, separators=(",", ":"))
            db.execute(self.outbox_insert_sql, {
                "id": str(uuid.uuid4()),
                "event_key": f"mf02:insight:{insight_id}:{key_suffix}",
                "insight_id": insight_id,
                "event_type": event_type,
                "owner_user_id": record["owner_user_id"],
                "payload": payload,
            })

    def _insert_insight_and_outbox(self, db, record) -> None:
        db.execute(self.insert_sql, record)
        self._enqueue_notification_outbox(db, record)

    def _load_generation_row(self, db, generation_key):
        return db.execute(self.generation_row_sql, {"generation_key": generation_key}).fetchone()

    def _run_lifecycle(self, db, record, active_context, snapshot, validate_fingerprint):
        self._validate_candidate(record, active_context, snapshot)
        db.execute(self.context_lock_sql, {"lock_key": self._context_lock_key(active_context)})
        self._lock_and_validate_product(db, snapshot)
        self._lock_and_validate_mapping(db, snapshot)
        self._lock_fingerprint_inputs(db, snapshot)
        current_snapshot = validate_fingerprint()
        if build_generation_key(current_snapshot) != record["generation_key"]:
            raise CanonicalInsightError("GENERATION_INPUT_CHANGED", "Fingerprint sumber berubah selama generasi Insight", 409)

        existing = self._load_generation_row(db, record["generation_key"])
        if existing:
            row = self._row_record(existing)
            if not self._row_matches_context(row, active_context, snapshot):
                raise CanonicalInsightError("GENERATION_KEY_CONTEXT_CONFLICT", "Generation key sudah terikat ke konteks berbeda", 409)
            if row["is_stale"]:
                raise CanonicalInsightError("GENERATION_STALE", "Generasi Insight yang sama sudah stale dan tidak dapat diaktifkan ulang", 409)
            if row["is_active"]:
                self._enqueue_notification_outbox(db, record, insight_id=row["id"])
                db.commit()
                return self._result(row["id"], True, row)
            self._deactivate_context(db, active_context, except_id=row["id"])
            db.execute(text('''
                UPDATE "Insight"
                SET "isActive"=TRUE, "isStale"=FALSE, "staleAt"=NULL,
                    "staleReason"=NULL, "updatedAt"=:now
                WHERE id=:id AND "generationKey"=:generation_key AND NOT "isStale"
            '''), {"now": datetime.now(), "id": row["id"], "generation_key": record["generation_key"]})
            self._enqueue_notification_outbox(db, record, insight_id=row["id"])
            db.commit()
            return self._result(row["id"], True, row)

        self._deactivate_context(db, active_context)
        self._insert_insight_and_outbox(db, record)
        db.commit()
        return self._result(record["id"], False, record)

    def _reuse_conflict_winner(self, db, record, active_context, snapshot, validate_fingerprint):
        db.execute(self.context_lock_sql, {"lock_key": self._context_lock_key(active_context)})
        self._lock_and_validate_product(db, snapshot)
        self._lock_and_validate_mapping(db, snapshot)
        self._lock_fingerprint_inputs(db, snapshot)
        current_snapshot = validate_fingerprint()
        if build_generation_key(current_snapshot) != record["generation_key"]:
            raise CanonicalInsightError("GENERATION_INPUT_CHANGED", "Fingerprint sumber berubah saat konflik persistensi", 409)
        row = self._load_generation_row(db, record["generation_key"])
        if not row:
            return None
        row = self._row_record(row)
        if not self._row_matches_context(row, active_context, snapshot) or not row["is_active"] or row["is_stale"]:
            raise CanonicalInsightError("GENERATION_CONFLICT", "Pemenang konflik tidak valid untuk active context", 409)
        self._enqueue_notification_outbox(db, record, insight_id=row["id"])
        db.commit()
        return self._result(row["id"], True, row)

    def persist_lifecycle(self, db, record, *, active_context, generation_snapshot, validate_fingerprint):
        try:
            return self._run_lifecycle(db, record, active_context, generation_snapshot, validate_fingerprint)
        except IntegrityError as exc:
            db.rollback()
            try:
                winner = self._reuse_conflict_winner(db, record, active_context, generation_snapshot, validate_fingerprint)
                if winner is not None:
                    return winner
            except Exception:
                db.rollback()
                raise
            db.rollback()
            raise exc
        except Exception:
            db.rollback()
            raise

    def get_sales_product(self, db, product_id: str, owner_user_id: str):
        return db.execute(
            text('''
            SELECT p.id, p.name, p."userId", d.type,
                       p."datasetId" AS "datasetId",
                       d.id AS "joinedDatasetId",
                       d."ownerUserId" AS "datasetOwnerUserId",
                       d.status::text AS "datasetStatus"
                FROM "Product" p
                JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
                WHERE p.id=:product_id AND p."userId"=:owner_user_id
                  AND d."ownerUserId"=:owner_user_id
            '''),
            {"product_id": product_id, "owner_user_id": owner_user_id},
        ).fetchone()

    def selected_mapping_exists(self, db, product_id: str, owner_user_id: str, mapping_id: str) -> bool:
        return db.execute(
            text('''
                SELECT id FROM "ProductMapping"
                WHERE id=:mapping_id AND "ownerUserId"=:owner_user_id AND "salesProductId"=:sales_product_id
            '''),
            {"mapping_id": mapping_id, "owner_user_id": owner_user_id, "sales_product_id": product_id},
        ).fetchone() is not None

    def should_call_llm(self, db, review_product_id: str | None) -> bool:
        if not review_product_id:
            return False
        total = db.execute(text('''
            SELECT COUNT(*) FROM "Review"
            WHERE "productId"=:review_product_id AND sentiment IN ('negative','neutral')
        '''), {"review_product_id": review_product_id}).scalar() or 0
        samples = db.execute(text('''
            SELECT id, "reviewDate", "reviewText" FROM "Review"
            WHERE "productId"=:review_product_id AND sentiment IN ('negative','neutral')
            ORDER BY "reviewDate" DESC, id DESC LIMIT 10
        '''), {"review_product_id": review_product_id}).fetchall()
        return llm_eligibility_from_sample(
            total,
            (
                LlmReviewSample(str(row[0]), row[1], row[2])
                for row in samples
            ),
            NEGATIVE_STANDALONE,
        )

def _dependencies(value: InsightGeneratorDependencies | None) -> InsightGeneratorDependencies:
    deps = value or InsightGeneratorDependencies()
    if deps.repository is None:
        deps.repository = SqlAlchemyInsightRepository()
    return deps


def _identity_forecast_snapshot(context: dict[str, Any], frequency: str) -> SavedForecastSnapshot:
    summary = context.get("forecast_summary") or {}
    validation = context.get("validation") or {}
    confidence = context.get("confidence") or {}
    points = context.get("forecast")
    if not isinstance(points, list) or not points:
        raise ValueError("saved forecast context has no forecast points")
    return SavedForecastSnapshot(
        frequency=frequency,
        points=tuple(
            ForecastPoint(
                prediction_date=point["date"],
                predicted_sales=point["predicted_sales"],
                model_version=point.get("model_version"),
            )
            for point in points
        ),
        selected_model=context.get("model_selected"),
        model_used=context.get("model_used"),
        strategy=context.get("strategy") or "unavailable",
        fallback_used=bool(context.get("fallback_used", True)),
        evaluation=ForecastEvaluation(
            status=context.get("evaluation_status") or "unavailable",
            version=context.get("evaluation_version"),
            mae=validation.get("mae"),
            rmse=validation.get("rmse"),
            wape=validation.get("wape"),
            n_predictions=int(validation.get("n_predictions") or 0),
        ),
        confidence=ForecastConfidence(
            score=confidence.get("score"),
            status=confidence.get("status") or "unavailable",
            reason=confidence.get("reason"),
            label=confidence.get("label") or "Belum tersedia",
            message=confidence.get("message") or "Confidence belum tersedia.",
            color=confidence.get("color") or "gray",
        ),
        growth=context["growth"],
        growth_display=context.get("growth_display") or "stabil",
        summary_average=summary["avg"],
        summary_minimum=summary["min"],
        summary_maximum=summary["max"],
    )


def _build_identity_snapshot(
    *, product, request, mapping, forecast, data, growth, trend, should_use_llm, sentiment_trend,
):
    mapping_identity = (
        MappingIdentity(
            product_mapping_id=mapping.mapping_id,
            version=mapping.version,
            status="VALIDATED",
            owner_user_id=mapping.owner_user_id,
            sales_product_id=mapping.sales_product_id,
            sales_dataset_id=mapping.sales_dataset_id,
            review_product_id=mapping.review_product_id,
            review_dataset_id=mapping.review_dataset_id,
            validated_at=mapping.validated_at,
        )
        if mapping is not None else None
    )
    review_identity = (
        ReviewIdentity(
            review_product_id=mapping.review_product_id,
            review_dataset_id=mapping.review_dataset_id,
            observations=(),
            llm_eligible=should_use_llm,
            top_keyword=data.get("top_keyword"),
            top_category=data.get("top_category"),
            positive_percentage=data.get("positive_percentage"),
            negative_percentage=data.get("negative_percentage"),
            neutral_percentage=data.get("neutral_percentage"),
            total_reviews=data.get("total_reviews"),
            sentiment_available=data.get("sentiment_available"),
            sentiment_trend=sentiment_trend,
        )
        if mapping is not None else None
    )
    return build_insight_generation_snapshot(
        product_row=product,
        expected_owner_user_id=request.owner_user_id,
        frequency=request.frequency,
        scope=request.scope,
        sales_records=(),
        sales_source_projection={"growth_percentage": growth, "forecast_trend": trend},
        forecast=_identity_forecast_snapshot(forecast, request.frequency),
        versions=CURRENT_PIPELINE_VERSIONS,
        llm_configuration=CURRENT_LLM_CONFIGURATION,
        mapping=mapping_identity,
        review=review_identity,
    )


def resolve_adapter_mapping_context(
    db,
    sales_product_id: str,
    owner_user_id: str,
    scope: str | None,
    product_mapping_id: str | None,
    *,
    resolver: Callable = resolve_validated_product_mapping,
) -> tuple[str, str | None]:
    """Resolve legacy/CLI implicit context once, then return explicit input values.

    Explicit SALES_ONLY never queries mappings. An implicit request preserves the
    established behavior of choosing a sole mapping, but refuses ambiguity.
    """
    if scope not in {None, "SALES_ONLY", "MAPPED_COMBINED"}:
        raise CanonicalInsightError("INVALID_SCOPE", "scope tidak didukung", 400)
    if product_mapping_id is not None and (not isinstance(product_mapping_id, str) or not product_mapping_id.strip()):
        raise CanonicalInsightError("INVALID_MAPPING_ID", "productMappingId tidak valid", 400)
    product_mapping_id = product_mapping_id.strip() if product_mapping_id else None
    if scope == "SALES_ONLY":
        if product_mapping_id:
            raise CanonicalInsightError("MAPPING_SCOPE_CONFLICT", "SALES_ONLY tidak menerima productMappingId", 400)
        return "SALES_ONLY", None
    if scope == "MAPPED_COMBINED" and not product_mapping_id:
        raise CanonicalInsightError("MAPPING_CONTEXT_REQUIRED", "MAPPED_COMBINED memerlukan productMappingId", 400)
    if product_mapping_id:
        return "MAPPED_COMBINED", product_mapping_id

    try:
        resolution = resolver(db, sales_product_id, owner_user_id)
    except Exception as exc:
        db.rollback()
        raise CanonicalInsightError("MAPPING_UNAVAILABLE", "ProductMapping tidak dapat diverifikasi", 503) from exc
    if resolution.status == "AMBIGUOUS":
        db.rollback()
        raise CanonicalInsightError("AMBIGUOUS_MAPPING", "Pilih ProductMapping secara eksplisit", 409)
    if resolution.status == "RESOLVED" and resolution.mapping is not None:
        return "MAPPED_COMBINED", resolution.mapping.mapping_id
    if resolution.status == "NOT_FOUND" and resolution.mapping is None:
        return "SALES_ONLY", None
    raise CanonicalInsightError("MAPPING_UNAVAILABLE", "Status ProductMapping tidak dapat dipastikan", 503)


def generate_canonical_insight(
    db,
    request: InsightGenerationInput,
    *,
    dependencies: InsightGeneratorDependencies | None = None,
) -> InsightGenerationResult:
    deps = _dependencies(dependencies)
    if not isinstance(request.sales_product_id, str) or not request.sales_product_id.strip():
        raise CanonicalInsightError("INVALID_PRODUCT_ID", "sales_product_id tidak valid", 400)
    if not isinstance(request.owner_user_id, str) or not request.owner_user_id.strip():
        raise CanonicalInsightError("INVALID_OWNER", "owner/user context tidak valid", 400)
    if request.frequency not in {"D", "W"}:
        raise CanonicalInsightError("INVALID_FREQUENCY", "frequency harus D atau W", 400)
    if request.scope not in {"SALES_ONLY", "MAPPED_COMBINED"}:
        raise CanonicalInsightError("INVALID_SCOPE", "scope tidak didukung", 400)
    if request.scope == "MAPPED_COMBINED" and not request.product_mapping_id:
        raise CanonicalInsightError("MAPPING_CONTEXT_REQUIRED", "MAPPED_COMBINED memerlukan productMappingId", 400)
    if request.scope == "SALES_ONLY" and request.product_mapping_id:
        raise CanonicalInsightError("MAPPING_SCOPE_CONFLICT", "SALES_ONLY tidak menerima productMappingId", 400)

    product = deps.repository.get_sales_product(db, request.sales_product_id, request.owner_user_id)
    if not product:
        raise CanonicalInsightError("PRODUCT_NOT_FOUND", "Sales Product tidak ditemukan", 404)
    if product[0] != request.sales_product_id:
        raise CanonicalInsightError("PRODUCT_CONTEXT_MISMATCH", "Product/Dataset row tidak cocok dengan Product yang diminta", 409)
    if product[2] != request.owner_user_id:
        raise CanonicalInsightError("PRODUCT_OWNERSHIP_MISMATCH", "Sales Product bukan milik owner context", 404)
    if product[3] != "SALES":
        raise CanonicalInsightError("SALES_PRODUCT_REQUIRED", "Insight demand memerlukan Product dari Dataset SALES", 422)
    if len(product) < 8 or product[7] != "PROCESSED":
        raise CanonicalInsightError("SALES_DATASET_NOT_READY", "Dataset SALES harus berstatus PROCESSED", 409)
    product_name = product[1]

    mapping = None
    if request.scope == "MAPPED_COMBINED":
        try:
            resolution = deps.resolve_mapping(
                db,
                request.sales_product_id,
                request.owner_user_id,
                product_mapping_id=request.product_mapping_id,
            )
        except Exception as exc:
            db.rollback()
            raise CanonicalInsightError("MAPPING_UNAVAILABLE", "ProductMapping tidak dapat diverifikasi", 503) from exc
        if resolution.status == "AMBIGUOUS":
            db.rollback()
            raise CanonicalInsightError("AMBIGUOUS_MAPPING", "Pilih ProductMapping secara eksplisit", 409)
        if resolution.status == "NOT_FOUND":
            try:
                exists = deps.repository.selected_mapping_exists(
                    db, request.sales_product_id, request.owner_user_id, request.product_mapping_id,
                )
            except Exception as exc:
                db.rollback()
                raise CanonicalInsightError("MAPPING_UNAVAILABLE", "ProductMapping tidak dapat diverifikasi", 503) from exc
            db.rollback()
            if exists:
                raise CanonicalInsightError("MAPPING_NOT_VALID", "ProductMapping sudah tidak valid", 409)
            raise CanonicalInsightError("MAPPING_NOT_FOUND", "ProductMapping tidak ditemukan untuk produk ini", 404)
        if resolution.status != "RESOLVED" or resolution.mapping is None:
            raise CanonicalInsightError("MAPPING_UNAVAILABLE", "Status ProductMapping tidak dapat dipastikan", 503)
        mapping = resolution.mapping

    try:
        forecast = deps.load_forecast_context(db, request.sales_product_id, request.frequency)
    except ValueError as exc:
        raise CanonicalInsightError("INVALID_FREQUENCY", str(exc), 400) from exc
    except LookupError as exc:
        raise CanonicalInsightError("FORECAST_UNAVAILABLE", str(exc), 409) from exc
    if not isinstance(forecast, dict) or forecast.get("product_id") != request.sales_product_id:
        raise CanonicalInsightError("FORECAST_CONTEXT_MISMATCH", "Saved forecast tidak cocok dengan Product", 409)
    if forecast.get("freq") != request.frequency or forecast.get("status") != "success":
        raise CanonicalInsightError("FORECAST_CONTEXT_MISMATCH", "Saved forecast tidak cocok dengan frequency atau status", 409)

    review_product_id = mapping.review_product_id if mapping else None
    data = deps.aggregate(
        product_id=request.sales_product_id,
        db=db,
        scope=request.scope,
        review_product_id=review_product_id,
        frequency=request.frequency,
        forecast_context=forecast,
    )
    sentiment = deps.sentiment_snapshot(data)
    sentiment_available = sentiment["available"]
    positive, negative, neutral = sentiment["positive"], sentiment["negative"], sentiment["neutral"]
    growth = deps.valid_growth(data.get("growth_percentage"))
    growth_display = forecast.get("growth_display", "stabil") if growth is not None else "belum tersedia"
    keyword, category = data.get("top_keyword"), data.get("top_category")
    trend = data.get("forecast_trend") or "unavailable"
    health = health_score_context(sentiment, growth, deps.calculate_health, deps.health_label)

    include_category = bool(mapping and category)
    findings, recommendations, raw_sentences = deps.structured_insights(
        product_id=request.sales_product_id,
        positive=positive,
        negative=negative,
        neutral=neutral,
        keyword=keyword or "",
        category=category or "",
        growth=growth,
        trend=trend,
        product_name=product_name,
        sentiment_available=sentiment_available,
        include_category=include_category,
    )
    if not sentiment_available:
        findings = [item for item in findings if item["title"].startswith("Permintaan Produk") or (include_category and item["title"].startswith("Keluhan Utama"))]
        recommendations = recommendations if include_category else recommendations[:1]
        raw_sentences = [item["description"] for item in findings]
    elif not include_category:
        findings = [item for item in findings if not item["title"].startswith("Keluhan Utama")]
        recommendations = recommendations[:1]
        raw_sentences = raw_sentences[:2]

    dominant_issue = category if include_category else "unavailable"
    if sentiment_available:
        executive = deps.executive_summary(
            product_id=request.sales_product_id,
            product_name=product_name,
            positive=positive,
            negative=negative,
            trend=trend,
            risk_level=health["risk_level"],
            dominant_issue=category or "lainnya",
            growth=growth,
        )
    else:
        executive = " ".join(raw_sentences)
    rule_summary = " ".join(raw_sentences[:3])

    should_use_llm = False
    if sentiment_available and review_product_id:
        should_use_llm = deps.repository.should_call_llm(db, review_product_id)
    if should_use_llm:
        prompt = deps.build_prompt(
            raw_sentences=raw_sentences,
            top_recommendation=recommendations[0] if recommendations else "",
            growth_display=growth_display,
        )
        try:
            summary = deps.safe_generate(prompt=prompt, fallback_text=rule_summary, rule_text=rule_summary)
        except Exception:
            # Keep the deterministic rule output even if the safety wrapper itself
            # fails while handling an LLM error (for example during console logging).
            summary = rule_summary
        llm_used = summary != rule_summary
    else:
        summary = rule_summary
        llm_used = False

    sentiment_trend = deps.sentiment_trend(request.sales_product_id, db, review_product_id)

    try:
        generation_snapshot = _build_identity_snapshot(
            product=product,
            request=request,
            mapping=mapping,
            forecast=forecast,
            data=data,
            growth=growth,
            trend=trend,
            should_use_llm=should_use_llm,
            sentiment_trend=sentiment_trend,
        )
        generation_key = build_generation_key(generation_snapshot)
    except Exception as exc:
        raise CanonicalInsightError(
            "GENERATION_IDENTITY_FAILED",
            "Konteks generasi Insight tidak dapat diverifikasi",
            500,
        ) from exc

    def validate_current_fingerprint():
        try:
            current_product = deps.repository.get_sales_product(db, request.sales_product_id, request.owner_user_id)
            if (
                not current_product
                or current_product[0] != request.sales_product_id
                or current_product[2] != request.owner_user_id
                or current_product[3] != "SALES"
                or len(current_product) < 8
                or current_product[7] != "PROCESSED"
            ):
                raise CanonicalInsightError("GENERATION_INPUT_CHANGED", "Product atau Dataset berubah/tidak siap selama generasi Insight", 409)
            current_mapping = None
            if request.scope == "MAPPED_COMBINED":
                resolution = deps.resolve_mapping(
                    db, request.sales_product_id, request.owner_user_id,
                    product_mapping_id=request.product_mapping_id,
                )
                if resolution.status != "RESOLVED" or resolution.mapping is None:
                    raise CanonicalInsightError("MAPPING_NOT_VALID", "ProductMapping berubah selama generasi Insight", 409)
                current_mapping = resolution.mapping
            current_forecast = deps.load_forecast_context(db, request.sales_product_id, request.frequency)
            if (
                not isinstance(current_forecast, dict)
                or current_forecast.get("product_id") != request.sales_product_id
                or current_forecast.get("freq") != request.frequency
                or current_forecast.get("status") != "success"
            ):
                raise CanonicalInsightError("FORECAST_CONTEXT_MISMATCH", "Saved forecast berubah selama generasi Insight", 409)
            current_data = deps.aggregate(
                product_id=request.sales_product_id,
                db=db,
                scope=request.scope,
                review_product_id=current_mapping.review_product_id if current_mapping else None,
                frequency=request.frequency,
                forecast_context=current_forecast,
            )
            current_sentiment = deps.sentiment_snapshot(current_data)
            current_growth = deps.valid_growth(current_data.get("growth_percentage"))
            current_forecast_trend = current_data.get("forecast_trend") or "unavailable"
            current_should_use_llm = bool(
                current_sentiment["available"]
                and current_mapping
                and deps.repository.should_call_llm(db, current_mapping.review_product_id)
            )
            current_trend = deps.sentiment_trend(
                request.sales_product_id, db, current_mapping.review_product_id if current_mapping else None,
            )
            return _build_identity_snapshot(
                product=current_product,
                request=request,
                mapping=current_mapping,
                forecast=current_forecast,
                data=current_data,
                growth=current_growth,
                trend=current_forecast_trend,
                should_use_llm=current_should_use_llm,
                sentiment_trend=current_trend,
            )
        except CanonicalInsightError:
            raise
        except LookupError as exc:
            raise CanonicalInsightError("FORECAST_UNAVAILABLE", "Saved forecast tidak tersedia saat validasi persistensi", 409) from exc
        except Exception as exc:
            raise CanonicalInsightError("GENERATION_REVALIDATION_FAILED", "Input Insight gagal divalidasi ulang", 503) from exc

    active_context = {
        "product_id": generation_snapshot.product.sales_product_id,
        "frequency": generation_snapshot.frequency,
        "scope": generation_snapshot.scope,
        "product_mapping_id": generation_snapshot.mapping.product_mapping_id if generation_snapshot.mapping else None,
    }
    generation_metadata = {
        "identity_version": GENERATION_KEY_PREFIX[:-1],
        "pipeline_versions": asdict(CURRENT_PIPELINE_VERSIONS),
        "sales_source_fingerprint": generation_snapshot.sales_source_fingerprint,
        "sales_fingerprint_basis": "saved_forecast_aggregate_projection",
        "forecast_model": generation_snapshot.forecast.model_used,
        "mapping_version": generation_snapshot.mapping.version if generation_snapshot.mapping else None,
        "llm_configuration": asdict(CURRENT_LLM_CONFIGURATION) if should_use_llm else None,
    }

    insight_id = str(uuid.uuid4())
    now = datetime.now()
    confidence_data = forecast.get("confidence") or {}
    confidence_score = confidence_data.get("score")
    confidence_context = {
        "status": confidence_data.get("status", "unavailable"),
        "reason": confidence_data.get("reason"),
        "label": confidence_data.get("label", "Belum tersedia"),
        "message": confidence_data.get("message", "Confidence belum tersedia."),
        "color": confidence_data.get("color", "gray"),
    }
    record = {
        "id": insight_id,
        "generation_key": generation_key,
        "product_id": request.sales_product_id,
        "owner_user_id": request.owner_user_id,
        "product_name": product_name,
        "scope": request.scope,
        "product_mapping_id": mapping.mapping_id if mapping else None,
        "mapping_version": mapping.version if mapping else None,
        "mapping_validated_at": mapping.validated_at if mapping else None,
        "mapping_review_product_id": mapping.review_product_id if mapping else None,
        "mapping_sales_product_id": mapping.sales_product_id if mapping else None,
        "summary": summary,
        "executive_summary": executive,
        "insights": json.dumps(findings, ensure_ascii=False),
        "recommendations": json.dumps(recommendations, ensure_ascii=False),
        "sentiment": float(positive) if sentiment_available else 0,
        "sentiment_available": sentiment_available,
        "issue": dominant_issue,
        "trend": trend,
        "growth": float(growth) if growth is not None else 0.0,
        "risk": health["risk_level"],
        "health_score": float(health["score"]) if health["score"] is not None else 0,
        "llm_used": llm_used,
        "model": "qwen2.5" if llm_used else None,
        "confidence": float(confidence_score) if confidence_score is not None else None,
        "confidence_label": confidence_context["label"],
        "confidence_message": confidence_context["message"],
        "confidence_color": confidence_context["color"],
        "freq": request.frequency,
        "model_version": forecast.get("model_used") or "unavailable",
        "created_at": now,
        "updated_at": now,
    }
    persistence = deps.repository.persist_lifecycle(
        db,
        record,
        active_context=active_context,
        generation_snapshot=generation_snapshot,
        validate_fingerprint=validate_current_fingerprint,
    )
    insight_id = persistence.insight_id
    persisted = persistence.persisted_record

    response = {
        "executive_summary": executive,
        "summary": summary,
        "health_score": health["score"],
        "health_score_available": health["available"],
        "health_score_basis": health["basis"],
        "health_label": health["label"],
        "insights": findings,
        "recommendations": recommendations,
        "dominant_issue": dominant_issue,
        "risk_level": health["risk_level"],
        "llm_used": llm_used,
        "metrics": data,
        "sentiment_trend": sentiment_trend,
        "confidence": confidence_score,
        "confidence_context": confidence_context,
        "forecast_summary": forecast.get("forecast_summary", {}),
        "forecast_model": forecast.get("model_used", "unavailable"),
        "forecast_frequency": request.frequency,
        "forecast_validation": forecast.get("validation"),
        "forecast_strategy": forecast.get("strategy", "unavailable"),
        "forecast_evaluation_version": forecast.get("evaluation_version"),
        "forecast_decision_recorded_at": forecast.get("decision_recorded_at"),
        "forecast_fallback_used": forecast.get("fallback_used", True),
        "scope": request.scope,
        "sentiment_available": sentiment_available,
        "generation_key": generation_key,
        "active_context": active_context,
        "generation_metadata": generation_metadata,
    }
    response.update({
        "summary": persisted["summary"],
        "executive_summary": persisted["executive_summary"],
        "insights": persisted["insights"],
        "recommendations": persisted["recommendations"],
        "dominant_issue": persisted["issue"],
        "risk_level": persisted["risk"],
        "llm_used": persisted["llm_used"],
        "confidence": persisted["confidence"],
        "forecast_frequency": persisted["freq"],
        # A reused pre-contract row remains unknown (NULL); do not infer or backfill
        # its historical availability from the current request snapshot.
        "sentiment_available": persisted["sentiment_available"],
    })
    return InsightGenerationResult(
        response=response,
        insight_id=insight_id,
        product_name=product_name,
        owner_user_id=request.owner_user_id,
        risk_level=persisted["risk"],
        scope=request.scope,
        frequency=request.frequency,
        generation_key=generation_key,
        active_context=active_context,
        generation_metadata=generation_metadata,
    )
