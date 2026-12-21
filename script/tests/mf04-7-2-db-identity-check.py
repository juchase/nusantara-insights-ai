#!/usr/bin/env python3
"""Read-only PostgreSQL identity preflight for MF04.7.2 isolated runtime."""
from __future__ import annotations

import json
import os
import re
import sys
from urllib.parse import unquote, urlsplit

EXPECTED_HOST = "127.0.0.1"
EXPECTED_PORT = 5433
EXPECTED_DATABASE = "nusantarainsight_ai_mf04_pgtest_01"
EXPECTED_ROLE = "nusantara_mf04_pgtest"
EXPECTED_VERSION_NUM = 180002


def fail(code: str, message: str) -> None:
    print(json.dumps({"ok": False, "error": {"code": code, "message": message}}))
    raise SystemExit(1)


def validate_target(raw_url: str | None) -> tuple[str, dict]:
    if not raw_url or not raw_url.strip():
        fail("MF04_TEST_DATABASE_URL_MISSING", "MF04_TEST_DATABASE_URL is required.")
    value = raw_url.strip()
    if "?" in value or "#" in value:
        fail(
            "MF04_DATABASE_URL_QUERY_OR_FRAGMENT_FORBIDDEN",
            "MF04_TEST_DATABASE_URL must not contain query or fragment parameters.",
        )
    try:
        parts = urlsplit(value)
    except Exception:
        fail("MF04_DATABASE_URL_INVALID", "MF04_TEST_DATABASE_URL is not a valid database URL.")
    if parts.scheme.lower() not in {"postgresql", "postgresql+psycopg2"}:
        fail("MF04_DATABASE_PROTOCOL_INVALID", "MF04_TEST_DATABASE_URL must use PostgreSQL.")
    if parts.hostname != EXPECTED_HOST:
        fail("MF04_DATABASE_HOST_INVALID", "MF04_TEST_DATABASE_URL host must be 127.0.0.1.")
    try:
        port = parts.port
    except ValueError:
        fail("MF04_DATABASE_PORT_INVALID", "MF04_TEST_DATABASE_URL port must be 5433.")
    if port != EXPECTED_PORT:
        fail("MF04_DATABASE_PORT_INVALID", "MF04_TEST_DATABASE_URL port must be 5433.")
    if parts.username is None or unquote(parts.username) != EXPECTED_ROLE:
        fail("MF04_DATABASE_ROLE_INVALID", "MF04_TEST_DATABASE_URL role must be nusantara_mf04_pgtest.")
    if not parts.password or not unquote(parts.password):
        fail("MF04_DATABASE_PASSWORD_MISSING", "MF04_TEST_DATABASE_URL must include a password.")
    raw_database_path = parts.path
    if not raw_database_path.startswith("/") or raw_database_path.startswith("//") or "/" in raw_database_path[1:]:
        fail(
            "MF04_DATABASE_NAME_INVALID",
            "MF04_TEST_DATABASE_URL must contain one exact database path segment.",
        )
    try:
        database_name = unquote(raw_database_path[1:], errors="strict")
    except Exception:
        fail("MF04_DATABASE_NAME_INVALID", "MF04_TEST_DATABASE_URL database path encoding is invalid.")
    if database_name != EXPECTED_DATABASE:
        fail(
            "MF04_DATABASE_NAME_INVALID",
            "MF04_TEST_DATABASE_URL database must be nusantarainsight_ai_mf04_pgtest_01.",
        )
    if parts.query or parts.fragment:
        fail(
            "MF04_DATABASE_URL_QUERY_OR_FRAGMENT_FORBIDDEN",
            "MF04_TEST_DATABASE_URL must not contain query or fragment parameters.",
        )
    normalized = re.sub(r"^postgresql\+psycopg2:", "postgresql:", value, flags=re.IGNORECASE)
    return normalized, {
        "host": EXPECTED_HOST,
        "port": EXPECTED_PORT,
        "database": EXPECTED_DATABASE,
        "role": EXPECTED_ROLE,
    }


def main() -> int:
    try:
        normalized, target = validate_target(os.environ.get("MF04_TEST_DATABASE_URL"))
        import psycopg2  # type: ignore

        connection = None
        try:
            connection = psycopg2.connect(normalized, connect_timeout=5)
            connection.set_session(readonly=True, autocommit=False)
            cursor = connection.cursor()
            try:
                cursor.execute("SET TRANSACTION READ ONLY")
                cursor.execute("SET LOCAL statement_timeout = '5000ms'")
                cursor.execute(
                    """
                    SELECT host(inet_server_addr()),
                           inet_server_port(),
                           current_database(),
                           current_user,
                           current_setting('server_version_num')::integer
                    """
                )
                row = cursor.fetchone()
            finally:
                cursor.close()
            if not row:
                fail("DB_IDENTITY_UNVERIFIED", "PostgreSQL identity query returned no row.")
            server_host, server_port, database_name, current_user, version_num = row
            if (
                server_host != EXPECTED_HOST
                or int(server_port) != EXPECTED_PORT
                or database_name != EXPECTED_DATABASE
                or current_user != EXPECTED_ROLE
                or int(version_num) != EXPECTED_VERSION_NUM
            ):
                fail("DB_IDENTITY_MISMATCH", "PostgreSQL identity does not match the MF04 disposable target.")
            print(
                json.dumps(
                    {
                        "ok": True,
                        "target": target,
                        "identity": {
                            "serverHost": server_host,
                            "serverPort": int(server_port),
                            "database": database_name,
                            "role": current_user,
                            "serverVersionNum": int(version_num),
                        },
                    }
                )
            )
            return 0
        except SystemExit:
            raise
        except Exception:
            fail("DB_IDENTITY_CHECK_FAILED", "PostgreSQL target identity verification failed.")
        finally:
            if connection is not None:
                try:
                    connection.rollback()
                except Exception:
                    pass
                try:
                    connection.close()
                except Exception:
                    pass
    except SystemExit:
        raise
    except Exception:
        fail("DB_IDENTITY_CHECK_FAILED", "PostgreSQL target identity verification failed.")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
