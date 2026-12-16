from datetime import date
from pathlib import Path
import unittest

from app.services.forecasting_v2.prediction_lock import (
    acquire_prediction_generation_locks,
    prediction_generation_lock_key,
)
from app.services.forecasting_v2.prediction_repository import save_predictions


class RecordingDb:
    def __init__(self):
        self.calls = []

    def execute(self, statement, parameters=None):
        self.calls.append((str(statement), parameters))


class PredictionWriterCompatibilityTests(unittest.TestCase):
    def test_writer_binds_daily_and_weekly_as_explicit_postgres_enum(self):
        for frequency in ("D", "W"):
            with self.subTest(frequency=frequency):
                db = RecordingDb()
                inserted = save_predictions(
                    db,
                    "product-1",
                    [date(2026, 1, 5)],
                    [12],
                    f"forecasting_v2:{frequency}:naive",
                    frequency,
                )

                self.assertEqual(inserted, 1)
                self.assertEqual(len(db.calls), 2)
                delete_sql, delete_params = db.calls[0]
                insert_sql, insert_params = db.calls[1]
                self.assertIn('"freq" = CAST(:frequency AS "ForecastFrequency")', delete_sql)
                self.assertIn('CAST(:frequency AS "ForecastFrequency")', insert_sql)
                self.assertEqual(delete_params["frequency"], frequency)
                self.assertEqual(insert_params[0]["frequency"], frequency)

    def test_lock_keys_are_stable_and_frequency_scoped(self):
        self.assertEqual(
            prediction_generation_lock_key("product-1", "D"),
            prediction_generation_lock_key("product-1", "D"),
        )
        self.assertNotEqual(
            prediction_generation_lock_key("product-1", "D"),
            prediction_generation_lock_key("product-1", "W"),
        )
        self.assertNotEqual(
            prediction_generation_lock_key("product-1", "D"),
            prediction_generation_lock_key("product-2", "D"),
        )

    def test_lock_acquisition_sets_read_committed_and_orders_multiple_frequencies(self):
        db = RecordingDb()
        acquire_prediction_generation_locks(db, "product-1", ("W", "D"))

        sql = [call[0] for call in db.calls]
        self.assertEqual(sql[0], "SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        self.assertEqual(sql[1], "SET LOCAL lock_timeout = '110s'")
        self.assertEqual(sql[2:], [
            "SELECT pg_advisory_xact_lock(:lock_key)",
            "SELECT pg_advisory_xact_lock(:lock_key)",
        ])
        keys = [call[1]["lock_key"] for call in db.calls[2:]]
        self.assertEqual(
            keys,
            [
                prediction_generation_lock_key("product-1", "D"),
                prediction_generation_lock_key("product-1", "W"),
            ],
        )

    def test_invalid_frequency_fails_before_database_calls(self):
        db = RecordingDb()
        with self.assertRaises(ValueError):
            acquire_prediction_generation_locks(db, "product-1", ("M",))
        self.assertEqual(db.calls, [])

    def test_prediction_readers_use_the_declared_frequency_type(self):
        repo_root = Path(__file__).resolve().parents[3]
        for relative in (
            "ai-service/app/services/forecasting_v2/saved_forecast_context.py",
            "ai-service/app/services/aggregation_service.py",
        ):
            source = (repo_root / relative).read_text(encoding="utf-8")
            expected_cast = (
                'CAST(:frequency AS "ForecastFrequency")'
                if "saved_forecast_context" in relative
                else 'CAST(:freq AS "ForecastFrequency")'
            )
            self.assertIn(expected_cast, source)

    def test_legacy_writer_scopes_every_replacement_and_insert_to_frequency(self):
        repo_root = Path(__file__).resolve().parents[3]
        source = (repo_root / "ai-service/app/services/demand_service.py").read_text(encoding="utf-8")
        self.assertEqual(source.count('DELETE FROM "Prediction"'), 3)
        self.assertEqual(source.count('CAST(:frequency AS "ForecastFrequency")'), 6)
        self.assertIn('"frequency": freq', source)
        self.assertIn('"frequency": "D"', source)
        self.assertIn('"frequency": "W"', source)
        self.assertIn('acquire_prediction_generation_locks(db, product_id, ("D", "W"))', source)

    def test_v2_lock_precedes_input_reads_and_generation(self):
        repo_root = Path(__file__).resolve().parents[3]
        source = (repo_root / "ai-service/app/services/forecasting_v2/forecast_service.py").read_text(encoding="utf-8")
        lock_at = source.index("acquire_prediction_generation_locks(db, product_id, (frequency,))")
        first_input_at = source.index("sales_product = db.execute")
        history_at = source.index("get_daily_sales_history(db, product_id)")
        generation_at = source.index("generate_forecast(product_id")
        self.assertLess(lock_at, first_input_at)
        self.assertLess(lock_at, history_at)
        self.assertLess(lock_at, generation_at)

    def test_legacy_http_routes_are_deprecated_without_invoking_writer(self):
        repo_root = Path(__file__).resolve().parents[3]
        next_route = (repo_root / "app/api/predict-demand/route.ts").read_text(encoding="utf-8")
        fastapi_route = (repo_root / "ai-service/app/routes/demand.py").read_text(encoding="utf-8")
        for source in (next_route, fastapi_route):
            self.assertIn("FORECAST_V2_REQUIRED", source)
            self.assertIn("410", source)
        self.assertNotIn("requestInternalService", next_route)
        self.assertNotIn("predict_and_save", fastapi_route)


if __name__ == "__main__":
    unittest.main()
