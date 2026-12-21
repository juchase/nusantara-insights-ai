import hmac
import logging
import os

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from app.services.forecasting_v2.forecast_service import run_forecast_v2

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/forecast/v2", tags=["Forecasting V2"])


class ForecastStageContextBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    stage_id: str = Field(min_length=1)
    upload_run_id: str = Field(min_length=1)
    dataset_id: str = Field(min_length=1)
    owner_user_id: str = Field(min_length=1)
    product_id: str = Field(min_length=1)
    frequency: str = Field(pattern="^[DW]$")
    input_fingerprint: str = Field(pattern="^[0-9a-f]{64}$")
    processor_version: str = Field(min_length=1)
    retry_cycle: int = Field(ge=1)
    attempt_number: int = Field(ge=1)
    worker_token: str = Field(min_length=1)


class ForecastV2Request(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage_context: ForecastStageContextBody | None = None


@router.post("/{product_id}")
def generate_forecast_v2(
    product_id: str,
    payload: ForecastV2Request | None = None,
    frequency: str = Query(default="D"),
    x_internal_api_secret: str | None = Header(default=None),
):
    """Generate forecast; upload-run workers may supply a fenced stage context."""
    expected_secret = os.getenv("INTERNAL_API_SECRET")
    if not expected_secret or not x_internal_api_secret or not hmac.compare_digest(
        expected_secret, x_internal_api_secret
    ):
        raise HTTPException(status_code=401, detail="Unauthorized internal request")
    if frequency not in {"D", "W"}:
        raise HTTPException(status_code=400, detail="Frequency harus D atau W.")

    stage_context = None
    if payload and payload.stage_context:
        stage_context = payload.stage_context.model_dump()
        if stage_context["product_id"] != product_id or stage_context["frequency"] != frequency:
            raise HTTPException(status_code=422, detail="Stage context tidak sesuai dengan request forecast.")

    try:
        result = run_forecast_v2(
            product_id=product_id,
            frequency=frequency,
            stage_context_payload=stage_context,
        )
        return {"success": True, **result}
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except Exception:
        logger.exception("Forecasting V2 gagal untuk product_id=%s", product_id)
        raise HTTPException(status_code=500, detail="Terjadi kesalahan saat menjalankan Forecasting V2.")
