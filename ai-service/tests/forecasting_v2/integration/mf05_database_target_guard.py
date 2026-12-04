"""Fail-closed target policy for MF05 PostgreSQL lifecycle integration tests."""

import re

from sqlalchemy.engine import URL, make_url


MF05_TEST_DATABASE_PREFIX = "nusantarainsight_ai_mf05_pgtest_"
MF05_TEST_DATABASE_PORT = 5433
MF05_TEST_DATABASE_USER = "nusantara_mf05_pgtest"
MF05_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1"})
_DATABASE_SUFFIX = re.compile(r"[a-z0-9][a-z0-9_]*\Z")


def validate_mf05_test_database_url(database_url: str | None) -> URL:
    """Validate explicit test target components without connecting or echoing secrets."""
    if not database_url:
        raise ValueError("MF05_TEST_DATABASE_URL harus dikonfigurasi secara eksplisit.")

    try:
        url = make_url(database_url)
    except Exception:
        raise ValueError("MF05_TEST_DATABASE_URL memiliki format yang tidak valid.") from None

    if url.query or "#" in database_url:
        raise ValueError("MF05_TEST_DATABASE_URL tidak boleh memiliki query atau fragment.")
    if url.drivername.split("+", 1)[0] != "postgresql":
        raise ValueError("MF05 integration test hanya menerima PostgreSQL.")
    if url.host not in MF05_LOOPBACK_HOSTS:
        raise ValueError("MF05 integration test hanya menerima host loopback numerik.")
    if url.port != MF05_TEST_DATABASE_PORT:
        raise ValueError("MF05 integration test hanya menerima port test yang disetujui.")
    if url.username != MF05_TEST_DATABASE_USER:
        raise ValueError("MF05 integration test memerlukan role disposable yang disetujui.")
    if not url.password:
        raise ValueError("MF05_TEST_DATABASE_URL harus menyertakan password role test.")

    database = url.database or ""
    if not database.startswith(MF05_TEST_DATABASE_PREFIX):
        raise ValueError("MF05 integration test hanya menerima database disposable MF05.")
    suffix = database[len(MF05_TEST_DATABASE_PREFIX):]
    if not suffix or not _DATABASE_SUFFIX.fullmatch(suffix):
        raise ValueError("Nama database disposable MF05 tidak valid.")

    return url


def validate_mf05_server_identity(identity: dict, target_url: URL) -> None:
    """Validate identity reported by PostgreSQL after a guarded test connection."""
    if (
        identity.get("server_host") not in MF05_LOOPBACK_HOSTS
        or identity.get("server_host") != target_url.host
        or identity.get("server_port") != MF05_TEST_DATABASE_PORT
        or identity.get("database_name") != target_url.database
        or identity.get("current_user") != MF05_TEST_DATABASE_USER
    ):
        raise ValueError("Server PostgreSQL tidak cocok dengan target disposable MF05.")
