import numpy as np
import pytest

from app.services.backtesting.evaluation.metrics import (
    calculate_bias,
    calculate_mae,
    calculate_rmse,
    calculate_wape,
    evaluate_forecast,
)


def test_metrics_match_definitions_including_signed_bias():
    actual = [1, 2, 3]
    predicted = [2, 2, 5]
    assert calculate_mae(actual, predicted) == 1.0
    assert calculate_rmse(actual, predicted) == pytest.approx(np.sqrt(5 / 3))
    assert calculate_wape(actual, predicted) == pytest.approx(50.0)
    # mean(predicted - actual) = (1 + 0 + 2) / 3
    assert calculate_bias(actual, predicted) == pytest.approx(1.0)
    result = evaluate_forecast(actual, predicted)
    assert set(result) == {"mae", "rmse", "wape", "bias"}
    assert result["bias"] == pytest.approx(1.0)


def test_wape_is_undefined_for_zero_actual_total_and_can_exceed_100_percent():
    assert calculate_wape([0, 0, 0], [1, 2, 3]) is None
    # numerator 30, denominator 10 => 300%
    assert calculate_wape([5, 5], [20, 20]) == pytest.approx(300.0)


def test_bias_sign_represents_over_and_under_forecast():
    assert calculate_bias([10], [12]) == pytest.approx(2.0)
    assert calculate_bias([10], [7]) == pytest.approx(-3.0)


def test_metrics_reject_empty_nonfinite_and_negative_inputs():
    for actual, predicted in (
        ([], []),
        ([1], [1, 2]),
        ([1, np.nan], [1, 2]),
        ([-1], [1]),
        ([1], [np.inf]),
    ):
        with pytest.raises(ValueError):
            evaluate_forecast(actual, predicted)
