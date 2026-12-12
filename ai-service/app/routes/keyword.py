import re
from typing import Any
from fastapi import APIRouter, Body, Depends, HTTPException
from sqlalchemy import text
from app.utils.db import SessionLocal
from app.services.keyword_service import KeywordProcessingError, update_all_products, update_keyword_summary
from app.security.internal_auth import require_internal_api_secret

router = APIRouter()


def _require_review_product(product_id: str) -> None:
    db = SessionLocal()
    try:
        row = db.execute(text('''
            SELECT d.type FROM "Product" p
            JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
            WHERE p.id=:product_id
        '''), {"product_id": product_id}).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Product not found")
        if row[0] != "REVIEW":
            raise HTTPException(status_code=422, detail="Keyword summary requires a REVIEW dataset Product")
    finally:
        db.close()

@router.post("/rebuild-keywords")
def rebuild_keywords(_: None = Depends(require_internal_api_secret)):
    return update_all_products()

@router.post("/rebuild-keywords/{product_id}")
def rebuild_keywords_product(product_id: str, _: None = Depends(require_internal_api_secret)):
    _require_review_product(product_id)
    updated = update_keyword_summary(product_id)
    if not updated:
        raise HTTPException(status_code=500, detail="Keyword summary gagal diperbarui")
    return {"status": "success", "message": f"Keyword updated untuk {product_id}"}

@router.post("/rebuild-all")
def rebuild_all(_: None = Depends(require_internal_api_secret)):
    return update_all_products()

@router.post("/update-keyword-summary/{product_id}")
def update_keyword_endpoint(product_id: str, payload: Any = Body(default=None), _: None = Depends(require_internal_api_secret)):
    if not isinstance(payload, dict):
        raise HTTPException(status_code=422, detail={
            "code": "invalid_input_fingerprint",
            "permanent": True,
        })
    fingerprint = payload.get("input_fingerprint")
    if not isinstance(fingerprint, str) or re.fullmatch(r"[0-9a-f]{64}", fingerprint) is None:
        raise HTTPException(status_code=422, detail={
            "code": "invalid_input_fingerprint",
            "permanent": True,
        })
    stage_id = payload.get("stage_id")
    retry_cycle = payload.get("retry_cycle")
    attempt_number = payload.get("attempt_number")
    worker_token = payload.get("worker_token")
    if (not isinstance(stage_id, str) or not stage_id
            or type(retry_cycle) is not int or retry_cycle < 1
            or type(attempt_number) is not int or attempt_number < 1
            or not isinstance(worker_token, str) or not worker_token):
        raise HTTPException(status_code=422, detail={
            "code": "invalid_stage_claim",
            "permanent": True,
        })
    _require_review_product(product_id)
    try:
        result = update_keyword_summary(
            product_id,
            expected_fingerprint=fingerprint,
            stage_claim={
                "stage_id": stage_id,
                "retry_cycle": retry_cycle,
                "attempt_number": attempt_number,
                "worker_token": worker_token,
            },
        )
    except KeywordProcessingError as error:
        raise HTTPException(status_code=error.status_code, detail={
            "code": error.code,
            "permanent": error.permanent,
        }) from error
    return {"status": "ok", "product_id": product_id, "result": result}
