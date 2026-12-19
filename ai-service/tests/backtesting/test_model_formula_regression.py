import numpy as np
import pytest

from app.services.backtesting.models.baseline import (
    naive_forecast,
    sma_forecast,
    wma_forecast,
)
from app.services.backtesting.models.intermittent import (
    croston_forecast,
    sba_forecast,
    tsb_forecast,
)


def test_baseline_formulas_are_constant_and_use_recent_window():
    history = [2, 4, 3, 5, 6]
    np.testing.assert_array_equal(naive_forecast(history, 3), [6, 6, 6])
    np.testing.assert_allclose(sma_forecast(history, 2, window=3), [14 / 3, 14 / 3])
    # weights 1..3 on [3, 5, 6] => (3*1 + 5*2 + 6*3) / 6
    np.testing.assert_allclose(wma_forecast(history, 2, window=3), [31 / 6, 31 / 6])


def test_croston_and_sba_match_manual_calculation():
    values = [0, 4, 0, 6]
    croston = croston_forecast(values, 3, alpha=0.5)
    sba = sba_forecast(values, 3, alpha=0.5)

    # Initial interval=2, demand=4; second demand at index 3 updates
    # demand to 5 and interval stays 2 => 2.5.
    np.testing.assert_allclose(croston, [2.5, 2.5, 2.5])
    np.testing.assert_allclose(sba, [1.875, 1.875, 1.875])


def test_all_zero_intermittent_history_returns_zero():
    for forecaster in (croston_forecast, sba_forecast, tsb_forecast):
        values = forecaster([0, 0, 0, 0], 4)
        np.testing.assert_array_equal(values, [0, 0, 0, 0])


def test_tsb_manual_small_input_does_not_double_count_initialization():
    # Standard TSB init: p0=0 (first period), z0=4 (first non-zero demand).
    # y1=4: p=.2, z remains 4; y2=0: p=.16; y3=6: p=.328, z=5.
    # forecast = .328 * 5 = 1.64
    forecast = tsb_forecast([0, 4, 0, 6], 3, alpha=0.5, beta=0.2)
    np.testing.assert_allclose(forecast, [1.64, 1.64, 1.64])


def test_tsb_initialization_starts_from_first_observation_only():
    # p0=1,z0=5; next zero decays p to .8 => 4.0.
    forecast = tsb_forecast([5, 0], 2, alpha=0.5, beta=0.2)
    np.testing.assert_allclose(forecast, [4.0, 4.0])


@pytest.mark.parametrize(
    "forecaster",
    [naive_forecast, sma_forecast, wma_forecast, croston_forecast, sba_forecast, tsb_forecast],
)
def test_models_reject_negative_or_nonfinite_history(forecaster):
    with pytest.raises(ValueError):
        forecaster([1, -1], 2)
    with pytest.raises(ValueError):
        forecaster([1, np.nan], 2)
