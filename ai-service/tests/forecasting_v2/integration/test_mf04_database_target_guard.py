import pytest

from mf04_database_target_guard import (
    MF04_TEST_DATABASE_USER,
    create_guarded_mf04_engine,
    validate_mf04_server_identity,
    validate_mf04_test_database_url,
)


VALID_URL = (
    "postgresql+psycopg2://nusantara_mf04_pgtest:fake-password@127.0.0.1:5433/"
    "nusantarainsight_ai_mf04_pgtest_run1"
)


def test_accepts_only_explicit_mf04_disposable_target():
    target = validate_mf04_test_database_url(VALID_URL)
    assert target.database == "nusantarainsight_ai_mf04_pgtest_run1"
    assert target.username == MF04_TEST_DATABASE_USER


@pytest.mark.parametrize(
    "database_url",
    [
        None,
        "postgresql://user:fake-password@example.com:5433/nusantarainsight_ai_mf04_pgtest_run1",
        "postgresql://user:fake-password@127.0.0.1:5432/nusantarainsight_ai_mf04_pgtest_run1",
        "postgresql://user:fake-password@127.0.0.1:5433/nusantarainsight_ai",
        "postgresql://user:fake-password@127.0.0.1:5433/nusantarainsight_ai_http_e2e_test",
        "postgresql://wrong_role:fake-password@127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_run1",
        "postgresql://nusantara_mf04_pgtest@127.0.0.1:5433/nusantarainsight_ai_mf04_pgtest_run1",
        "postgresql://nusantara_mf04_pgtest:fake-password@localhost:5433/nusantarainsight_ai_mf04_pgtest_run1",
    ],
)
def test_rejects_non_disposable_or_unvalidated_target(database_url):
    with pytest.raises(ValueError):
        validate_mf04_test_database_url(database_url)


def test_rejects_target_identity_mismatch_without_echoing_target():
    target = validate_mf04_test_database_url(VALID_URL)
    with pytest.raises(ValueError) as error:
        validate_mf04_server_identity(
            {
                "server_host": "127.0.0.1",
                "server_port": 5433,
                "database_name": "nusantarainsight_ai",
                "current_user": "postgres",
            },
            target,
        )
    assert "fake-password" not in str(error.value)


def test_accepts_equivalent_ipv6_loopback_representations():
    target = validate_mf04_test_database_url(
        "postgresql://nusantara_mf04_pgtest:fake-password@"
        "[0:0:0:0:0:0:0:1]:5433/nusantarainsight_ai_mf04_pgtest_run1"
    )
    validate_mf04_server_identity(
        {
            "server_host": "::1",
            "server_port": 5433,
            "database_name": "nusantarainsight_ai_mf04_pgtest_run1",
            "current_user": "nusantara_mf04_pgtest",
        },
        target,
    )


def test_guard_rejects_target_before_engine_or_ddl_fixture_steps():
    called = False

    def engine_factory(*args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("engine factory must not run for a rejected URL")

    with pytest.raises(ValueError):
        create_guarded_mf04_engine(
            "postgresql://nusantara_mf04_pgtest:fake-password@127.0.0.1:5432/"
            "nusantarainsight_ai_mf04_pgtest_run1",
            engine_factory,
        )
    assert not called
