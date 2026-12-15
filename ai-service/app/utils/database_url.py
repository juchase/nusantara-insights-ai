"""SQLAlchemy database URL loading and normalization."""

import os
from pathlib import Path

from dotenv import load_dotenv, dotenv_values
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError

ROOT_ENV_PATH = Path(__file__).resolve().parents[3] / ".env"


def load_database_url(
    env_path: Path | None = None,
    *,
    variable_name: str = "DATABASE_URL",
) -> str:
    """Load a database URL from process environment, then repository .env."""
    process_value = os.environ.get(variable_name)

    if process_value and process_value.strip():
        return process_value

    if process_value is not None:
        os.environ.pop(variable_name, None)

    path = Path(env_path) if env_path is not None else ROOT_ENV_PATH

    load_dotenv(dotenv_path=path, override=False)
    parsed_values = dotenv_values(path)

    value = os.environ.get(variable_name)

    if not value or not value.strip():
        value = parsed_values.get(variable_name)

    if value and value.strip():
        os.environ[variable_name] = value

    if not value or not value.strip():
        raise RuntimeError(
            f"{variable_name} belum dikonfigurasi. "
            f"Periksa process environment atau file: {path}"
        )

    return value


def sqlalchemy_database_url(raw_url: str) -> URL:
    """Normalize a shared PostgreSQL URL for SQLAlchemy/psycopg2."""
    try:
        url = make_url(raw_url)
    except (ArgumentError, ValueError):
        raise ArgumentError(
            "Database URL is not a valid SQLAlchemy URL"
        ) from None

    if url.drivername in {"postgres", "postgresql"}:
        url = url.set(drivername="postgresql+psycopg2")

    schema = url.query.get("schema")
    if schema is not None:
        if schema != "public":
            raise ValueError("Database URL schema must be public")
        url = url.difference_update_query(["schema"])

    return url
