import hmac
import logging
import os
import uuid

from fastapi import APIRouter, Body, Depends, Header, HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.utils.db import get_db
from app.services.canonical_insight_generator import (
    CanonicalInsightError,
    InsightGenerationInput,
    generate_canonical_insight,
    resolve_adapter_mapping_context,
)

logger = logging.getLogger(__name__)
router = APIRouter()


@router.get("/generate-insight/{product_id}")
def generate_insight_get_deprecated(product_id: str):
    """GET no longer generates data; use authenticated server-side POST."""
    raise HTTPException(
        status_code=405,
        detail="Gunakan POST /generate-insight/{product_id} setelah Forecasting V2 selesai.",
    )


@router.post("/generate-insight/{product_id}")
def generate_insight_from_saved_forecast(
    product_id: str,
    payload: dict = Body(default={}),
    x_internal_api_secret: str | None = Header(default=None),
    db: Session = Depends(get_db),
):
    expected_secret = os.getenv("INTERNAL_API_SECRET")
    if not expected_secret or not x_internal_api_secret or not hmac.compare_digest(
        expected_secret, x_internal_api_secret
    ):
        raise HTTPException(status_code=401, detail="Unauthorized internal request")

    product = db.execute(
        text('''
            SELECT p.id, p."userId" FROM "Product" p
            JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
            WHERE p.id=:product_id AND d.type='SALES'
        '''),
        {"product_id": product_id},
    ).fetchone()
    if not product:
        raise HTTPException(status_code=404, detail="Sales Product not found")

    body = payload if isinstance(payload, dict) else {}
    frequency = str(body.get("frequency", "D")).upper()
    try:
        scope, mapping_id = resolve_adapter_mapping_context(
            db,
            product_id,
            product[1],
            body.get("scope"),
            body.get("productMappingId"),
        )
        result = generate_canonical_insight(
            db,
            InsightGenerationInput(
                sales_product_id=product_id,
                frequency=frequency,
                scope=scope,
                owner_user_id=product[1],
                product_mapping_id=mapping_id,
            ),
        )
        db.commit()
    except CanonicalInsightError as exc:
        db.rollback()
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": str(exc)},
        ) from exc
    except Exception as exc:
        db.rollback()
        error_id = str(uuid.uuid4())
        logger.exception(
            "insight_generation_unexpected_failure",
            extra={
                "error_id": error_id,
                "product_id": product_id,
                "frequency": frequency,
                "scope": body.get("scope"),
                "exception_type": type(exc).__name__,
            },
        )
        raise HTTPException(
            status_code=500,
            detail={"code": "INSIGHT_INTERNAL_ERROR", "error_id": error_id},
        ) from exc

    return result.response
