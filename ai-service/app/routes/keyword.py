from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from app.utils.db import SessionLocal
from app.services.keyword_service import update_all_products, update_keyword_summary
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
def update_keyword_endpoint(product_id: str, _: None = Depends(require_internal_api_secret)):
    _require_review_product(product_id)
    updated = update_keyword_summary(product_id)
    if not updated:
        raise HTTPException(status_code=500, detail="Keyword summary gagal diperbarui")
    return {"status": "ok", "product_id": product_id}
