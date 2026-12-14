"""SQLAlchemy database URL loading and normalization for settings shared with Prisma."""

import os
from pathlib import Path

from dotenv import load_dotenv, dotenv_values
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError

ROOT_ENV_PATH = Path(__file__).resolve().parents[3] / ".env"


def load_database_url(env_path: Path | None = None) -> str:
    """Load DATABASE_URL from process environment, then from the repository .env.

    Process environment wins when it contains a non-empty value. The root .env
    is used as a fallback so FastAPI and Prisma share one configuration source.
    """
    process_value = os.environ.get("DATABASE_URL")
    if process_value and process_value.strip():
        return process_value

    # An empty process value is not a usable configuration. Remove it so the
    # root .env can supply DATABASE_URL without overriding unrelated variables.
    if process_value is not None:
        os.environ.pop("DATABASE_URL", None)

    path = Path(env_path) if env_path is not None else ROOT_ENV_PATH

    # Tetap muat seluruh konfigurasi dari .env.
    load_dotenv(dotenv_path=path, override=False)

    # dotenv_values hanya sebagai fallback DATABASE_URL.
    parsed_values = dotenv_values(path)

    value = os.environ.get("DATABASE_URL")

    if not value or not value.strip():
        value = parsed_values.get("DATABASE_URL")

    if value and value.strip():
        os.environ["DATABASE_URL"] = value

    if not value or not value.strip():
        raise RuntimeError(
            f"DATABASE_URL belum dikonfigurasi. Periksa process environment atau file: {path}"
        )
    return value


def sqlalchemy_database_url(raw_url: str) -> URL:
    """Normalize a shared PostgreSQL URL for SQLAlchemy/psycopg2.

    Prisma uses ``schema=public`` in DATABASE_URL, which is not a libpq/psycopg
    connection option. The driver is also adapted to the installed psycopg2
    driver when the shared URL uses the generic PostgreSQL scheme. Other URL
    query options and credentials are preserved.
    """
    try:
        url = make_url(raw_url)
    except (ArgumentError, ValueError):
        raise ArgumentError("DATABASE_URL is not a valid SQLAlchemy URL") from None

    if url.drivername in {"postgres", "postgresql"}:
        url = url.set(drivername="postgresql+psycopg2")

    schema = url.query.get("schema")
    if schema is not None:
        if schema != "public":
            raise ValueError("DATABASE_URL schema must be public")
        url = url.difference_update_query(["schema"])
    return url
