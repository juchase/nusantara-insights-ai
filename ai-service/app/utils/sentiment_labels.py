"""Canonical sentiment label contract shared by inference code."""

CANONICAL_SENTIMENTS = frozenset({"positive", "negative", "neutral"})


def normalize_sentiment_label(label: object) -> str:
    """Normalize the legacy training label without accepting unknown classes."""
    if not isinstance(label, str):
        raise ValueError("Sentiment label must be a string")

    normalized = "neutral" if label == "netral" else label
    if normalized not in CANONICAL_SENTIMENTS:
        raise ValueError("Unsupported sentiment label")
    return normalized
