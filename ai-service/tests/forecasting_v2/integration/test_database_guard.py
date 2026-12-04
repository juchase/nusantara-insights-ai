import unittest

from database_target_guard import validate_test_database_url


VALID_URL = (
    "postgresql+psycopg://test_role:placeholder@127.0.0.1:5433/"
    "nusantarainsight_ai_mf04_pgtest_run01"
)


class TestDatabaseTargetGuard(unittest.TestCase):
    def test_accepts_explicit_disposable_loopback_target(self):
        parsed = validate_test_database_url(VALID_URL)
        self.assertEqual(parsed.host, "127.0.0.1")
        self.assertEqual(parsed.port, 5433)
        self.assertTrue(parsed.database.startswith("nusantarainsight_ai_mf04_pgtest_"))

    def test_rejects_non_loopback_and_hostname_targets(self):
        for host in ("192.0.2.10", "localhost"):
            with self.subTest(host=host):
                target = VALID_URL.replace("127.0.0.1", host)
                with self.assertRaises(ValueError):
                    validate_test_database_url(target)

    def test_rejects_unapproved_port(self):
        with self.assertRaises(ValueError):
            validate_test_database_url(VALID_URL.replace(":5433/", ":5432/"))

    def test_rejects_non_disposable_database_names(self):
        for database in (
            "some_existing_test",
            "nusantarainsight_ai_mf04_pgtest_",
            "nusantarainsight_ai_mf04_pgtest_bad-name",
        ):
            with self.subTest(database=database):
                prefix_and_path = VALID_URL.rsplit("/", 1)[0]
                with self.assertRaises(ValueError):
                    validate_test_database_url(f"{prefix_and_path}/{database}")

    def test_rejects_missing_target_and_non_postgresql_scheme(self):
        with self.assertRaises(ValueError):
            validate_test_database_url(None)
        with self.assertRaises(ValueError):
            validate_test_database_url(VALID_URL.replace("postgresql+psycopg://", "mysql://"))

    def test_rejects_query_and_fragment_overrides(self):
        for suffix in ("?host=203.0.113.9", "#other-target"):
            with self.subTest(suffix=suffix):
                with self.assertRaises(ValueError):
                    validate_test_database_url(VALID_URL + suffix)


if __name__ == "__main__":
    unittest.main()
