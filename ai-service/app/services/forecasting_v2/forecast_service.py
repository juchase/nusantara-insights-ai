from __future__ import annotations
import logging
from datetime import date, datetime
import numpy as np
from sqlalchemy import text
from app.utils.db import SessionLocal
from app.services.forecasting_v2.adaptive_selection.selection_service import resolve_selection
from app.services.forecasting_v2.adaptive_selection.shadow_evaluation import run_shadow_evaluation
from app.services.forecasting_v2.confidence import calculate_forecast_confidence
from app.services.forecasting_v2.forecast_engine import HORIZONS, generate_forecast
from app.services.forecasting_v2.prediction_repository import aggregate_weekly_history, build_forecast_dates, get_daily_sales_history, save_predictions
from app.services.forecasting_v2.selection_policy import datetime_to_iso
from app.services.forecasting_v2.prediction_lock import acquire_prediction_generation_locks
from app.services.forecasting_v2.generation_producer import (
    ForecastStageContext,
    create_or_reuse_forecast_generation,
)

logger = logging.getLogger(__name__)


def _extract_data_through_date(row):
    try:
        if hasattr(row, "_mapping"):
            value = row._mapping.get("data_through_date")
        else:
            value = row[1]
    except Exception:
        return None
    if isinstance(value, (str, date, datetime)):
        return value
    return None

def _calculate_growth(history_values, forecast_values):
    history = np.asarray(history_values, dtype=float); forecast = np.asarray(forecast_values, dtype=float)
    baseline = float(np.mean(history[-min(7, len(history)):])) if len(history) else 0.0
    forecast_average = float(np.mean(forecast)) if len(forecast) else 0.0
    growth = 0.0 if baseline <= 0 and forecast_average <= 0 else 100.0 if baseline <= 0 else ((forecast_average - baseline) / baseline) * 100.0
    return round(float(growth), 2), "meningkat" if growth > 1 else "menurun" if growth < -1 else "stabil"

def run_forecast_v2(product_id: str, frequency: str, stage_context_payload: dict | None = None) -> dict:
    if not product_id or not product_id.strip(): raise ValueError("product_id tidak boleh kosong.")
    if frequency not in {"D", "W"}: raise ValueError(f"Frequency tidak didukung: {frequency}")
    db = SessionLocal()
    try:
        stage_context = ForecastStageContext.from_payload(stage_context_payload)
        if stage_context and (stage_context.product_id != product_id or stage_context.frequency != frequency):
            raise ValueError("FORECAST_STAGE_PRODUCT_FREQUENCY_MISMATCH")
        acquire_prediction_generation_locks(db, product_id, (frequency,))
        sales_product = db.execute(
            text('''
                SELECT p.id, d."dataThroughDate" AS data_through_date
                FROM "Product" p
                JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
                WHERE p.id=:product_id AND d.type='SALES'
            '''),
            {"product_id": product_id},
        ).fetchone()
        if not sales_product:
            raise ValueError("Forecasting V2 requires a SALES dataset Product")
        data_through_date = _extract_data_through_date(sales_product)
        daily_history = get_daily_sales_history(
            db,
            product_id,
            data_through_date=data_through_date,
        )
        if daily_history.empty: raise ValueError(f"Tidak ada histori penjualan untuk produk {product_id}.")
        history = daily_history if frequency == "D" else aggregate_weekly_history(daily_history)
        if history.empty: raise ValueError("Histori penjualan kosong setelah preprocessing.")
        values = history["y"].to_numpy(dtype=float)
        resolution = resolve_selection(
            db,
            product_id,
            frequency,
            values,
            dates=history["ds"],
        )
        result = generate_forecast(product_id, frequency, values, resolution.selection, resolution.strategy, resolution.fallback_required, resolution.evaluation_status)
        forecast_dates = build_forecast_dates(history["ds"].iloc[-1], frequency, len(result.forecast))
        model_version = f"forecasting_v2:{frequency}:{result.model_used}"
        provenance = None
        if stage_context:
            provenance = create_or_reuse_forecast_generation(
                db,
                context=stage_context,
                resolution=resolution,
                result=result,
                horizon=HORIZONS[frequency],
                training_window=len(values),
            )
        total_inserted = save_predictions(
            db, product_id, forecast_dates, result.forecast, model_version, frequency,
            provenance=provenance,
        )
        confidence = calculate_forecast_confidence(result.validation_wape, result.n_predictions, result.fallback_used, result.evaluation_status)
        growth, growth_display = _calculate_growth(values, result.forecast)
        db.commit()
        try:
            run_shadow_evaluation(
                product_id=product_id,
                frequency=frequency,
                values=values,
                production_policy_version=resolution.evaluation_version,
                production_selected_model=resolution.selection.model_name,
                production_strategy=resolution.strategy,
                production_selection_reason=resolution.selection_reason,
                production_fallback_required=resolution.fallback_required,
                production_evaluation_status=resolution.evaluation_status,
            )
        except Exception:
            # Shadow mode is observational only and must never affect production.
            logger.warning("forecast_shadow_evaluation_unavailable")
        forecast_values = list(result.forecast)
        return {
            "status": "success", "product_id": product_id, "freq": frequency,
            "model_selected": result.model_selected, "model_used": result.model_used,
            "strategy": resolution.strategy, "runtime_strategy": result.strategy,
            "fallback_used": result.fallback_used,
            "selection_reason": result.selection_reason, "evaluation_status": result.evaluation_status,
            "evaluation_version": resolution.evaluation_version,
            "selection_diagnostics_status": (
                "not_applicable"
                if resolution.strategy == "static_registry"
                else resolution.diagnostics_status
            ),
            "selection_diagnostics": list(resolution.candidate_diagnostics),
            "evaluated_at": datetime_to_iso(resolution.evaluated_at),
            "decision_recorded_at": datetime_to_iso(resolution.decision_recorded_at),
            "data_points": len(history), "totalInserted": total_inserted,
            "forecast_generation_id": provenance["forecast_generation_id"] if provenance else None,
            "forecast_provenance": "forecast_generation" if provenance else "manual_legacy",
            "validation": {"mae": result.validation_mae, "rmse": result.validation_rmse, "wape": result.validation_wape, "n_predictions": result.n_predictions},
            "confidence": confidence.to_dict(), "growth": growth, "growth_display": growth_display,
            "forecast": [{"date": date.isoformat(), "predicted_sales": value} for date, value in zip(forecast_dates, forecast_values)],
            "forecast_summary": {"avg": round(sum(forecast_values) / len(forecast_values), 2), "min": round(min(forecast_values), 2), "max": round(max(forecast_values), 2)},
        }
    except Exception:
        db.rollback(); raise
    finally:
        db.close()
