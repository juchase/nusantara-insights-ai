"""Backward-compatible import path for the canonical selection service."""
from app.services.forecasting_v2.model_registry import (
    get_daily_model,
    get_weekly_model,
)
from app.services.forecasting_v2.adaptive_selection.selection_service import (
    SelectionResolution,
    resolve_selection,
)


def _get_static_selection(product_id: str, frequency: str):
    """Compatibility frequency mapping for registry lookups.

    Production policy gating (including weekly ISO compatibility) remains in
    the canonical adaptive selection service.
    """
    try:
        if frequency == "D":
            return get_daily_model(product_id)
        if frequency == "W":
            return get_weekly_model(product_id)
        raise ValueError(f"Frequency tidak didukung: {frequency}")
    except (FileNotFoundError, ValueError):
        return None


__all__ = [
    "SelectionResolution",
    "get_daily_model",
    "get_weekly_model",
    "_get_static_selection",
    "resolve_selection",
]
