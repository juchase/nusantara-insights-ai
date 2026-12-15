import requests
from fastapi import APIRouter
from fastapi.responses import JSONResponse
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

from app.services.llm_service import LM_STUDIO_URL, MODEL_ID
from app.utils import db as app_db

router = APIRouter(tags=["Health"])

LM_STUDIO_TIMEOUT_SECONDS = 2.0
DB_CHECK_TIMEOUT_SECONDS = 2
DB_STATEMENT_TIMEOUT_MS = DB_CHECK_TIMEOUT_SECONDS * 1000

_readiness_engine = None


def _lm_studio_models_url() -> str:
    base_url = LM_STUDIO_URL.rsplit("/chat/completions", 1)[0]
    return f"{base_url}/models"


def _get_readiness_engine():
    global _readiness_engine
    if _readiness_engine is None:
        url = app_db.engine.url
        connect_args = {}
        if url.get_backend_name() == "postgresql":
            connect_args["connect_timeout"] = DB_CHECK_TIMEOUT_SECONDS
        _readiness_engine = create_engine(
            url,
            poolclass=NullPool,
            connect_args=connect_args,
        )
    return _readiness_engine


def _is_database_timeout(error: Exception) -> bool:
    seen = set()
    current = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, TimeoutError):
            return True
        name = type(current).__name__.lower()
        if name in {"timeouterror", "querycanceled"}:
            return True
        code = getattr(current, "pgcode", None) or getattr(current, "sqlstate", None)
        if code in {"57014", "55P03"}:
            return True
        message = str(current).lower()
        if (
            "timeout expired" in message
            or "statement timeout" in message
            or "lock timeout" in message
        ):
            return True
        next_error = getattr(current, "orig", None)
        if next_error is None:
            next_error = getattr(current, "__cause__", None)
        current = next_error
    return False


def _check_database() -> dict:
    try:
        engine = _get_readiness_engine()
        with engine.connect() as connection:
            with connection.begin():
                connection.execute(
                    text(f"SET LOCAL statement_timeout = {DB_STATEMENT_TIMEOUT_MS}")
                )
                connection.execute(text("SELECT 1"))
        return {"status": "ok"}
    except Exception as error:
        if _is_database_timeout(error):
            return {"status": "unavailable", "reason": "database_timeout"}
        return {"status": "unavailable"}


def _check_lm_studio() -> dict:
    try:
        response = requests.get(
            _lm_studio_models_url(),
            timeout=LM_STUDIO_TIMEOUT_SECONDS,
        )
    except requests.RequestException:
        return {"status": "unavailable", "reason": "lm_studio_unreachable"}

    if not 200 <= response.status_code < 300:
        return {"status": "unavailable", "reason": "lm_studio_http_error"}

    try:
        payload = response.json()
    except Exception:
        return {"status": "unavailable", "reason": "lm_studio_http_error"}

    models = payload.get("data") if isinstance(payload, dict) else None
    model_ids = [
        item.get("id")
        for item in models
        if isinstance(item, dict) and isinstance(item.get("id"), str)
    ] if isinstance(models, list) else []
    if MODEL_ID not in model_ids:
        return {"status": "unavailable", "reason": "model_not_loaded"}
    return {"status": "ok", "reason": None}


@router.get("/health")
def health():
    return {
        "status": "ok",
        "service": "nusantara-insight-ai",
    }


@router.get("/ready")
def readiness():
    database = _check_database()
    llm = _check_lm_studio()
    database_ok = database["status"] == "ok"
    llm_ok = llm["status"] == "ok"
    model_ready = bool(database_ok and llm_ok)

    if not database_ok:
        overall_status = "not_ready"
        status_code = 503
    elif not llm_ok:
        overall_status = "degraded"
        status_code = 200
    else:
        overall_status = "ready"
        status_code = 200

    return JSONResponse(
        status_code=status_code,
        content={
            "status": overall_status,
            "checks": {
                "database": database,
                "llm": llm,
            },
            "model_ready": model_ready,
        },
    )
