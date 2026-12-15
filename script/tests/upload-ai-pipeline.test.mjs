import assert from "node:assert/strict";
import test from "node:test";
import { summarizeUploadAiPipeline } from "../../lib/upload-ai-pipeline.mjs";

test("downstream failures remain visible without changing successful Dataset persistence", () => {
  const summary = summarizeUploadAiPipeline(
    "PROCESSED",
    [{ productId: "review-1", status: "error", category: "missing_secret" }],
    [{
      productId: "sales-1",
      productName: "Product",
      daily: "success",
      weekly: "error",
      insight: "error",
      weeklyFailure: "timeout",
      insightFailure: "upstream_http_error",
    }],
  );

  assert.equal(summary.datasetPersistence, "PROCESSED");
  assert.equal(summary.keywordPipeline.status, "failed");
  assert.equal(summary.keywordPipeline.failed, 1);
  assert.equal(summary.aiPipeline.datasetPersistence, "PROCESSED");
  assert.equal(summary.aiPipeline.status, "partial");
  assert.equal(summary.aiPipeline.forecastDailySuccess, 1);
  assert.equal(summary.aiPipeline.forecastWeeklySuccess, 0);
  assert.equal(summary.aiPipeline.insightSuccess, 0);
  assert.equal(summary.aiPipeline.results[0].weeklyFailure, "timeout");
  assert.equal(summary.aiPipeline.results[0].insightFailure, "upstream_http_error");
});

test("empty downstream scope is reported as not applicable, not a successful AI run", () => {
  const summary = summarizeUploadAiPipeline("PROCESSED", [], []);
  assert.equal(summary.keywordPipeline.status, "not_applicable");
  assert.equal(summary.aiPipeline.status, "not_applicable");
});

test("queued downstream stages are reported as queued without claiming completion", () => {
  const summary = summarizeUploadAiPipeline(
    "PROCESSED",
    [{ productId: "review-1", status: "queued" }],
    [{
      productId: "sales-1",
      productName: "Product",
      daily: "queued",
      weekly: "queued",
      insight: "queued",
    }],
  );
  assert.equal(summary.datasetPersistence, "PROCESSED");
  assert.equal(summary.keywordPipeline.status, "queued");
  assert.equal(summary.keywordPipeline.queued, 1);
  assert.equal(summary.keywordPipeline.success, 0);
  assert.equal(summary.aiPipeline.status, "queued");
  assert.equal(summary.aiPipeline.queued, 1);
  assert.equal(summary.aiPipeline.forecastDailySuccess, 0);
  assert.equal(summary.aiPipeline.forecastWeeklySuccess, 0);
  assert.equal(summary.aiPipeline.insightSuccess, 0);
  assert.equal(summary.aiPipeline.completeSuccess, 0);
});
