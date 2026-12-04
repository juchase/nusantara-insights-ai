import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildUploadFinalization,
  classifyExistingUpload,
  effectiveUploadStatus,
  isUploadOutcomeUnknown,
  runOptionalUploadAction,
  UPLOAD_STALE_AFTER_MS,
} from "../../lib/dataset-upload-lifecycle.mjs";

const uploadRouteSource = readFileSync(fileURLToPath(new URL("../../app/api/upload-dataset/route.ts", import.meta.url)), "utf8");
const uploadPageSource = readFileSync(fileURLToPath(new URL("../../app/dashboard/upload/page.tsx", import.meta.url)), "utf8");
const datasetStatusSource = readFileSync(fileURLToPath(new URL("../../app/api/datasets/[datasetId]/route.ts", import.meta.url)), "utf8");
const uploadPipelineSource = readFileSync(fileURLToPath(new URL("../../lib/upload-ai-pipeline.mjs", import.meta.url)), "utf8");

test("same request ID and file returns existing upload state instead of starting another write", () => {
  const now = Date.now();
  assert.equal(classifyExistingUpload({ type: "SALES", checksum: "abc", status: "PROCESSING", updatedAt: new Date(now - 1000) }, { type: "SALES", checksum: "abc", now }), "processing");
  assert.equal(classifyExistingUpload({ type: "SALES", checksum: "abc", status: "PROCESSED" }, { type: "SALES", checksum: "abc" }), "existing");
  assert.equal(classifyExistingUpload({ type: "SALES", checksum: "abc", status: "FAILED" }, { type: "SALES", checksum: "different" }), "conflict");
  assert.equal(classifyExistingUpload(null, { type: "SALES", checksum: "abc" }), "not_found");
});

test("stale processing uploads are reported UNKNOWN and never classified as failed or retryable", () => {
  const now = Date.now();
  const stale = { id: "upload-1", type: "SALES", checksum: "abc", status: "PROCESSING", updatedAt: new Date(now - UPLOAD_STALE_AFTER_MS - 1) };
  assert.equal(isUploadOutcomeUnknown(stale, now), true);
  assert.equal(effectiveUploadStatus(stale, now), "UNKNOWN");
  assert.equal(classifyExistingUpload(stale, { type: "SALES", checksum: "abc", now }), "unknown");
  assert.equal(classifyExistingUpload({ ...stale, updatedAt: new Date(now) }, { type: "SALES", checksum: "abc", now }), "processing");
});

test("stale status response requires operator review and includes read-only observed counts", () => {
  assert.match(datasetStatusSource, /effectiveUploadStatus\(dataset\)/);
  assert.match(datasetStatusSource, /status: "UNKNOWN", persistedStatus: dataset\.status/);
  assert.match(datasetStatusSource, /action: "OPERATOR_REVIEW_REQUIRED"/);
  assert.match(datasetStatusSource, /tx\.product\.count/);
  assert.match(datasetStatusSource, /tx\.review\.count/);
  assert.match(datasetStatusSource, /tx\.sales\.count/);
  assert.match(datasetStatusSource, /tx\.keywordSummary\.count/);
});

test("concurrent lookups of one stale upload all resolve to UNKNOWN without retry authorization", async () => {
  const now = Date.now();
  const stale = { type: "REVIEW", checksum: "same-checksum", status: "PROCESSING", updatedAt: new Date(now - UPLOAD_STALE_AFTER_MS - 1) };
  const results = await Promise.all(Array.from({ length: 12 }, () => Promise.resolve(
    classifyExistingUpload(stale, { type: "REVIEW", checksum: "same-checksum", now }),
  )));
  assert.deepEqual(new Set(results), new Set(["unknown"]));
});

test("upload route authenticates before asking Next.js to parse multipart data", () => {
  const authCheck = uploadRouteSource.indexOf("const session = await getServerSession(authOptions)");
  const multipartParse = uploadRouteSource.indexOf("const formData = await req.formData()");
  assert.notEqual(authCheck, -1);
  assert.notEqual(multipartParse, -1);
  assert.ok(authCheck < multipartParse);
});

test("upload response and UI distinguish Dataset persistence from downstream AI outcomes", () => {
  assert.match(
    uploadRouteSource,
    /summarizeUploadAiPipeline\(\s*finalizedDataset\.status,\s*keywordResults,\s*pipelineResults,?\s*\)/,
  );
  assert.match(uploadPipelineSource, /keywordPipeline:\s*\{/);
  assert.match(uploadPipelineSource, /aiPipeline:\s*\{/);
  assert.match(uploadPipelineSource, /datasetPersistence/);
  assert.match(uploadPageSource, /hanya menunjukkan hasil penyimpanan dataset/);
  assert.match(uploadPageSource, /keywordPipeline\.success/);
  assert.match(uploadPageSource, /aiPipeline\.total/);
});

test("upload finalization uses terminal states and reconciles accepted plus rejected rows", () => {
  assert.deepEqual(buildUploadFinalization({ accepted: 8, total: 10 }), { status: "PARTIAL", rowsAccepted: 8, rowsRejected: 2 });
  assert.deepEqual(buildUploadFinalization({ accepted: 10, total: 10 }), { status: "PROCESSED", rowsAccepted: 10, rowsRejected: 0 });
  assert.deepEqual(buildUploadFinalization({ accepted: 0, total: 10, failedUnexpectedly: true }), { status: "FAILED", rowsAccepted: 0, rowsRejected: 10 });
  assert.deepEqual(buildUploadFinalization({ accepted: 3, total: 10, failedUnexpectedly: true }), { status: "PARTIAL", rowsAccepted: 3, rowsRejected: 7 });
});

test("optional notification failure cannot reject a completed upload response", async () => {
  assert.equal(await runOptionalUploadAction(async () => { throw new Error("notification unavailable"); }), false);
  assert.equal(await runOptionalUploadAction(async () => {}), true);
});
