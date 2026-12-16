"""Fail-closed target policy for MF04 PostgreSQL integration tests."""

import ipaddress
import re

from sqlalchemy.engine import URL, make_url


MF04_TEST_DATABASE_PREFIX = "nusantarainsight_ai_mf04_pgtest_"
MF04_TEST_DATABASE_PORT = 5433
MF04_TEST_DATABASE_USER = "nusantara_mf04_pgtest"
_DATABASE_SUFFIX = re.compile(r"[a-z0-9][a-z0-9_]*\Z")
_PROTECTED_DATABASES = frozenset(
    {
        "nusantarainsight_ai",
        "nusantarainsight_ai_http_e2e_test",
        "nusantarainsight_ai_migration_test",
        "nusantarainsight_ai_migration_restore_check",
        "nusantarainsight_ai_test",
    }
)


def validate_mf04_test_database_url(database_url: str | None) -> URL:
    """Validate target components before opening a socket; never echo the URL."""
    if not database_url:
        raise ValueError("TEST_DATABASE_URL harus dikonfigurasi secara eksplisit.")

    try:
        url = make_url(database_url)
    except Exception:
        raise ValueError("TEST_DATABASE_URL memiliki format yang tidak valid.") from None

    if url.query or "#" in database_url:
        raise ValueError("TEST_DATABASE_URL tidak boleh memiliki query atau fragment.")
    if url.drivername.split("+", 1)[0] != "postgresql":
        raise ValueError("MF04 integration test hanya menerima PostgreSQL.")
    try:
        is_loopback = ipaddress.ip_address(url.host or "").is_loopback
    except ValueError:
        is_loopback = False
    if not is_loopback:
        raise ValueError("MF04 integration test hanya menerima alamat IP loopback.")
    if url.port != MF04_TEST_DATABASE_PORT:
        raise ValueError("MF04 integration test hanya menerima port test yang disetujui.")
    if url.username != MF04_TEST_DATABASE_USER:
        raise ValueError("MF04 integration test memerlukan role disposable MF04.")
    if not url.password:
        raise ValueError("TEST_DATABASE_URL harus memakai autentikasi role test.")

    database = url.database or ""
    if database in _PROTECTED_DATABASES or not database.startswith(MF04_TEST_DATABASE_PREFIX):
        raise ValueError("MF04 integration test hanya menerima database disposable MF04.")
    suffix = database[len(MF04_TEST_DATABASE_PREFIX):]
    if not suffix or not _DATABASE_SUFFIX.fullmatch(suffix):
        raise ValueError("Nama database disposable MF04 tidak valid.")

    return url


def create_guarded_mf04_engine(database_url: str | None, engine_factory):
    """Validate the URL before invoking SQLAlchemy's lazy engine factory."""
    target_url = validate_mf04_test_database_url(database_url)
    try:
        engine = engine_factory(
            database_url,
            pool_pre_ping=True,
            hide_parameters=True,
        )
    except Exception:
        raise ValueError("Gagal menyiapkan engine target disposable MF04.") from None
    return engine, target_url


def validate_mf04_server_identity(identity: dict, target_url: URL) -> None:
    """Verify PostgreSQL-reported endpoint, database, and role before any DDL."""
    try:
        target_host = ipaddress.ip_address(target_url.host or "")
        server_host = ipaddress.ip_address(identity.get("server_host") or "")
    except ValueError:
        target_host = None
        server_host = None

    if (
        target_host is None
        or not target_host.is_loopback
        or server_host is None
        or not server_host.is_loopback
        or server_host != target_host
        or identity.get("server_port") != MF04_TEST_DATABASE_PORT
        or identity.get("database_name") != target_url.database
        or identity.get("current_user") != MF04_TEST_DATABASE_USER
    ):
        raise ValueError("Identitas server PostgreSQL tidak cocok dengan target disposable MF04.")
