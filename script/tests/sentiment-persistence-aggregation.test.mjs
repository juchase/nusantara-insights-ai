import assert from "node:assert/strict";
import test from "node:test";
import { sentimentForReviewPersistence } from "../../lib/internal-sentiment-client.mjs";
import { summarizeSentiments } from "../../lib/sentiment-aggregation.mjs";

test("only valid positive, negative, and neutral predictions are persisted", () => {
  for (const sentiment of ["positive", "negative", "neutral"]) {
    assert.equal(sentimentForReviewPersistence({ status: "analyzed", sentiment }), sentiment);
  }
});

test("service failures, malformed responses, and invalid labels persist as NULL", () => {
  const failedOutcomes = [
    { status: "fallback", reason: "service_unavailable" },
    { status: "fallback", reason: "invalid_response" },
    { status: "fallback", reason: "authentication_rejected" },
    { status: "analyzed", sentiment: "netral" },
    { status: "analyzed", sentiment: "unknown" },
    null,
    {},
  ];
  for (const outcome of failedOutcomes) {
    assert.equal(sentimentForReviewPersistence(outcome), null);
  }
});

test("dashboard sentiment counts and percentages exclude NULL and unknown labels", () => {
  const summary = summarizeSentiments([
    { sentiment: "positive" },
    { sentiment: "positive" },
    { sentiment: "negative" },
    { sentiment: "neutral" },
    { sentiment: null },
    { sentiment: "unknown" },
  ]);

  assert.deepEqual(summary, {
    counts: { positive: 2, neutral: 1, negative: 1 },
    analyzedTotal: 4,
    percentages: { positive: 50, neutral: 25, negative: 25 },
  });
});

test("dashboard sentiment percentages are zero when there are no valid labels", () => {
  assert.deepEqual(
    summarizeSentiments([{ sentiment: null }, { sentiment: "unknown" }]),
    {
      counts: { positive: 0, neutral: 0, negative: 0 },
      analyzedTotal: 0,
      percentages: { positive: 0, neutral: 0, negative: 0 },
    },
  );
});
