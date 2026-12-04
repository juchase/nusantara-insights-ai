"""Backward-compatible import path for the canonical selection service."""

from app.services.forecasting_v2.adaptive_selection.selection_service import (
    SelectionResolution,
    resolve_selection,
)

__all__ = ["SelectionResolution", "resolve_selection"]
