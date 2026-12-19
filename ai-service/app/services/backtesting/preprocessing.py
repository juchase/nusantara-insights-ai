# app/services/backtesting/preprocessing.py

import pandas as pd

from app.services.forecasting_v2.prediction_repository import (
    aggregate_weekly_history,
    prepare_daily_history,
)


def prepare_daily_data(
    df: pd.DataFrame,
    data_through_date=None,
) -> pd.DataFrame:

    if df.empty:
        return pd.DataFrame(
            columns=["product_id", "ds", "y"]
        )

    result = []

    for product_id, group in df.groupby("product_id"):

        coverage = (
            data_through_date.get(product_id)
            if isinstance(data_through_date, dict)
            else data_through_date
        )
        daily = prepare_daily_history(
            group[["ds", "y"]],
            data_through_date=coverage,
        )

        if daily.empty:
            continue

        product_daily = pd.DataFrame({
            "product_id": product_id,
            "ds": daily["ds"],
            "y": daily["y"],
        })

        result.append(product_daily)

    if not result:
        return pd.DataFrame(
            columns=["product_id", "ds", "y"]
        )

    return pd.concat(
        result,
        ignore_index=True
    )


def prepare_weekly_data(
    daily_df: pd.DataFrame,
    include_partial_weeks: bool = False,
) -> pd.DataFrame:

    if daily_df.empty:
        return pd.DataFrame(
            columns=["product_id", "ds", "y"]
        )

    result = []

    for product_id, group in daily_df.groupby("product_id"):

        weekly = aggregate_weekly_history(
            group[["ds", "y"]],
            include_partial_weeks=include_partial_weeks,
        )

        if weekly.empty:
            continue

        product_weekly = pd.DataFrame({
            "product_id": product_id,
            "ds": weekly["ds"],
            "y": weekly["y"],
        })

        result.append(product_weekly)

    if not result:
        return pd.DataFrame(
            columns=["product_id", "ds", "y"]
        )

    return pd.concat(
        result,
        ignore_index=True
    )
