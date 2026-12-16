import pytest

from mf05_database_target_guard import (
    MF05_TEST_DATABASE_USER,
    validate_mf05_server_identity,
    validate_mf05_test_database_url,
)


def _url(*, host="127.0.0.1", port=5433, database="nusantarainsight_ai_mf05_pgtest_run1",
         username=MF05_TEST_DATABASE_USER, password="test-only"):
    url_host = f"[{host}]" if ":" in host else host
    return f"postgresql://{username}:{password}@{url_host}:{port}/{database}"


def test_accepts_explicit_disposable_mf05_target():
    target = validate_mf05_test_database_url(_url())
    assert target.host == "127.0.0.1"
    assert target.port == 5433
    assert target.database == "nusantarainsight_ai_mf05_pgtest_run1"
    assert target.username == MF05_TEST_DATABASE_USER


def test_accepts_ipv6_loopback_target():
    target = validate_mf05_test_database_url(_url(host="::1"))
    assert target.host == "::1"


@pytest.mark.parametrize("kwargs", [
    {"host": "db.example.test"},
    {"host": "127.0.0.2"},
    {"port": 5432},
    {"port": 5434},
    {"database": "nusantarainsight_ai_mf04_pgtest_run1"},
    {"database": "nusantarainsight_ai_mf05_pgtest_"},
    {"username": "postgres"},
    {"password": ""},
])
def test_rejects_non_disposable_or_unapproved_target(kwargs):
    with pytest.raises(ValueError):
        validate_mf05_test_database_url(_url(**kwargs))


@pytest.mark.parametrize("suffix", ["?sslmode=disable", "#fragment"])
def test_rejects_query_and_fragment(suffix):
    with pytest.raises(ValueError):
        validate_mf05_test_database_url(_url() + suffix)


def test_rejects_missing_target():
    with pytest.raises(ValueError):
        validate_mf05_test_database_url(None)


def test_server_identity_must_match_validated_url():
    target = validate_mf05_test_database_url(_url())
    validate_mf05_server_identity({
        "server_host": "127.0.0.1",
        "server_port": 5433,
        "database_name": "nusantarainsight_ai_mf05_pgtest_run1",
        "current_user": MF05_TEST_DATABASE_USER,
    }, target)


@pytest.mark.parametrize("field,value", [
    ("server_host", "10.0.0.4"),
    ("server_port", 5432),
    ("database_name", "postgres"),
    ("current_user", "postgres"),
])
def test_rejects_mismatched_server_identity(field, value):
    target = validate_mf05_test_database_url(_url())
    identity = {
        "server_host": "127.0.0.1",
        "server_port": 5433,
        "database_name": "nusantarainsight_ai_mf05_pgtest_run1",
        "current_user": MF05_TEST_DATABASE_USER,
    }
    identity[field] = value
    with pytest.raises(ValueError):
        validate_mf05_server_identity(identity, target)
