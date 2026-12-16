import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const uploadRouteSource = readFileSync(
  fileURLToPath(new URL("../../app/api/upload-dataset/route.ts", import.meta.url)),
  "utf8",
);
const reviewsRouteSource = readFileSync(
  fileURLToPath(new URL("../../app/api/reviews/route.ts", import.meta.url)),
  "utf8",
);

test("upload sentiment uses the shared URL resolver and standard timeout", () => {
  assert.match(uploadRouteSource, /serviceUrl:\s*resolveSentimentServiceUrl\(\)/);
  assert.match(uploadRouteSource, /timeoutMs:\s*DEFAULT_SENTIMENT_TIMEOUT_MS/);
  assert.doesNotMatch(uploadRouteSource, /timeoutMs:\s*3000/);
  assert.match(reviewsRouteSource, /serviceUrl:\s*resolveSentimentServiceUrl\(\)/);
});

test("upload keeps per-batch attempt/outcome accounting and only persists analyzed canonical sentiment", () => {
  const attempt = uploadRouteSource.indexOf("batchSentimentSummary.attempted += 1");
  const analyze = uploadRouteSource.indexOf("analyzeSentimentInternally({");
  const outcome = uploadRouteSource.indexOf("recordSentimentAnalysisOutcome(", analyze);
  const persist = uploadRouteSource.indexOf("sentiment = sentimentForReviewPersistence(sentimentResult)", outcome);
  assert.notEqual(attempt, -1);
  assert.notEqual(analyze, -1);
  assert.notEqual(outcome, -1);
  assert.notEqual(persist, -1);
  assert.ok(attempt < analyze && analyze < outcome && outcome < persist);
  assert.match(uploadRouteSource, /batchSentimentSummary\.attempted -= 1/);
  assert.match(
    uploadRouteSource,
    /INSERT INTO "Review" \("id", "productId", "reviewText", "rating", "sentiment", "reviewDate", "aspect"\)/,
  );
  assert.match(uploadRouteSource, /\$\{item\.sentiment\}, \$\{item\.date\}/);
});

test("upload keeps SALES validation separate from REVIEW sentiment analysis", () => {
  const reviewBranch = uploadRouteSource.indexOf('if (datasetType === "REVIEW") {');
  const sentimentCall = uploadRouteSource.indexOf("analyzeSentimentInternally({", reviewBranch);
  const salesBranch = uploadRouteSource.indexOf("} else {", sentimentCall);
  const salesValidation = uploadRouteSource.indexOf(
    "if (!isValidSalesQuantity(quantity))",
    salesBranch,
  );
  assert.notEqual(reviewBranch, -1);
  assert.notEqual(sentimentCall, -1);
  assert.notEqual(salesBranch, -1);
  assert.notEqual(salesValidation, -1);
  assert.ok(reviewBranch < sentimentCall && sentimentCall < salesBranch && salesBranch < salesValidation);
  assert.match(uploadRouteSource, /if \(datasetType === "SALES"\) \{[\s\S]*?tx\.sales\.upsert/);
});
