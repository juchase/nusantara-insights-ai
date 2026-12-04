import re

from sqlalchemy.engine import make_url


TEST_DATABASE_PREFIX = "nusantarainsight_ai_mf04_pgtest_"
TEST_DATABASE_PORT = 5433
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1"})
_DATABASE_SUFFIX = re.compile(r"[a-z0-9][a-z0-9_]*\Z")


def validate_test_database_url(database_url: str | None):
    """Validate the explicitly supplied disposable MF-04 target without connecting."""
    if not database_url:
        raise ValueError("TEST_DATABASE_URL belum dikonfigurasi.")

    try:
        url = make_url(database_url)
    except Exception:
        # Do not include the supplied URL in an error; it may contain credentials.
        raise ValueError("TEST_DATABASE_URL memiliki format yang tidak valid.") from None

    if url.query or "#" in database_url:
        raise ValueError("TEST_DATABASE_URL tidak boleh memiliki query atau fragment.")
    if url.drivername.split("+", 1)[0] != "postgresql":
        raise ValueError("Test hanya boleh menggunakan PostgreSQL.")
    if url.host not in LOOPBACK_HOSTS:
        raise ValueError("Test hanya boleh menggunakan host loopback numerik.")
    if url.port != TEST_DATABASE_PORT:
        raise ValueError("Test hanya boleh menggunakan port PostgreSQL test yang disetujui.")
    if not url.username:
        raise ValueError("TEST_DATABASE_URL harus menentukan role test.")

    database = url.database or ""
    if not database.startswith(TEST_DATABASE_PREFIX):
        raise ValueError("Test hanya boleh menggunakan database disposable MF-04.")
    suffix = database[len(TEST_DATABASE_PREFIX):]
    if not suffix or not _DATABASE_SUFFIX.fullmatch(suffix):
        raise ValueError("Nama database disposable MF-04 tidak valid.")

    return url
