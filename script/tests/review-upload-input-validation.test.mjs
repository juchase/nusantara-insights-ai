import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyzeSentimentInternally,
  createSentimentAnalysisSummary,
  MAX_SENTIMENT_TEXT_LENGTH,
  recordSentimentAnalysisOutcome,
  SentimentInputError,
  validateSentimentText,
} from "../../lib/internal-sentiment-client.mjs";
import {
  buildUploadBatchPlan,
  summarizeUploadBatches,
  uploadTotalsReconcile,
} from "../../lib/upload-batch-ledger.mjs";

const uploadRouteSource = readFileSync(
  fileURLToPath(new URL("../../app/api/upload-dataset/route.ts", import.meta.url)),
  "utf8",
);

function acceptReviewRecord(row) {
  const rating = Number(row.rating);
  let isValid = Number.isInteger(rating) && rating >= 1 && rating <= 5;
  if (!isValid) return false;
  try {
    validateSentimentText(String(row.reviewtext ?? row.review ?? "").trim());
  } catch (error) {
    if (error instanceof SentimentInputError) return false;
    throw error;
  }
  return true;
}

test("REVIEW parsing rejects invalid sentiment input and keeps valid rows in one batch", async () => {
  const rows = [
    { reviewtext: "  Enak  ", rating: "5", sourceRecordNumber: 2 },
    { reviewtext: "   ", rating: "5", sourceRecordNumber: 3 },
    { reviewtext: "x".repeat(MAX_SENTIMENT_TEXT_LENGTH + 1), rating: "4", sourceRecordNumber: 4 },
    { reviewtext: "\ud800", rating: "4", sourceRecordNumber: 5 },
    { reviewtext: "Bagus", rating: "5", sourceRecordNumber: 6 },
  ];
  const accepted = rows.filter(acceptReviewRecord);
  const preRejectedCount = rows.length - accepted.length;
  const plan = buildUploadBatchPlan(accepted, 50);

  assert.deepEqual(
    accepted.map((row) => row.sourceRecordNumber),
    [2, 6],
  );
  assert.equal(preRejectedCount, 3);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].recordCount, 2);

  const serviceCalls = [];
  const attempts = { total: 0, ...createSentimentAnalysisSummary() };
  const outcomes = await Promise.all(
    accepted.map(async (row) => {
      attempts.total += 1;
      const result = await analyzeSentimentInternally({
        serviceUrl: "http://localhost:8000",
        secret: "test-only-secret",
        text: row.reviewtext.trim(),
        fetchImpl: async (_url, options) => {
          serviceCalls.push(JSON.parse(options.body).text);
          return new Response(JSON.stringify({ sentiment: "positive" }), { status: 200 });
        },
      });
      recordSentimentAnalysisOutcome(attempts, result);
      return result;
    }),
  );

  assert.deepEqual(serviceCalls, ["Enak", "Bagus"]);
  assert.deepEqual(
    outcomes.map((outcome) => outcome.status),
    ["analyzed", "analyzed"],
  );
  assert.deepEqual(attempts, {
    total: 2,
    analyzedByAi: 2,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });

  const run = {
    status: "PROCESSING",
    expectedBatchCount: 1,
    expectedRecordCount: 2,
    preRejectedCount: 3,
  };
  const completedBatch = {
    batchNumber: 0,
    sourceRecordStart: 2,
    sourceRecordEndExclusive: 7,
    recordCount: 2,
    status: "COMPLETED",
    acceptedCount: 2,
    rejectedCount: 0,
    reviewCreatedCount: 2,
    reviewMatchedCount: 0,
    completedAt: new Date(),
  };
  assert.equal(uploadTotalsReconcile(run, [completedBatch]), true);
  assert.equal(
    summarizeUploadBatches([completedBatch]).accepted +
      summarizeUploadBatches([completedBatch]).rejected +
      preRejectedCount,
    rows.length,
  );
});

test("upload route validates REVIEW sentiment before batch planning and isolates defensive errors", () => {
  const validationPosition = uploadRouteSource.indexOf("validateSentimentText(review)");
  const batchPlanPosition = uploadRouteSource.indexOf("const batchPlan = buildUploadBatchPlan");
  assert.notEqual(validationPosition, -1);
  assert.notEqual(batchPlanPosition, -1);
  assert.ok(validationPosition < batchPlanPosition);
  assert.match(
    uploadRouteSource,
    /try \{\s*validateSentimentText\(review\);[\s\S]*?catch \(error: unknown\) \{\s*if \(error instanceof SentimentInputError\) \{\s*isValidReview = false;/,
  );

  const analyzePosition = uploadRouteSource.indexOf("analyzeSentimentInternally({");
  const chunkEnd = uploadRouteSource.indexOf("prepared.push", analyzePosition);
  assert.notEqual(analyzePosition, -1);
  assert.notEqual(chunkEnd, -1);
  const chunkSource = uploadRouteSource.slice(analyzePosition, chunkEnd);
  assert.match(
    chunkSource,
    /catch \(error: unknown\) \{\s*if \(error instanceof SentimentInputError\) \{[\s\S]*?rejected = true;[\s\S]*?\} else \{\s*throw error;/,
  );
  assert.match(
    chunkSource,
    /if \(!rejected && sentimentResult\) \{\s*recordSentimentAnalysisOutcome\(/,
  );
});

test("upload route passes rejected counts to commit and skips rejected rows when persisting", () => {
  assert.match(
    uploadRouteSource,
    /const rejectedCount = prepared\.filter\(\(item\) => item\.rejected\)\.length;/,
  );
  assert.match(uploadRouteSource, /const acceptedCount = prepared\.length - rejectedCount;/);
  assert.match(uploadRouteSource, /acceptedCount,\s*rejectedCount,/);
  assert.match(uploadRouteSource, /if \(item\.rejected\) continue;/g);
  assert.match(uploadRouteSource, /return \{\s*acceptedCount,\s*rejectedCount,/);
  assert.match(uploadRouteSource, /success \+= acceptedCount;/);
});
