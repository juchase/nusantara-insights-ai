from __future__ import annotations

from sqlalchemy import text

from app.services.forecasting_v2.confidence import calculate_forecast_confidence
from app.services.forecasting_v2.prediction_repository import aggregate_weekly_history, get_daily_sales_history
from app.services.forecasting_v2.selection_policy import datetime_to_iso, is_current_selection_version


def load_saved_forecast_context(db, product_id: str, frequency: str) -> dict:
    """Load an already-persisted Forecasting V2 result without running a model."""
    if frequency not in {"D", "W"}:
        raise ValueError("Frequency harus D atau W.")

    predictions = db.execute(
        text("""
            SELECT pr."predictionDate", pr."predictedSales", pr."modelVersion",
                   ds."dataThroughDate" AS "dataThroughDate"
            FROM "Prediction" pr
            JOIN "Product" prod ON prod.id = pr."productId"
            LEFT JOIN "Dataset" ds ON ds.id = prod."datasetId"
            WHERE pr."productId" = :product_id
              AND pr."freq" = CAST(:frequency AS "ForecastFrequency")
            ORDER BY pr."predictionDate" ASC
        """),
        {"product_id": product_id, "frequency": frequency},
    ).mappings().all()

    if not predictions:
        raise LookupError(
            f"Prediksi Forecasting V2 {frequency} belum tersedia untuk produk ini."
        )

    if frequency == "W" and any(
        row["predictionDate"] is None or row["predictionDate"].weekday() != 0
        for row in predictions
    ):
        raise LookupError(
            "Saved forecast W memiliki predictionDate yang bukan label Senin ISO week."
        )

    model_versions = {row["modelVersion"] for row in predictions}
    if len(model_versions) != 1:
        raise LookupError(
            f"Saved forecast {frequency} berisi modelVersion yang tidak konsisten."
        )

    model_version = str(next(iter(model_versions)) or "")
    prefix = f"forecasting_v2:{frequency}:"
    model_used = model_version[len(prefix):] if model_version.startswith(prefix) else "unavailable"

    saved_selection = db.execute(
        text("""
            SELECT "selectedModel", "selectionReason", "validationMae",
                   "validationRmse", "validationWape", "nPredictions",
                   "evaluationStatus", "evaluationVersion", "evaluatedAt",
                   "updatedAt", strategy
            FROM "ForecastModelSelection"
            WHERE "productId" = :product_id AND frequency = :frequency
            LIMIT 1
        """),
        {"product_id": product_id, "frequency": frequency},
    ).mappings().first()

    selection_current = bool(saved_selection) and is_current_selection_version(
        frequency,
        str(saved_selection["strategy"]),
        str(saved_selection["evaluationVersion"]),
    )
    if selection_current:
        selected_model = str(saved_selection["selectedModel"])
        validation_mae = saved_selection["validationMae"]
        validation_rmse = saved_selection["validationRmse"]
        validation_wape = saved_selection["validationWape"]
        n_predictions = int(saved_selection["nPredictions"] or 0)
        evaluation_status = str(saved_selection["evaluationStatus"] or "unavailable")
        selection_strategy = str(saved_selection["strategy"])
        evaluation_version = str(saved_selection["evaluationVersion"])
        evaluated_at = saved_selection["evaluatedAt"] if selection_strategy == "adaptive_selection" else None
        decision_recorded_at = saved_selection["updatedAt"]
    else:
        selected_model = None
        validation_mae = validation_rmse = validation_wape = None
        n_predictions = 0
        evaluation_status = "stale" if saved_selection is not None else "unavailable"
        selection_strategy = str(saved_selection["strategy"]) if saved_selection is not None else "unavailable"
        evaluation_version = str(saved_selection["evaluationVersion"]) if saved_selection is not None else None
        evaluated_at = None
        decision_recorded_at = saved_selection["updatedAt"] if saved_selection is not None else None

    # A selected-model score must never be presented as the runtime fallback score.
    fallback_used = (
        not selected_model
        or evaluation_status != "success"
        or model_used.lower() != str(selected_model).lower()
    )
    confidence = calculate_forecast_confidence(
        validation_wape=validation_wape,
        n_predictions=n_predictions,
        fallback_used=fallback_used,
        evaluation_status=evaluation_status,
    )

    forecast_values = [float(row["predictedSales"]) for row in predictions]
    forecast_average = sum(forecast_values) / len(forecast_values)

    raw_watermark = predictions[0].get("dataThroughDate") if hasattr(predictions[0], "get") else None
    daily_history = get_daily_sales_history(
        db,
        product_id,
        data_through_date=raw_watermark,
    )
    if frequency == "D":
        history_values = daily_history["y"].tail(7).astype(float).tolist()
    else:
        weekly_history = aggregate_weekly_history(daily_history)
        history_values = weekly_history["y"].tail(4).astype(float).tolist()

    baseline = sum(history_values) / len(history_values) if history_values else 0.0
    if baseline <= 0 and forecast_average <= 0:
        growth = 0.0
    elif baseline <= 0:
        growth = 100.0
    else:
        growth = ((forecast_average - baseline) / baseline) * 100.0
    growth = round(growth, 2)
    growth_display = "meningkat" if growth > 1 else "menurun" if growth < -1 else "stabil"

    return {
        "status": "success",
        "product_id": product_id,
        "freq": frequency,
        "model_selected": selected_model or "unavailable",
        "model_used": model_used,
        "strategy": selection_strategy,
        "fallback_used": fallback_used,
        "evaluation_status": evaluation_status,
        "evaluation_version": evaluation_version,
        "evaluated_at": datetime_to_iso(evaluated_at),
        "decision_recorded_at": datetime_to_iso(decision_recorded_at),
        "validation": {
            "mae": float(validation_mae) if validation_mae is not None else None,
            "rmse": float(validation_rmse) if validation_rmse is not None else None,
            "wape": float(validation_wape) if validation_wape is not None else None,
            "n_predictions": n_predictions,
        },
        "confidence": confidence.to_dict(),
        "growth": growth,
        "growth_display": growth_display,
        "forecast_summary": {
            "avg": round(forecast_average, 2),
            "min": round(min(forecast_values), 2),
            "max": round(max(forecast_values), 2),
        },
        "forecast": [
            {
                "date": row["predictionDate"].isoformat(),
                "predicted_sales": float(row["predictedSales"]),
                "model_version": row["modelVersion"],
            }
            for row in predictions
        ],
    }
