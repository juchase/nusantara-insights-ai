"""Version policy for persisted Forecasting V2 model decisions."""

from datetime import datetime, timezone

STATIC_REGISTRY_EVALUATION_VERSION = "static-registry-v1"
ADAPTIVE_EVALUATION_VERSION = "adaptive-iso-week-v2"
ROBUST_V2_EVALUATION_VERSION = "robust-v2"


def is_current_selection_version(frequency: str, strategy: str, evaluation_version: str | None) -> bool:
    if strategy == "static_registry":
        return frequency == "D" and evaluation_version == STATIC_REGISTRY_EVALUATION_VERSION
    if strategy == "adaptive_selection":
        return frequency in {"D", "W"} and evaluation_version == ADAPTIVE_EVALUATION_VERSION
    return False


def datetime_to_iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    aware = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    return aware.isoformat().replace("+00:00", "Z")
