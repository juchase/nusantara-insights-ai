import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  ADAPTIVE_EVALUATION_VERSION,
  STATIC_REGISTRY_EVALUATION_VERSION,
  buildForecastSelectionView,
} from "../../lib/forecast-selection-view.mjs";

const recordedAt = new Date("2026-12-01T10:00:00.000Z");

function selection(overrides = {}) {
  return {
    selectedModel: "sma",
    strategy: "static_registry",
    evaluationStatus: "success",
    evaluationVersion: STATIC_REGISTRY_EVALUATION_VERSION,
    validationMae: 2,
    validationRmse: 3,
    validationWape: 20,
    nPredictions: 4,
    dataPoints: 40,
    evaluatedAt: recordedAt,
    updatedAt: recordedAt,
    ...overrides,
  };
}

test("daily static decision projects the persisted model, metrics, and decision time", () => {
  const view = buildForecastSelectionView(selection(), { modelVersion: "forecasting_v2:D:sma" }, "D");
  assert.equal(view.status, "success");
  assert.equal(view.model_selected, "sma");
  assert.equal(view.model_used, "sma");
  assert.equal(view.strategy, "static_registry");
  assert.equal(view.evaluation_version, STATIC_REGISTRY_EVALUATION_VERSION);
  assert.equal(view.evaluated_at, null);
  assert.equal(view.decision_recorded_at, recordedAt.toISOString());
  assert.equal(view.confidence.score, 80);
});

test("weekly static registry decision is marked stale and its metrics are withheld", () => {
  const view = buildForecastSelectionView(selection(), { modelVersion: "forecasting_v2:W:sma" }, "W");
  assert.equal(view.status, "stale");
  assert.equal(view.model_selected, null);
  assert.equal(view.fallback_used, true);
  assert.equal(view.validation, null);
  assert.equal(view.confidence.reason, "selection_stale");
});

test("current weekly adaptive decision is accepted and fallback is visible", () => {
  const adaptive = selection({
    strategy: "adaptive_selection",
    evaluationVersion: ADAPTIVE_EVALUATION_VERSION,
    evaluatedAt: recordedAt,
  });
  const view = buildForecastSelectionView(adaptive, { modelVersion: "forecasting_v2:W:naive" }, "W");
  assert.equal(view.status, "success");
  assert.equal(view.strategy, "adaptive_selection");
  assert.equal(view.model_selected, "sma");
  assert.equal(view.model_used, "naive");
  assert.equal(view.fallback_used, true);
  assert.equal(view.confidence.reason, "fallback_model_used");
});

test("missing selection reports unavailable instead of implying static selection", () => {
  const view = buildForecastSelectionView(null, { modelVersion: "forecasting_v2:D:naive" }, "D");
  assert.equal(view.status, "unavailable");
  assert.equal(view.model_selected, null);
  assert.equal(view.model_used, "naive");
  assert.equal(view.confidence.reason, "selection_not_persisted");
});

test("reloading selection returns the same persisted decision without reevaluation", () => {
  const row = selection({
    strategy: "adaptive_selection",
    evaluationVersion: ADAPTIVE_EVALUATION_VERSION,
  });
  const prediction = { modelVersion: "forecasting_v2:D:sma" };
  assert.deepEqual(
    buildForecastSelectionView(row, prediction, "D"),
    buildForecastSelectionView(row, prediction, "D"),
  );
});

const generatedAt = new Date("2026-12-02T10:00:00.000Z");

function generation(overrides = {}) {
  return {
    id: "generation-1",
    productId: "product-1",
    frequency: "D",
    createdAt: generatedAt,
    selectionSnapshot: {
      selectionContractVersion: "forecast-selection-v1",
      source: "adaptive_selection",
      selectedModel: "sma",
      strategy: "adaptive_selection",
      evaluationVersion: ADAPTIVE_EVALUATION_VERSION,
      evaluationStatus: "success",
      fallbackPolicy: "none",
      effectiveParameters: {},
    },
    ...overrides,
  };
}

test("prediction linked to a ForecastGeneration uses its matching snapshot and validation row", () => {
  const row = selection({
    strategy: "adaptive_selection",
    evaluationVersion: ADAPTIVE_EVALUATION_VERSION,
  });
  const prediction = {
    productId: "product-1",
    freq: "D",
    modelVersion: "forecasting_v2:D:sma",
    createdAt: generatedAt,
    forecastGenerationId: "generation-1",
  };

  const view = buildForecastSelectionView(row, prediction, "D", generation());

  assert.equal(view.metadata_source, "forecast_generation");
  assert.equal(view.model_selected, "sma");
  assert.equal(view.model_used, "sma");
  assert.equal(view.confidence.score, 80);
  assert.equal(view.validation.wape, 20);
  assert.equal(view.decision_recorded_at, generatedAt.toISOString());
});

test("generation snapshot with a different selection does not reuse latest evaluation metrics", () => {
  const row = selection({
    selectedModel: "ets",
    strategy: "adaptive_selection",
    evaluationVersion: ADAPTIVE_EVALUATION_VERSION,
  });
  const prediction = {
    productId: "product-1",
    freq: "D",
    modelVersion: "forecasting_v2:D:sma",
    createdAt: generatedAt,
    forecastGenerationId: "generation-1",
  };

  const view = buildForecastSelectionView(row, prediction, "D", generation());

  assert.equal(view.model_selected, "sma");
  assert.equal(view.validation, null);
  assert.equal(view.confidence.score, null);
  assert.equal(view.confidence.reason, "validation_metrics_unavailable");
});

test("generation frequency mismatch withholds reliability metadata", () => {
  const prediction = {
    productId: "product-1",
    freq: "D",
    modelVersion: "forecasting_v2:D:sma",
    createdAt: generatedAt,
    forecastGenerationId: "generation-1",
  };

  const view = buildForecastSelectionView(
    selection(),
    prediction,
    "D",
    generation({ frequency: "W" }),
  );

  assert.equal(view.status, "unavailable");
  assert.equal(view.validation, null);
  assert.equal(view.confidence.reason, "generation_snapshot_unavailable");
});

test("selection newer than the linked generation is not reused as validation metadata", () => {
  const row = selection({
    strategy: "adaptive_selection",
    evaluationVersion: ADAPTIVE_EVALUATION_VERSION,
    updatedAt: new Date("2026-12-03T10:00:00.000Z"),
  });
  const prediction = {
    productId: "product-1",
    freq: "D",
    modelVersion: "forecasting_v2:D:sma",
    createdAt: generatedAt,
    forecastGenerationId: "generation-1",
  };

  const view = buildForecastSelectionView(row, prediction, "D", generation());

  assert.equal(view.metadata_source, "forecast_generation");
  assert.equal(view.model_selected, "sma");
  assert.equal(view.validation, null);
  assert.equal(view.confidence.reason, "validation_metrics_unavailable");
});

test("legacy selection newer than the displayed prediction is withheld", () => {
  const row = selection({
    updatedAt: new Date("2026-12-03T10:00:00.000Z"),
  });
  const prediction = {
    modelVersion: "forecasting_v2:D:sma",
    createdAt: new Date("2026-12-02T10:00:00.000Z"),
  };

  const view = buildForecastSelectionView(row, prediction, "D");

  assert.equal(view.status, "stale");
  assert.equal(view.validation, null);
  assert.equal(view.confidence.reason, "selection_newer_than_prediction");
});

test("Python and Next.js recognize the same persisted selection versions", async () => {
  const pythonPolicy = await readFile(new URL("../../ai-service/app/services/forecasting_v2/selection_policy.py", import.meta.url), "utf8");
  assert.ok(pythonPolicy.includes(`STATIC_REGISTRY_EVALUATION_VERSION = "${STATIC_REGISTRY_EVALUATION_VERSION}"`));
  assert.ok(pythonPolicy.includes(`ADAPTIVE_EVALUATION_VERSION = "${ADAPTIVE_EVALUATION_VERSION}"`));
});
