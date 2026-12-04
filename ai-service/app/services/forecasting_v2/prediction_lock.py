from __future__ import annotations

from hashlib import blake2b

from sqlalchemy import text


VALID_FREQUENCIES = frozenset({"D", "W"})
LOCK_TIMEOUT = "110s"


def prediction_generation_lock_key(product_id: str, frequency: str) -> int:
    if not isinstance(product_id, str) or not product_id.strip():
        raise ValueError("product_id tidak boleh kosong.")
    if frequency not in VALID_FREQUENCIES:
        raise ValueError("Frequency harus D atau W.")

    identity = f"mf04-prediction\0{product_id}\0{frequency}".encode("utf-8")
    digest = blake2b(identity, digest_size=8, person=b"mf04-pred-lock").digest()
    return int.from_bytes(digest, byteorder="big", signed=True)


def acquire_prediction_generation_locks(db, product_id: str, frequencies: tuple[str, ...]) -> None:
    """Acquire transaction-scoped locks before reading inputs or generating forecasts."""
    normalized = tuple(sorted(set(frequencies)))
    if not normalized or any(frequency not in VALID_FREQUENCIES for frequency in normalized):
        raise ValueError("Frequency lock harus berisi D dan/atau W.")

    # A fresh READ COMMITTED snapshot is taken by each read after a queued lock is
    # acquired, so a waiter regenerates from the preceding writer's committed state.
    db.execute(text("SET TRANSACTION ISOLATION LEVEL READ COMMITTED"))
    db.execute(text(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
    for frequency in normalized:
        db.execute(
            text("SELECT pg_advisory_xact_lock(:lock_key)"),
            {"lock_key": prediction_generation_lock_key(product_id, frequency)},
        )
