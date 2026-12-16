import json

from fastapi import APIRouter, Depends, HTTPException, Request
from app.security.internal_auth import require_internal_api_secret
from app.services.sentiment_service import predict_sentiment
from app.utils.sentiment_input import SentimentInputError, validate_sentiment_text

router = APIRouter()

@router.post("/analyze")
async def analyze(request: Request, _: None = Depends(require_internal_api_secret)):
    try:
        data = await request.json()
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise HTTPException(status_code=400, detail="Invalid JSON body.") from None

    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="Request body must be a JSON object.")
    try:
        text = validate_sentiment_text(data.get("text"))
    except SentimentInputError as error:
        raise HTTPException(
            status_code=error.status_code,
            detail={"code": error.code, "message": str(error)},
        ) from None

    try:
        result = predict_sentiment(text)
    except ValueError:
        raise HTTPException(
            status_code=503,
            detail="Sentiment model returned an invalid label.",
            headers={"X-Sentiment-Error-Code": "invalid_model_output"},
        ) from None
    return {"sentiment": result}
