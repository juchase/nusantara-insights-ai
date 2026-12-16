export const UPLOAD_BATCH_SIZE = 50;
export const UPLOAD_BATCH_LEASE_MS = 5 * 60 * 1000;

const SENTIMENT_SUMMARY_FIELDS = [
  "attempted",
  "analyzedByAi",
  "fallbackNeutral",
  "fallbackByReason",
];
const UNSAFE_FALLBACK_REASON_KEYS = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isMalformedFallbackReasonKey(reason) {
  return (
    typeof reason !== "string" ||
    reason.trim() === "" ||
    UNSAFE_FALLBACK_REASON_KEYS.has(reason)
  );
}

function emptyBatchSentimentSummary() {
  return {
    attempted: 0,
    analyzedByAi: 0,
    fallbackNeutral: 0,
    fallbackByReason: {},
  };
}

/**
 * Normalize a stored or incoming per-batch sentiment summary.
 * Legacy NULL and malformed/inconsistent values safely become zero.
 */
export function normalizeBatchSentimentSummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return emptyBatchSentimentSummary();
  }
  if (SENTIMENT_SUMMARY_FIELDS.some((field) => !hasOwn(value, field))) {
    return emptyBatchSentimentSummary();
  }
  const attempted = nonNegativeInteger(value.attempted);
  const analyzedByAi = nonNegativeInteger(value.analyzedByAi);
  const fallbackNeutral = nonNegativeInteger(value.fallbackNeutral);
  if (
    attempted === null ||
    analyzedByAi === null ||
    fallbackNeutral === null ||
    attempted !== analyzedByAi + fallbackNeutral
  ) {
    return emptyBatchSentimentSummary();
  }
  const rawReasons = value.fallbackByReason;
  if (
    !rawReasons ||
    typeof rawReasons !== "object" ||
    Array.isArray(rawReasons)
  ) {
    return emptyBatchSentimentSummary();
  }
  const fallbackByReason = {};
  let reasonTotal = 0;
  for (const [reason, count] of Object.entries(rawReasons)) {
    if (isMalformedFallbackReasonKey(reason)) {
      return emptyBatchSentimentSummary();
    }
    const normalizedCount = nonNegativeInteger(count);
    if (normalizedCount === null) {
      return emptyBatchSentimentSummary();
    }
    if (normalizedCount === 0) continue;
    fallbackByReason[reason] = normalizedCount;
    reasonTotal += normalizedCount;
  }
  if (reasonTotal !== fallbackNeutral) {
    return emptyBatchSentimentSummary();
  }
  return { attempted, analyzedByAi, fallbackNeutral, fallbackByReason };
}

/**
 * Validate a summary before it is persisted. Throws instead of silently
 * storing a summary that violates attempted = analyzedByAi + fallbackNeutral.
 */
export function validateBatchSentimentSummary(value) {
  const invalid = () => new TypeError("UPLOAD_SENTIMENT_SUMMARY_INVALID");
  const isPlainObject = (candidate) =>
    candidate !== null &&
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    Object.prototype.toString.call(candidate) === "[object Object]";

  if (!isPlainObject(value)) throw invalid();
  const allowedFields = new Set([
    "attempted",
    "analyzedByAi",
    "fallbackNeutral",
    "fallbackByReason",
  ]);
  if (Object.keys(value).some((key) => !allowedFields.has(key))) {
    throw invalid();
  }
  for (const field of ["attempted", "analyzedByAi", "fallbackNeutral"]) {
    if (!hasOwn(value, field) || nonNegativeInteger(value[field]) === null) {
      throw invalid();
    }
  }
  if (!hasOwn(value, "fallbackByReason") || !isPlainObject(value.fallbackByReason)) {
    throw invalid();
  }
  if (value.attempted !== value.analyzedByAi + value.fallbackNeutral) {
    throw invalid();
  }

  const fallbackByReason = {};
  let reasonTotal = 0;
  for (const [reason, count] of Object.entries(value.fallbackByReason)) {
    if (isMalformedFallbackReasonKey(reason) || nonNegativeInteger(count) === null) {
      throw invalid();
    }
    if (count > 0) fallbackByReason[reason] = count;
    reasonTotal += count;
  }
  if (reasonTotal !== value.fallbackNeutral) throw invalid();
  if (value.fallbackNeutral > 0 && Object.keys(fallbackByReason).length === 0) {
    throw invalid();
  }

  return {
    attempted: value.attempted,
    analyzedByAi: value.analyzedByAi,
    fallbackNeutral: value.fallbackNeutral,
    fallbackByReason,
  };
}

export function summarizeCompletedBatchSentiments(batches) {
  const summary = emptyBatchSentimentSummary();
  for (const batch of Array.isArray(batches) ? batches : []) {
    if (!batch || batch.status !== "COMPLETED") continue;
    const normalized = normalizeBatchSentimentSummary(batch.sentimentSummary);
    summary.attempted += normalized.attempted;
    summary.analyzedByAi += normalized.analyzedByAi;
    summary.fallbackNeutral += normalized.fallbackNeutral;
    for (const [reason, count] of Object.entries(normalized.fallbackByReason)) {
      summary.fallbackByReason[reason] =
        (summary.fallbackByReason[reason] ?? 0) + count;
    }
  }
  return summary;
}

/** Build stable checkpoint ranges from parsed CSV records (header is row 1). */
export function buildUploadBatchPlan(records, batchSize = UPLOAD_BATCH_SIZE) {
  if (!Array.isArray(records) || !Number.isInteger(batchSize) || batchSize < 1) {
    throw new TypeError("Invalid upload batch plan input");
  }
  return Array.from({ length: Math.ceil(records.length / batchSize) }, (_, batchNumber) => {
    const items = records.slice(batchNumber * batchSize, (batchNumber + 1) * batchSize);
    const first = items[0]?.sourceRecordNumber;
    const last = items.at(-1)?.sourceRecordNumber;
    if (!Number.isInteger(first) || !Number.isInteger(last) || last < first) {
      throw new TypeError("Upload batch source record range is invalid");
    }
    return {
      batchNumber,
      sourceRecordStart: first,
      sourceRecordEndExclusive: last + 1,
      recordCount: items.length,
      records: items,
    };
  });
}

export function uploadPlanMatches(run, { checksum, datasetType, plan, expectedRecordCount, preRejectedCount }) {
  if (!run || run.checksum !== checksum || run.datasetType !== datasetType
    || run.expectedBatchCount !== plan.length || run.expectedRecordCount !== expectedRecordCount
    || run.preRejectedCount !== preRejectedCount || !Array.isArray(run.batches)
    || run.batches.length !== plan.length) return false;
  return plan.every((expected, index) => {
    const actual = run.batches[index];
    return actual.batchNumber === expected.batchNumber
      && actual.sourceRecordStart === expected.sourceRecordStart
      && actual.sourceRecordEndExclusive === expected.sourceRecordEndExclusive
      && actual.recordCount === expected.recordCount;
  });
}

export function uploadBatchesNeedingClaim(batches) {
  if (!Array.isArray(batches)) return [];
  return batches.filter((batch) => batch.status !== "COMPLETED");
}

export function classifyUploadRecovery(run, now = Date.now()) {
  if (!run || !Array.isArray(run.batches)) return { status: "UNKNOWN", retryAllowed: false };
  if (run.status === "COMPLETED" && run.batches.every((batch) => batch.status === "COMPLETED")) {
    return { status: "COMPLETED", retryAllowed: false };
  }
  const processing = run.batches.filter((batch) => batch.status === "PROCESSING");
  if (processing.some((batch) => batch.leaseExpiresAt === null || batch.leaseExpiresAt === undefined
    || !Number.isFinite(new Date(batch.leaseExpiresAt).getTime()))) {
    return { status: "UNKNOWN", retryAllowed: false };
  }
  const active = processing.some((batch) => new Date(batch.leaseExpiresAt).getTime() > now);
  if (active) return { status: "RUNNING", retryAllowed: false };
  if (run.status === "PROCESSING") return { status: "RESUMABLE", retryAllowed: true };
  return { status: "UNKNOWN", retryAllowed: false };
}

export function summarizeUploadBatches(batches) {
  const summary = { total: batches.length, completed: 0, pending: 0, processing: 0, failed: 0, accepted: 0, rejected: 0, reviewCreated: 0, reviewMatched: 0 };
  for (const batch of batches) {
    if (batch.status === "COMPLETED") summary.completed++;
    else if (batch.status === "PENDING") summary.pending++;
    else if (batch.status === "PROCESSING") summary.processing++;
    else if (batch.status === "FAILED") summary.failed++;
    if (batch.status === "COMPLETED") {
      summary.accepted += batch.acceptedCount;
      summary.rejected += batch.rejectedCount;
      summary.reviewCreated += batch.reviewCreatedCount;
      summary.reviewMatched += batch.reviewMatchedCount;
    }
  }
  return summary;
}

export function uploadTotalsReconcile(run, batches) {
  if (!run || batches.length !== run.expectedBatchCount || batches.some((batch) => batch.status !== "COMPLETED")) return false;
  if (batches.some((batch, index) => batch.batchNumber !== index
    || batch.acceptedCount + batch.rejectedCount !== batch.recordCount)) return false;
  const records = batches.reduce((total, batch) => total + batch.recordCount, 0);
  const accepted = batches.reduce((total, batch) => total + batch.acceptedCount, 0);
  const rejected = batches.reduce((total, batch) => total + batch.rejectedCount, 0);
  return records === run.expectedRecordCount && accepted + rejected === records
    && run.preRejectedCount + accepted + rejected === run.preRejectedCount + run.expectedRecordCount;
}
