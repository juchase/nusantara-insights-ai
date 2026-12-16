from math import isfinite
from decimal import Decimal


def sentiment_snapshot(aggregated: dict) -> dict:
    """Keep missing/invalid sentiment distinct from a valid numeric zero."""
    if (
        not isinstance(aggregated, dict)
        or aggregated.get("scope") != "MAPPED_COMBINED"
        or aggregated.get("sentiment_available") is not True
    ):
        return {"available": False, "positive": None, "negative": None, "neutral": None}

    values = {
        "positive": aggregated.get("positive_percentage"),
        "negative": aggregated.get("negative_percentage"),
        "neutral": aggregated.get("neutral_percentage"),
    }
    if any(
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not isfinite(value)
        or value < 0
        or value > 100
        for value in values.values()
    ):
        return {"available": False, "positive": None, "negative": None, "neutral": None}

    if abs(sum(values.values()) - 100) > 0.2:
        return {"available": False, "positive": None, "negative": None, "neutral": None}

    return {"available": True, **{key: float(value) for key, value in values.items()}}


def valid_growth_value(value):
    """Return a finite numeric growth value, preserving a real zero."""
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return None
    numeric = float(value)
    return numeric if isfinite(numeric) else None


def health_score_context(sentiment: dict, growth: float, calculate_score, get_label) -> dict:
    """Only calculate the existing combined score when both inputs are valid."""
    valid_growth = valid_growth_value(growth)
    if not isinstance(sentiment, dict) or sentiment.get("available") is not True or valid_growth is None:
        return {
            "available": False,
            "basis": "unavailable",
            "score": None,
            "label": "Belum tersedia",
            "risk_level": "unavailable",
        }

    percentages = [sentiment.get("positive"), sentiment.get("negative"), sentiment.get("neutral")]
    if any(
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not isfinite(value)
        or value < 0
        or value > 100
        for value in percentages
    ) or abs(sum(percentages) - 100) > 0.2:
        return {
            "available": False,
            "basis": "unavailable",
            "score": None,
            "label": "Belum tersedia",
            "risk_level": "unavailable",
        }

    score = calculate_score(sentiment["positive"], sentiment["negative"], valid_growth)
    if isinstance(score, bool) or not isinstance(score, (int, float)) or not isfinite(score):
        return {
            "available": False,
            "basis": "unavailable",
            "score": None,
            "label": "Belum tersedia",
            "risk_level": "unavailable",
        }
    return {
        "available": True,
        "basis": "SENTIMENT_AND_SALES",
        "score": score,
        "label": get_label(score),
        "risk_level": "high" if score < 35 else "medium" if score < 55 else "low",
    }
