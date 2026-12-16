
from datetime import date, datetime
from uuid import uuid4

from sqlalchemy import text

from app.services.forecasting_v2.prediction_repository import (
    get_daily_sales_history,
    save_predictions,
)


def insert_prediction(
    db_session,
    product_id: str,
    frequency: str,
    prediction_date: date,
    predicted_sales: int | float,
) -> None:
    db_session.execute(
        text("""
            INSERT INTO "Prediction" (
                "id",
                "productId",
                "predictionDate",
                "predictedSales",
                "modelVersion",
                "freq"
            )
            VALUES (
                :id,
                :product_id,
                :prediction_date,
                :predicted_sales,
                :model_version,
                CAST(:frequency AS "ForecastFrequency")
            )
        """),
        {
            "id": str(uuid4()),
            "product_id": product_id,
            "prediction_date": prediction_date,
            "predicted_sales": predicted_sales,
            "model_version": "test_old",
            "frequency": frequency,
        },
    )


def get_predictions(db_session, product_id: str):
    return db_session.execute(
        text("""
            SELECT "freq", "predictedSales"
            FROM "Prediction"
            WHERE "productId" = :product_id
            ORDER BY "freq"
        """),
        {"product_id": product_id},
    ).fetchall()


def test_get_daily_sales_history_from_postgres(
    db_session,
    test_product,
):
    product_id = test_product

    db_session.execute(
        text("""
            INSERT INTO "Sales" (
                "id",
                "productId",
                "date",
                "quantity"
            )
            VALUES
                (:id1, :product_id, :date1, 5),
                (:id2, :product_id, :date2, 3),
                (:id3, :product_id, :date3, 4)
        """),
        {
            "id1": str(uuid4()),
            "id2": str(uuid4()),
            "id3": str(uuid4()),
            "product_id": product_id,
            "date1": datetime(2024, 1, 1, 8, 0),
            "date2": datetime(2024, 1, 1, 15, 0),
            "date3": datetime(2024, 1, 3, 10, 0),
        },
    )

    result = get_daily_sales_history(
        db=db_session,
        product_id=product_id,
    )

    assert len(result) == 3
    assert result["y"].tolist() == [8.0, 0.0, 4.0]


def test_save_predictions_to_postgres(
    db_session,
    test_product,
):
    product_id = test_product

    inserted = save_predictions(
        db=db_session,
        product_id=product_id,
        forecast_dates=[
            date(2024, 1, 4),
            date(2024, 1, 5),
        ],
        forecast_values=[10.0, 12.0],
        model_version="forecasting_v2:D:naive",
        frequency="D",
    )

    assert inserted == 2

    rows = db_session.execute(
        text("""
            SELECT
                "predictedSales",
                "modelVersion"
            FROM "Prediction"
            WHERE "productId" = :product_id
              AND "freq" = 'D'
            ORDER BY "predictionDate"
        """),
        {"product_id": product_id},
    ).fetchall()

    assert len(rows) == 2
    assert [row[0] for row in rows] == [10, 12]

    assert all(
        row[1] == "forecasting_v2:D:naive"
        for row in rows
    )


def test_save_predictions_preserves_decimal_precision_for_daily_and_weekly(
    db_session,
    test_product,
):
    product_id = test_product
    cases = [
        ("D", date(2024, 3, 1), 0.392857, 0.592857, 0.192857),
        ("W", date(2024, 3, 4), 12.345678, 15.678901, 9.012345),
    ]

    for frequency, prediction_date, predicted, upper, lower in cases:
        inserted = save_predictions(
            db=db_session,
            product_id=product_id,
            forecast_dates=[prediction_date],
            forecast_values=[predicted],
            upper_bounds=[upper],
            lower_bounds=[lower],
            model_version=f"forecasting_v2:{frequency}:naive",
            frequency=frequency,
        )
        assert inserted == 1

    rows = db_session.execute(
        text("""
            SELECT
                "freq",
                "predictedSales",
                "upperBound",
                "lowerBound"
            FROM "Prediction"
            WHERE "productId" = :product_id
            ORDER BY "freq"
        """),
        {"product_id": product_id},
    ).fetchall()

    assert len(rows) == 2
    daily, weekly = rows
    assert daily[0] == "D"
    assert daily[1] != 0
    assert daily[1] == 0.392857
    assert daily[2] == 0.592857
    assert daily[3] == 0.192857
    assert weekly[0] == "W"
    assert weekly[1] == 12.345678
    assert weekly[2] == 15.678901
    assert weekly[3] == 9.012345


def test_save_predictions_binds_postgres_frequency_enum_for_daily_and_weekly(
    db_session,
    test_product,
):
    product_id = test_product
    for frequency, prediction_date in (("D", date(2024, 2, 1)), ("W", date(2024, 2, 5))):
        inserted = save_predictions(
            db=db_session,
            product_id=product_id,
            forecast_dates=[prediction_date],
            forecast_values=[7],
            model_version=f"forecasting_v2:{frequency}:naive",
            frequency=frequency,
        )
        assert inserted == 1

    rows = db_session.execute(
        text('''
            SELECT "freq", "predictionDate"
            FROM "Prediction"
            WHERE "productId" = :product_id
            ORDER BY "freq"
        '''),
        {"product_id": product_id},
    ).fetchall()

    assert [(row[0], row[1].date()) for row in rows] == [
        ("D", date(2024, 2, 1)),
        ("W", date(2024, 2, 5)),
    ]


def test_daily_update_preserves_weekly_predictions(
    db_session,
    test_product,
):
    product_id = test_product

    insert_prediction(
        db_session,
        product_id,
        "D",
        date(2024, 1, 1),
        5,
    )

    insert_prediction(
        db_session,
        product_id,
        "W",
        date(2024, 1, 1),
        50,
    )

    save_predictions(
        db=db_session,
        product_id=product_id,
        forecast_dates=[date(2024, 1, 2)],
        forecast_values=[10],
        model_version="forecasting_v2:D:naive",
        frequency="D",
    )

    rows = get_predictions(db_session, product_id)

    results = {
        row[0]: row[1]
        for row in rows
    }

    assert len(rows) == 2
    assert results["D"] == 10
    assert results["W"] == 50


def test_weekly_update_preserves_daily_predictions(
    db_session,
    test_product,
):
    product_id = test_product

    insert_prediction(
        db_session,
        product_id,
        "D",
        date(2024, 1, 1),
        10,
    )

    insert_prediction(
        db_session,
        product_id,
        "W",
        date(2024, 1, 1),
        50,
    )

    save_predictions(
        db=db_session,
        product_id=product_id,
        forecast_dates=[date(2024, 1, 8)],
        forecast_values=[70],
        model_version="forecasting_v2:W:naive",
        frequency="W",
    )

    rows = get_predictions(db_session, product_id)

    results = {
        row[0]: row[1]
        for row in rows
    }

    assert len(rows) == 2
    assert results["D"] == 10
    assert results["W"] == 70


def test_rollback_restores_previous_predictions(
    db_session,
    test_product,
):
    product_id = test_product

    insert_prediction(
        db_session,
        product_id,
        "D",
        date(2024, 1, 1),
        25,
    )

    db_session.flush()

    nested_transaction = db_session.begin_nested()

    try:
        save_predictions(
            db=db_session,
            product_id=product_id,
            forecast_dates=[date(2024, 1, 2)],
            forecast_values=[100],
            model_version="forecasting_v2:D:naive",
            frequency="D",
        )

        nested_transaction.rollback()

    except Exception:
        if nested_transaction.is_active:
            nested_transaction.rollback()
        raise

    rows = db_session.execute(
        text("""
            SELECT
                "predictionDate",
                "predictedSales"
            FROM "Prediction"
            WHERE "productId" = :product_id
              AND "freq" = 'D'
        """),
        {"product_id": product_id},
    ).fetchall()

    assert len(rows) == 1
    assert rows[0][0].date() == date(2024, 1, 1)
    assert rows[0][1] == 25
