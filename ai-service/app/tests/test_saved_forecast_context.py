from datetime import date, datetime, timezone

from psycopg2.errors import InsufficientPrivilege

from app.services.forecasting_v2 import saved_forecast_context as service


class FakeResult:
    def __init__(self, rows=None, first=None):
        self._rows = rows or []
        self._first = first

    def mappings(self):
        return self

    def all(self):
        return self._rows

    def first(self):
        return self._first

    def fetchall(self):
        return self._rows


class FakeDB:
    def __init__(self, predictions, selection, history):
        self.results = [
            FakeResult(rows=predictions),
            FakeResult(first=selection),
            FakeResult(rows=history),
        ]
        self.queries = []

    def execute(self, statement, *_args, **_kwargs):
        self.queries.append(str(statement))
        return self.results.pop(0)


def test_saved_context_uses_persisted_predictions_without_running_forecast(monkeypatch):
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 11, 27), "predictedSales": 12, "modelVersion": "forecasting_v2:D:sma"},
            {"predictionDate": date(2026, 11, 28), "predictedSales": 14, "modelVersion": "forecasting_v2:D:sma"},
        ],
        selection={
            "selectedModel": "sma", "selectionReason": "daily-registry", "validationMae": 2.0,
            "validationRmse": 3.0, "validationWape": 20.0, "nPredictions": 4,
            "evaluationStatus": "success", "evaluationVersion": "static-registry-v1",
            "strategy": "static_registry", "evaluatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
            "updatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
        },
        history=[(date(2026, 11, 20), 10), (date(2026, 11, 21), 10)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "D")

    assert any('FROM "Prediction"' in query for query in db.queries)
    assert any('FROM "ForecastModelSelection"' in query for query in db.queries)
    assert result["freq"] == "D"
    assert result["model_used"] == "sma"
    assert result["strategy"] == "static_registry"
    assert result["evaluation_version"] == "static-registry-v1"
    assert result["decision_recorded_at"] == "2026-11-27T00:00:00Z"
    assert result["fallback_used"] is False
    assert result["confidence"]["score"] == 80.0
    assert result["forecast_summary"]["avg"] == 13.0
    assert result["forecast"][0]["model_version"] == "forecasting_v2:D:sma"


def test_saved_context_daily_growth_uses_zero_filled_calendar():
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 1), "predictedSales": 10, "modelVersion": "forecasting_v2:D:sma"},
        ],
        selection=None,
        history=[
            (date(2026, 11, 29), 10),
            (date(2026, 12, 1), 10),
        ],
    )

    result = service.load_saved_forecast_context(db, "product-1", "D")

    # Missing 2026-11-30 is a zero-demand day: baseline (10 + 0 + 10) / 3.
    assert result["growth"] == 50.0


def test_saved_context_marks_confidence_unavailable_for_runtime_fallback(monkeypatch):
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 7), "predictedSales": 8, "modelVersion": "forecasting_v2:W:naive"},
        ],
        selection={
            "selectedModel": "tsb", "selectionReason": "weekly-adaptive", "validationMae": 2.0,
            "validationRmse": 3.0, "validationWape": 20.0, "nPredictions": 4,
            "evaluationStatus": "success", "evaluationVersion": "adaptive-iso-week-v2",
            "strategy": "adaptive_selection", "evaluatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
            "updatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
        },
        history=[(date(2026, 11, 16), 7), (date(2026, 11, 23), 8)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "W")

    assert result["fallback_used"] is True
    assert result["strategy"] == "adaptive_selection"
    assert result["confidence"]["score"] is None
    assert result["confidence"]["reason"] == "fallback_model_used"


def test_saved_context_accepts_consistent_weekly_horizon():
    # Equal modelVersion values establish model identity consistency only;
    # Prediction has no generation/run identifier to prove one source run.
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 7), "predictedSales": 8, "modelVersion": "forecasting_v2:W:naive"},
            {"predictionDate": date(2026, 12, 14), "predictedSales": 9, "modelVersion": "forecasting_v2:W:naive"},
        ],
        selection=None,
        history=[(date(2026, 11, 16), 7), (date(2026, 11, 23), 8)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "W")

    assert result["freq"] == "W"
    assert result["model_used"] == "naive"
    assert [point["model_version"] for point in result["forecast"]] == [
        "forecasting_v2:W:naive", "forecasting_v2:W:naive",
    ]


def test_saved_context_rejects_weekly_prediction_date_not_labeled_monday():
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 8), "predictedSales": 8, "modelVersion": "forecasting_v2:W:naive"},
        ],
        selection=None,
        history=[],
    )

    try:
        service.load_saved_forecast_context(db, "product-1", "W")
    except LookupError as exc:
        assert "bukan label Senin ISO week" in str(exc)
    else:
        raise AssertionError("Weekly predictions must use Monday ISO-week labels")


def test_saved_context_keeps_null_model_version_forecast_but_identity_unavailable():
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 1), "predictedSales": 8, "modelVersion": None},
            {"predictionDate": date(2026, 12, 2), "predictedSales": 9, "modelVersion": None},
        ],
        selection={
            "selectedModel": "sma", "selectionReason": "legacy", "validationMae": 2.0,
            "validationRmse": 3.0, "validationWape": 20.0, "nPredictions": 4,
            "evaluationStatus": "success", "evaluationVersion": "static-registry-v1",
            "strategy": "static_registry", "evaluatedAt": None,
            "updatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
        },
        history=[(date(2026, 11, 20), 10)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "D")

    assert len(result["forecast"]) == 2
    assert result["model_used"] == "unavailable"
    assert result["fallback_used"] is True
    assert result["confidence"]["score"] is None


def test_saved_context_keeps_legacy_non_v2_model_but_marks_identity_unavailable():
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 1), "predictedSales": 8, "modelVersion": "moving_average"},
        ],
        selection=None,
        history=[(date(2026, 11, 20), 10)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "D")

    assert len(result["forecast"]) == 1
    assert result["model_used"] == "unavailable"
    assert result["fallback_used"] is True
    assert result["confidence"]["score"] is None


def test_saved_context_rejects_v2_prefix_for_different_frequency():
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 1), "predictedSales": 8, "modelVersion": "forecasting_v2:W:naive"},
        ],
        selection=None,
        history=[(date(2026, 11, 20), 10)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "D")

    assert result["freq"] == "D"
    assert result["model_used"] == "unavailable"
    assert result["fallback_used"] is True
    assert result["confidence"]["score"] is None


def test_saved_context_selection_model_mismatch_cannot_reuse_confidence():
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 1), "predictedSales": 8, "modelVersion": "forecasting_v2:D:ets"},
        ],
        selection={
            "selectedModel": "sma", "selectionReason": "selection-mismatch", "validationMae": 2.0,
            "validationRmse": 3.0, "validationWape": 20.0, "nPredictions": 4,
            "evaluationStatus": "success", "evaluationVersion": "static-registry-v1",
            "strategy": "static_registry", "evaluatedAt": None,
            "updatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
        },
        history=[(date(2026, 11, 20), 10)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "D")

    assert result["forecast"][0]["predicted_sales"] == 8.0
    assert result["fallback_used"] is True
    assert result["confidence"]["score"] is None


def test_saved_context_keeps_stale_selection_unavailable():
    db = FakeDB(
        predictions=[
            {"predictionDate": date(2026, 12, 7), "predictedSales": 8, "modelVersion": "forecasting_v2:W:naive"},
        ],
        selection={
            "selectedModel": "naive", "selectionReason": "old-policy", "validationMae": 2.0,
            "validationRmse": 3.0, "validationWape": 20.0, "nPredictions": 4,
            "evaluationStatus": "success", "evaluationVersion": "old-version",
            "strategy": "adaptive_selection", "evaluatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
            "updatedAt": datetime(2026, 11, 27, tzinfo=timezone.utc),
        },
        history=[(date(2026, 11, 16), 7), (date(2026, 11, 23), 8)],
    )

    result = service.load_saved_forecast_context(db, "product-1", "W")

    assert result["evaluation_status"] == "stale"
    assert result["fallback_used"] is True
    assert result["confidence"]["score"] is None


def test_saved_context_rejects_mixed_model_versions_for_daily_and_weekly():
    for frequency in ("D", "W"):
        first_date, second_date = (
            (date(2026, 12, 1), date(2026, 12, 2))
            if frequency == "D"
            else (date(2026, 12, 7), date(2026, 12, 14))
        )
        db = FakeDB(
            predictions=[
                {"predictionDate": first_date, "predictedSales": 8,
                 "modelVersion": f"forecasting_v2:{frequency}:model-a"},
                {"predictionDate": second_date, "predictedSales": 9,
                 "modelVersion": f"forecasting_v2:{frequency}:model-b"},
            ],
            selection=None,
            history=[],
        )

        try:
            service.load_saved_forecast_context(db, "product-1", frequency)
        except LookupError as exc:
            assert "modelVersion yang tidak konsisten" in str(exc)
        else:
            raise AssertionError(f"Mixed {frequency} model versions must be rejected")


def test_saved_context_rejects_invalid_frequency():
    try:
        service.load_saved_forecast_context(FakeDB([], None, []), "product-1", "M")
    except ValueError as exc:
        assert "Frequency harus D atau W" in str(exc)
    else:
        raise AssertionError("Invalid frequency should be rejected")


def test_saved_context_preserves_empty_forecast_error():
    try:
        service.load_saved_forecast_context(FakeDB([], None, []), "product-1", "D")
    except LookupError as exc:
        assert "belum tersedia" in str(exc)
    else:
        raise AssertionError("An empty saved forecast must remain unavailable")


def test_saved_context_surfaces_prediction_permission_error_clearly():
    class PermissionDeniedDB:
        def execute(self, statement, *_args, **_kwargs):
            if 'FROM "Prediction"' in str(statement):
                raise InsufficientPrivilege("permission denied for table Prediction")
            raise AssertionError("unexpected query after denied Prediction read")

    try:
        service.load_saved_forecast_context(PermissionDeniedDB(), "product-1", "D")
    except InsufficientPrivilege as exc:
        assert "permission denied for table Prediction" in str(exc)
    else:
        raise AssertionError("Prediction permission errors must not be swallowed")
