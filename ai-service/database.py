"""Backward-compatible exports for legacy database imports.

The API and legacy modules share the normalized application engine.
"""

from app.utils.db import DATABASE_URL, SessionLocal, engine, get_db

__all__ = ["DATABASE_URL", "SessionLocal", "engine", "get_db"]
