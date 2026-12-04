from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from app.security.internal_auth import require_internal_api_secret

router = APIRouter()

@router.post("/predict-demand/{product_id}")
def predict(
    product_id: str,
    _: None = Depends(require_internal_api_secret),
):
    return JSONResponse(
        status_code=410,
        content={
            "error": "Forecast generation moved to Forecasting V2",
            "code": "FORECAST_V2_REQUIRED",
        },
    )
