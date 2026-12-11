import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from sqlalchemy.engine import URL
from sqlalchemy.exc import ArgumentError

from app.utils.database_url import (
    ROOT_ENV_PATH,
    load_database_url,
    sqlalchemy_database_url,
)


class SqlAlchemyDatabaseUrlTests(unittest.TestCase):
    def test_url_without_query_string_is_returned_unchanged(self):
        raw_url = "postgresql://user@localhost:5432/app"

        parsed = sqlalchemy_database_url(raw_url)

        self.assertIsInstance(parsed, URL)
        self.assertEqual(parsed.drivername, "postgresql+psycopg2")
        self.assertEqual(parsed.host, "localhost")
        self.assertEqual(parsed.port, 5432)
        self.assertEqual(parsed.database, "app")
        self.assertEqual(dict(parsed.query), {})

    def test_prisma_public_schema_is_removed(self):
        parsed = sqlalchemy_database_url(
            "postgresql://user@localhost:5432/app?schema=public",
        )

        self.assertEqual(parsed.drivername, "postgresql+psycopg2")
        self.assertEqual(parsed.host, "localhost")
        self.assertEqual(parsed.port, 5432)
        self.assertEqual(parsed.database, "app")
        self.assertEqual(dict(parsed.query), {})

    def test_other_query_parameters_are_preserved(self):
        parsed = sqlalchemy_database_url(
            "postgresql://user@localhost:5432/app?sslmode=require&connect_timeout=5",
        )

        self.assertEqual(parsed.drivername, "postgresql+psycopg2")
        self.assertEqual(
            dict(parsed.query),
            {"sslmode": "require", "connect_timeout": "5"},
        )

    def test_public_schema_is_removed_while_other_parameters_are_preserved(self):
        parsed = sqlalchemy_database_url(
            "postgresql://user@localhost:5432/app"
            "?schema=public&sslmode=require&connect_timeout=5",
        )

        self.assertNotIn("schema", parsed.query)
        self.assertEqual(
            dict(parsed.query),
            {"sslmode": "require", "connect_timeout": "5"},
        )

    def test_driver_adaptation_preserves_credentials_and_connection_fields(self):
        parsed = sqlalchemy_database_url(
            "postgresql://user:test-password@localhost:5432/app?sslmode=require",
        )

        self.assertEqual(parsed.drivername, "postgresql+psycopg2")
        self.assertEqual(parsed.username, "user")
        self.assertEqual(parsed.password, "test-password")
        self.assertEqual(parsed.host, "localhost")
        self.assertEqual(parsed.port, 5432)
        self.assertEqual(parsed.database, "app")
        self.assertEqual(dict(parsed.query), {"sslmode": "require"})

    def test_process_environment_takes_precedence_over_env_file(self):
        with tempfile.TemporaryDirectory() as directory:
            env_path = Path(directory) / ".env"
            env_path.write_text(
                "DATABASE_URL=postgresql://file@localhost:5432/file\n",
                encoding="utf-8",
            )

            with patch.dict(
                os.environ,
                {"DATABASE_URL": "postgresql://process@localhost:5432/process"},
                clear=True,
            ):
                self.assertEqual(
                    load_database_url(env_path),
                    "postgresql://process@localhost:5432/process",
                )

    def test_root_env_path_resolves_from_service_location(self):
        self.assertEqual(
            ROOT_ENV_PATH,
            Path(__file__).resolve().parents[3] / ".env",
        )

    def test_loader_uses_explicit_env_file_without_ai_service_env(self):
        with tempfile.TemporaryDirectory() as directory:
            env_path = Path(directory) / ".env"
            env_path.write_text(
                "DATABASE_URL=postgresql://file@localhost:5432/file\n",
                encoding="utf-8",
            )

            with patch.dict(os.environ, {}, clear=True):
                self.assertEqual(
                    load_database_url(env_path),
                    "postgresql://file@localhost:5432/file",
                )

    def test_missing_environment_configuration_has_clear_error(self):
        with tempfile.TemporaryDirectory() as directory:
            missing_path = Path(directory) / "missing.env"

            with patch.dict(os.environ, {}, clear=True):
                with self.assertRaisesRegex(RuntimeError, "DATABASE_URL"):
                    load_database_url(missing_path)

    def test_non_public_schema_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "schema must be public"):
            sqlalchemy_database_url(
                "postgresql://user@localhost:5432/app?schema=private",
            )

    def test_uppercase_public_schema_is_rejected(self):
        with self.assertRaises(ValueError):
            sqlalchemy_database_url(
                "postgresql://user@localhost:5432/app?schema=PUBLIC",
            )

    def test_invalid_url_is_rejected_without_leaking_credentials(self):
        with self.assertRaises(ArgumentError) as context:
            sqlalchemy_database_url(
                "postgresql://user:test-password@host:badport/db",
            )

        message = str(context.exception)
        self.assertNotIn("test-password", message)
        self.assertNotIn("postgresql://", message)


if __name__ == "__main__":
    unittest.main()
