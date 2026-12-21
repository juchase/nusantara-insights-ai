
from datetime import date

import pandas as pd
import pytest

from app.services.forecasting_v2.prediction_repository import (
    prepare_daily_history,
    aggregate_weekly_history,
    build_forecast_dates,
    save_predictions,
)


class RecordingDb:
    def __init__(self):
        self.calls = []

    def execute(self, statement, parameters=None):
        self.calls.append((str(statement), parameters))


def _inserted_records(db):
    assert len(db.calls) == 2
    insert_sql, records = db.calls[1]
    assert 'INSERT INTO "Prediction"' in insert_sql
    return records


def test_daily_history_fills_missing_dates():
    df = pd.DataFrame({
        "ds": ["2024-01-01", "2024-01-03"],
        "y": [10, 5],
    })

    result = prepare_daily_history(df)

    assert len(result) == 3
    assert result["y"].tolist() == [10.0, 0.0, 5.0]


def test_daily_history_aggregates_duplicate_dates():
    df = pd.DataFrame({
        "ds": ["2024-01-01", "2024-01-01"],
        "y": [10, 5],
    })

    result = prepare_daily_history(df)

    assert len(result) == 1
    assert result.iloc[0]["y"] == 15


def test_daily_history_clips_negative_sales():
    df = pd.DataFrame({
        "ds": ["2024-01-01", "2024-01-02"],
        "y": [10, -5],
    })

    result = prepare_daily_history(df)

    assert result["y"].tolist() == [10.0, 0.0]


def test_daily_history_drops_all_invalid_rows_without_crashing():
    result = prepare_daily_history(pd.DataFrame({
        "ds": ["bad-date", None],
        "y": [1, "not-a-number"],
    }))

    assert result.empty
    assert list(result.columns) == ["ds", "y"]


def test_save_predictions_omits_unsupported_bounds_as_null():
    db = RecordingDb()

    save_predictions(
        db=db,
        product_id="product-1",
        forecast_dates=[date(2024, 1, 4)],
        forecast_values=[4.5],
        model_version="forecasting_v2:D:naive",
        frequency="D",
    )

    record = _inserted_records(db)[0]
    assert record["pred_upper"] is None
    assert record["pred_lower"] is None


def test_backtesting_preprocessing_matches_production_preprocessing():
    from app.services.backtesting.preprocessing import (
        prepare_daily_data,
        prepare_weekly_data,
    )

    raw_daily = pd.DataFrame({
        "product_id": ["p1", "p1", "p1", "p1", "p1"],
        "ds": ["2024-01-01", "2024-01-01", "2024-01-02", "2024-01-03", "2024-01-07"],
        "y": [2, 3, None, -1, 4],
    })
    production_daily = prepare_daily_history(raw_daily[["ds", "y"]])
    backtest_daily = prepare_daily_data(raw_daily)
    pd.testing.assert_frame_equal(
        backtest_daily[["ds", "y"]].reset_index(drop=True),
        production_daily.reset_index(drop=True),
    )

    production_weekly = aggregate_weekly_history(production_daily)
    backtest_weekly = prepare_weekly_data(backtest_daily)
    pd.testing.assert_frame_equal(
        backtest_weekly[["ds", "y"]].reset_index(drop=True),
        production_weekly.reset_index(drop=True),
    )



def test_weekly_history_uses_iso_monday_to_sunday_buckets():
    daily = pd.DataFrame({
        "ds": pd.date_range("2024-01-01", periods=14, freq="D"),
        "y": [1.0] * 14,
    })

    result = aggregate_weekly_history(daily)

    assert len(result) == 2
    assert result["y"].tolist() == [7.0, 7.0]

    assert result["ds"].tolist() == [
        pd.Timestamp("2024-01-01"),
        pd.Timestamp("2024-01-08"),
    ]


def test_daily_forecast_dates():
    dates = build_forecast_dates(
        last_history_date="2024-01-10",
        frequency="D",
        horizon=7,
    )

    assert len(dates) == 7
    assert str(dates[0]) == "2024-01-11"
    assert str(dates[-1]) == "2024-01-17"


def test_weekly_forecast_dates():
    dates = build_forecast_dates(
        last_history_date="2024-01-08",
        frequency="W",
        horizon=4,
    )

    assert len(dates) == 4
    assert str(dates[0]) == "2024-01-15"
    assert str(dates[-1]) == "2024-02-05"


def test_weekly_forecast_dates_reject_non_monday_history_label():
    with pytest.raises(ValueError, match="harus hari Senin"):
        build_forecast_dates(
            last_history_date="2024-01-10",
            frequency="W",
            horizon=4,
        )


def test_empty_history_returns_empty_dataframe():
    result = prepare_daily_history(
        pd.DataFrame(columns=["ds", "y"])
    )

    assert result.empty


def test_invalid_frequency_is_rejected():
    with pytest.raises(ValueError):
        build_forecast_dates(
            last_history_date="2024-01-10",
            frequency="M",
            horizon=4,
        )


@pytest.mark.parametrize(
    ("frequency", "prediction_date"),
    [
        ("D", date(2024, 1, 4)),
        ("W", date(2024, 1, 8)),
    ],
)
def test_save_predictions_preserves_decimal_values(frequency, prediction_date):
    db = RecordingDb()

    inserted = save_predictions(
        db=db,
        product_id="product-1",
        forecast_dates=[prediction_date],
        forecast_values=[12.345678],
        upper_bounds=[15.678901],
        lower_bounds=[9.012345],
        model_version=f"forecasting_v2:{frequency}:naive",
        frequency=frequency,
    )

    assert inserted == 1
    record = _inserted_records(db)[0]
    assert record["frequency"] == frequency
    assert record["pred_value"] == 12.345678
    assert record["pred_upper"] == 15.678901
    assert record["pred_lower"] == 9.012345


def test_save_predictions_regression_fraction_is_not_rounded_to_zero():
    db = RecordingDb()

    save_predictions(
        db=db,
        product_id="product-1",
        forecast_dates=[date(2024, 1, 4)],
        forecast_values=[0.392857],
        upper_bounds=[0.592857],
        lower_bounds=[0.192857],
        model_version="forecasting_v2:D:naive",
        frequency="D",
    )

    record = _inserted_records(db)[0]
    assert record["pred_value"] == 0.392857
    assert record["pred_value"] != 0
    assert record["pred_upper"] == 0.592857
    assert record["pred_lower"] == 0.192857


def test_save_predictions_writes_complete_forecast_generation_provenance():
    db = RecordingDb()
    provenance = {
        "forecast_generation_id": "generation-1",
        "forecast_stage_id": "stage-1",
        "forecast_input_fingerprint": "a" * 64,
        "successful_attempt_id": "attempt-1",
    }

    save_predictions(
        db=db,
        product_id="product-1",
        forecast_dates=[date(2024, 1, 4)],
        forecast_values=[4.5],
        model_version="forecasting_v2:D:naive",
        frequency="D",
        provenance=provenance,
    )

    insert_sql, records = db.calls[1]
    assert '"forecastGenerationId"' in insert_sql
    assert '"forecastStageId"' in insert_sql
    assert '"forecastInputFingerprint"' in insert_sql
    assert '"successfulAttemptId"' in insert_sql
    assert records[0]["forecast_generation_id"] == "generation-1"
    assert records[0]["forecast_stage_id"] == "stage-1"
    assert records[0]["forecast_input_fingerprint"] == "a" * 64
    assert records[0]["successful_attempt_id"] == "attempt-1"


def test_save_predictions_keeps_manual_forecast_provenance_null():
    db = RecordingDb()
    save_predictions(
        db=db,
        product_id="product-1",
        forecast_dates=[date(2024, 1, 4)],
        forecast_values=[4.5],
        model_version="forecasting_v2:D:naive",
        frequency="D",
    )
    record = db.calls[1][1][0]
    assert record["forecast_generation_id"] is None
    assert record["forecast_stage_id"] is None
    assert record["forecast_input_fingerprint"] is None
    assert record["successful_attempt_id"] is None


def test_save_predictions_rejects_partial_generation_provenance():
    db = RecordingDb()
    with pytest.raises(ValueError, match="provenance harus lengkap"):
        save_predictions(
            db=db,
            product_id="product-1",
            forecast_dates=[date(2024, 1, 4)],
            forecast_values=[4.5],
            model_version="forecasting_v2:D:naive",
            frequency="D",
            provenance={"forecast_generation_id": "generation-1"},
        )
    assert db.calls == []
