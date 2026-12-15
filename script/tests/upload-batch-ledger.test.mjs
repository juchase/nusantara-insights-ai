import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUploadBatchPlan,
  classifyUploadRecovery,
  normalizeBatchSentimentSummary,
  summarizeCompletedBatchSentiments,
  summarizeUploadBatches,
  uploadBatchesNeedingClaim,
  uploadPlanMatches,
  uploadTotalsReconcile,
  validateBatchSentimentSummary,
} from "../../lib/upload-batch-ledger.mjs";
import {
  claimUploadBatch,
  commitClaimedUploadBatch,
  markUploadBatchFailed,
  renewUploadBatchLease,
} from "../../lib/upload-batch-persistence.mjs";

function sampleBatches() {
  return [
    {
      batchNumber: 0,
      sourceRecordStart: 2,
      sourceRecordEndExclusive: 4,
      recordCount: 2,
      status: "PENDING",
      acceptedCount: 0,
      rejectedCount: 0,
      reviewCreatedCount: 0,
      reviewMatchedCount: 0,
      leaseExpiresAt: null,
    },
    {
      batchNumber: 1,
      sourceRecordStart: 4,
      sourceRecordEndExclusive: 5,
      recordCount: 1,
      status: "PENDING",
      acceptedCount: 0,
      rejectedCount: 0,
      reviewCreatedCount: 0,
      reviewMatchedCount: 0,
      leaseExpiresAt: null,
    },
  ];
}

test("creates deterministic multi-batch ranges and validates identical retry plans", () => {
  const plan = buildUploadBatchPlan(
    [
      { row: { n: 1 }, sourceRecordNumber: 2 },
      { row: { n: 2 }, sourceRecordNumber: 3 },
      { row: { n: 3 }, sourceRecordNumber: 4 },
    ],
    2,
  );
  assert.deepEqual(
    plan.map(
      ({
        batchNumber,
        sourceRecordStart,
        sourceRecordEndExclusive,
        recordCount,
      }) => ({
        batchNumber,
        sourceRecordStart,
        sourceRecordEndExclusive,
        recordCount,
      }),
    ),
    [
      {
        batchNumber: 0,
        sourceRecordStart: 2,
        sourceRecordEndExclusive: 4,
        recordCount: 2,
      },
      {
        batchNumber: 1,
        sourceRecordStart: 4,
        sourceRecordEndExclusive: 5,
        recordCount: 1,
      },
    ],
  );
  const run = {
    checksum: "abc",
    datasetType: "REVIEW",
    expectedBatchCount: 2,
    expectedRecordCount: 3,
    preRejectedCount: 1,
    batches: sampleBatches(),
  };
  assert.equal(
    uploadPlanMatches(run, {
      checksum: "abc",
      datasetType: "REVIEW",
      plan,
      expectedRecordCount: 3,
      preRejectedCount: 1,
    }),
    true,
  );
  assert.equal(
    uploadPlanMatches(run, {
      checksum: "different",
      datasetType: "REVIEW",
      plan,
      expectedRecordCount: 3,
      preRejectedCount: 1,
    }),
    false,
  );
  assert.equal(
    uploadPlanMatches(run, {
      checksum: "abc",
      datasetType: "REVIEW",
      plan,
      expectedRecordCount: 2,
      preRejectedCount: 2,
    }),
    false,
  );
});

test("classifies active, resumable, completed, and inconsistent upload runs safely", () => {
  const now = Date.now();
  const run = { status: "PROCESSING", batches: sampleBatches() };
  assert.deepEqual(classifyUploadRecovery(run, now), {
    status: "RESUMABLE",
    retryAllowed: true,
  });
  run.batches[0] = {
    ...run.batches[0],
    status: "PROCESSING",
    leaseExpiresAt: new Date(now + 60_000),
  };
  assert.deepEqual(classifyUploadRecovery(run, now), {
    status: "RUNNING",
    retryAllowed: false,
  });
  run.batches[0].leaseExpiresAt = null;
  assert.deepEqual(classifyUploadRecovery(run, now), {
    status: "UNKNOWN",
    retryAllowed: false,
  });
  run.status = "COMPLETED";
  run.batches = sampleBatches().map((batch) => ({
    ...batch,
    status: "COMPLETED",
  }));
  assert.deepEqual(classifyUploadRecovery(run, now), {
    status: "COMPLETED",
    retryAllowed: false,
  });
});

test("retry candidate selection never replays completed batches", () => {
  const batches = sampleBatches();
  batches[0].status = "COMPLETED";
  assert.deepEqual(
    uploadBatchesNeedingClaim(batches).map((batch) => batch.batchNumber),
    [1],
  );
});

test("failed and expired processing batches can be resumed while active leases cannot", () => {
  const now = Date.now();
  const run = {
    status: "PROCESSING",
    batches: [
      { ...sampleBatches()[0], status: "FAILED" },
      {
        ...sampleBatches()[1],
        status: "PROCESSING",
        leaseExpiresAt: new Date(now - 1),
      },
    ],
  };
  assert.deepEqual(classifyUploadRecovery(run, now), {
    status: "RESUMABLE",
    retryAllowed: true,
  });
  run.batches[0].status = "PROCESSING";
  run.batches[0].leaseExpiresAt = new Date(now + 60_000);
  assert.deepEqual(classifyUploadRecovery(run, now), {
    status: "RUNNING",
    retryAllowed: false,
  });
});

test("reconciles checkpoint totals and summarizes only completed batches", () => {
  const run = {
    status: "PROCESSING",
    expectedBatchCount: 2,
    expectedRecordCount: 3,
    preRejectedCount: 2,
  };
  const done = sampleBatches().map((batch) => ({
    ...batch,
    status: "COMPLETED",
    acceptedCount: batch.recordCount,
    completedAt: new Date(),
  }));
  done[0].reviewCreatedCount = 1;
  done[0].reviewMatchedCount = 1;
  assert.equal(uploadTotalsReconcile(run, done), true);
  assert.equal(
    uploadTotalsReconcile(run, [done[0], { ...done[1], acceptedCount: 0 }]),
    false,
  );
  assert.deepEqual(summarizeUploadBatches(done), {
    total: 2,
    completed: 2,
    pending: 0,
    processing: 0,
    failed: 0,
    accepted: 3,
    rejected: 0,
    reviewCreated: 1,
    reviewMatched: 1,
  });
});

test("sentiment summary normalization treats legacy null and malformed values as zero", () => {
  const zero = { attempted: 0, analyzedByAi: 0, fallbackNeutral: 0, fallbackByReason: {} };
  for (const value of [
    null,
    undefined,
    "invalid",
    42,
    [],
    { attempted: 3, analyzedByAi: 2, fallbackNeutral: 0 },
    { attempted: -1, analyzedByAi: 0, fallbackNeutral: 0, fallbackByReason: {} },
    { attempted: 2, analyzedByAi: 1, fallbackNeutral: 1, fallbackByReason: { timeout: 2 } },
  ]) {
    assert.deepEqual(normalizeBatchSentimentSummary(value), zero);
  }
  const valid = {
    attempted: 3,
    analyzedByAi: 2,
    fallbackNeutral: 1,
    fallbackByReason: { timeout: 1 },
  };
  assert.deepEqual(normalizeBatchSentimentSummary(valid), valid);
  assert.deepEqual(validateBatchSentimentSummary(valid), valid);
  assert.throws(
    () => validateBatchSentimentSummary({ attempted: 3, analyzedByAi: 2, fallbackNeutral: 0, fallbackByReason: {} }),
    /UPLOAD_SENTIMENT_SUMMARY_INVALID/,
  );
  assert.throws(
    () => validateBatchSentimentSummary({ attempted: 2, analyzedByAi: 2, fallbackNeutral: 0, fallbackByReason: { timeout: 1 } }),
    /UPLOAD_SENTIMENT_SUMMARY_INVALID/,
  );
});

test("validateBatchSentimentSummary rejects malformed and inconsistent fallbackByReason", () => {
  const invalidCases = [
    {
      attempted: 2,
      analyzedByAi: 1,
      fallbackNeutral: 1,
      fallbackByReason: JSON.parse('{"__proto__":1}'),
    },
    {
      attempted: 2,
      analyzedByAi: 1,
      fallbackNeutral: 1,
      fallbackByReason: { "   ": 1 },
    },
    {
      attempted: 2,
      analyzedByAi: 1,
      fallbackNeutral: 1,
      fallbackByReason: { timeout: "1" },
    },
    {
      attempted: 2,
      analyzedByAi: 1,
      fallbackNeutral: 1,
      fallbackByReason: ["timeout"],
    },
    {
      attempted: 3,
      analyzedByAi: 1,
      fallbackNeutral: 2,
      fallbackByReason: { timeout: 1 },
    },
    {
      attempted: 3,
      analyzedByAi: 2,
      fallbackNeutral: 1,
      fallbackByReason: { timeout: 1, service_unavailable: 1 },
    },
    {
      attempted: 1,
      analyzedByAi: 0,
      fallbackNeutral: 1,
      fallbackByReason: {},
    },
    {
      attempted: 1,
      analyzedByAi: 0,
      fallbackNeutral: 1,
      fallbackByReason: { "": 1 },
    },
    {
      attempted: 1,
      analyzedByAi: 0,
      fallbackNeutral: 1,
    },
  ];
  for (const summary of invalidCases) {
    assert.throws(
      () => validateBatchSentimentSummary(summary),
      (error) =>
        error instanceof TypeError &&
        error.message === "UPLOAD_SENTIMENT_SUMMARY_INVALID",
    );
  }

  const zeroFallback = {
    attempted: 2,
    analyzedByAi: 2,
    fallbackNeutral: 0,
    fallbackByReason: {},
  };
  assert.deepEqual(validateBatchSentimentSummary(zeroFallback), zeroFallback);

  const multipleReasons = {
    attempted: 4,
    analyzedByAi: 2,
    fallbackNeutral: 2,
    fallbackByReason: { timeout: 1, service_unavailable: 1 },
  };
  assert.deepEqual(validateBatchSentimentSummary(multipleReasons), multipleReasons);
});

test("normalizer requires all summary fields and treats unsafe or blank reason keys as malformed", () => {
  const zero = { attempted: 0, analyzedByAi: 0, fallbackNeutral: 0, fallbackByReason: {} };
  assert.deepEqual(
    normalizeBatchSentimentSummary({
      attempted: 3,
      analyzedByAi: 2,
      fallbackNeutral: 0,
    }),
    zero,
  );
  assert.deepEqual(
    normalizeBatchSentimentSummary({
      attempted: 1,
      analyzedByAi: 0,
      fallbackNeutral: 1,
      fallbackByReason: { "   ": 1 },
    }),
    zero,
  );
  assert.deepEqual(
    normalizeBatchSentimentSummary({
      attempted: 1,
      analyzedByAi: 0,
      fallbackNeutral: 1,
      fallbackByReason: JSON.parse('{"__proto__":1}'),
    }),
    zero,
  );
  const valid = {
    attempted: 4,
    analyzedByAi: 2,
    fallbackNeutral: 2,
    fallbackByReason: { timeout: 1, service_unavailable: 1 },
  };
  assert.deepEqual(normalizeBatchSentimentSummary(valid), valid);
  assert.deepEqual(validateBatchSentimentSummary(valid), valid);
  assert.equal(Object.getPrototypeOf(valid.fallbackByReason), Object.prototype);
});

test("completed batch sentiment reconstruction ignores non-completed batches and legacy null summaries", () => {
  const completedA = {
    status: "COMPLETED",
    sentimentSummary: {
      attempted: 50,
      analyzedByAi: 48,
      fallbackNeutral: 2,
      fallbackByReason: { timeout: 1, service_unavailable: 1 },
    },
  };
  const completedB = {
    status: "COMPLETED",
    sentimentSummary: {
      attempted: 2,
      analyzedByAi: 1,
      fallbackNeutral: 1,
      fallbackByReason: { timeout: 1 },
    },
  };
  const legacyCompleted = { status: "COMPLETED", sentimentSummary: null };
  const failed = {
    status: "FAILED",
    sentimentSummary: { attempted: 9, analyzedByAi: 9, fallbackNeutral: 0, fallbackByReason: {} },
  };
  const processing = {
    status: "PROCESSING",
    sentimentSummary: { attempted: 7, analyzedByAi: 7, fallbackNeutral: 0, fallbackByReason: {} },
  };
  assert.deepEqual(
    summarizeCompletedBatchSentiments([completedA, legacyCompleted, completedB, failed, processing]),
    {
      attempted: 52,
      analyzedByAi: 49,
      fallbackNeutral: 3,
      fallbackByReason: { timeout: 2, service_unavailable: 1 },
    },
  );
  assert.deepEqual(summarizeCompletedBatchSentiments([null, "bad", {}]), {
    attempted: 0,
    analyzedByAi: 0,
    fallbackNeutral: 0,
    fallbackByReason: {},
  });
});

test("completed batch with defensively rejected rows still reconciles to recordCount", () => {
  const run = {
    status: "PROCESSING",
    expectedBatchCount: 1,
    expectedRecordCount: 2,
    preRejectedCount: 1,
  };
  const batch = {
    batchNumber: 0,
    sourceRecordStart: 2,
    sourceRecordEndExclusive: 4,
    recordCount: 2,
    status: "COMPLETED",
    acceptedCount: 1,
    rejectedCount: 1,
    reviewCreatedCount: 1,
    reviewMatchedCount: 0,
    completedAt: new Date(),
  };
  assert.equal(uploadTotalsReconcile(run, [batch]), true);
  assert.deepEqual(summarizeUploadBatches([batch]), {
    total: 1,
    completed: 1,
    pending: 0,
    processing: 0,
    failed: 0,
    accepted: 1,
    rejected: 1,
    reviewCreated: 1,
    reviewMatched: 0,
  });
});

test("atomic batch wrapper locks claim, persists rows, and checkpoints before transaction returns", async () => {
  const calls = [];
  const tx = {
    $queryRaw: async () => {
      calls.push("lock");
      return [{ id: "batch-1" }];
    },
    datasetUploadBatch: {
      updateMany: async ({ data }) => {
        calls.push(["checkpoint", data.status]);
        return { count: 1 };
      },
    },
  };
  const prisma = { $transaction: async (callback) => callback(tx) };
  const result = await commitClaimedUploadBatch(
    prisma,
    {
      batchId: "batch-1",
      uploadRunId: "run-1",
      ownerUserId: "owner-1",
      workerToken: "worker-1",
      acceptedCount: 2,
      rejectedCount: 0,
      reviewCreatedCount: 0,
      reviewMatchedCount: 0,
    },
    async () => {
      calls.push("persist");
      return { acceptedCount: 2, reviewCreatedCount: 1 };
    },
  );
  assert.deepEqual(calls, ["lock", "persist", ["checkpoint", "COMPLETED"]]);
  assert.equal(result.committedCheckpoint, true);
});

test("commit stores validated sentimentSummary with the COMPLETED checkpoint", async () => {
  const updates = [];
  const tx = {
    $queryRaw: async () => [{ id: "batch-1" }],
    datasetUploadBatch: {
      updateMany: async ({ data }) => {
        updates.push(data);
        return { count: 1 };
      },
    },
  };
  const prisma = { $transaction: async (callback) => callback(tx) };
  const sentimentSummary = {
    attempted: 2,
    analyzedByAi: 1,
    fallbackNeutral: 1,
    fallbackByReason: { timeout: 1 },
  };
  await commitClaimedUploadBatch(
    prisma,
    {
      batchId: "batch-1",
      uploadRunId: "run-1",
      ownerUserId: "owner-1",
      workerToken: "worker-1",
      acceptedCount: 2,
      rejectedCount: 0,
      reviewCreatedCount: 2,
      reviewMatchedCount: 0,
    },
    async () => ({ acceptedCount: 2, rejectedCount: 0, reviewCreatedCount: 2, reviewMatchedCount: 0, sentimentSummary }),
  );
  assert.equal(updates.length, 1);
  assert.equal(updates[0].status, "COMPLETED");
  assert.deepEqual(updates[0].sentimentSummary, sentimentSummary);
});

test("commit rejects invalid sentimentSummary before checkpoint update", async () => {
  let updates = 0;
  const tx = {
    $queryRaw: async () => [{ id: "batch-1" }],
    datasetUploadBatch: {
      updateMany: async () => {
        updates++;
        return { count: 1 };
      },
    },
  };
  const prisma = { $transaction: async (callback) => callback(tx) };
  await assert.rejects(
    () =>
      commitClaimedUploadBatch(
        prisma,
        {
          batchId: "batch-1",
          uploadRunId: "run-1",
          ownerUserId: "owner-1",
          workerToken: "worker-1",
        },
        async () => ({
          acceptedCount: 1,
          rejectedCount: 0,
          sentimentSummary: { attempted: 2, analyzedByAi: 1, fallbackNeutral: 0, fallbackByReason: {} },
        }),
      ),
    /UPLOAD_SENTIMENT_SUMMARY_INVALID/,
  );
  assert.equal(updates, 0);
});

test("lost claim and persistence error prevent checkpoint update", async () => {
  let checkpoints = 0;
  const makePrisma = (owned) => ({
    $transaction: async (callback) =>
      callback({
        $queryRaw: async () => (owned ? [{ id: "batch-1" }] : []),
        datasetUploadBatch: {
          updateMany: async () => {
            checkpoints++;
            return { count: 1 };
          },
        },
      }),
  });
  await assert.rejects(
    () =>
      commitClaimedUploadBatch(
        makePrisma(false),
        {
          batchId: "batch-1",
          uploadRunId: "run-1",
          ownerUserId: "owner-1",
          workerToken: "worker-1",
        },
        async () => assert.fail("persistence must not run after lost claim"),
      ),
    /UPLOAD_BATCH_CLAIM_LOST/,
  );
  await assert.rejects(
    () =>
      commitClaimedUploadBatch(
        makePrisma(true),
        {
          batchId: "batch-1",
          uploadRunId: "run-1",
          ownerUserId: "owner-1",
          workerToken: "worker-1",
        },
        async () => {
          throw new Error("simulated persistence failure");
        },
      ),
    /simulated persistence failure/,
  );
  assert.equal(checkpoints, 0);
});

test("claim, lease renewal, and safe failure marking are owner and token scoped", async () => {
  const rawCalls = [];
  const prisma = {
    $executeRaw: async (strings, ...values) => {
      rawCalls.push({ sql: strings.join("?"), values });
      return 1;
    },
    datasetUploadBatch: {
      updateMany: async (args) => {
        rawCalls.push(args);
        return { count: 1 };
      },
    },
  };
  assert.equal(
    await claimUploadBatch(prisma, {
      batchId: "b",
      uploadRunId: "r",
      ownerUserId: "u",
      workerToken: "t",
    }),
    true,
  );
  assert.equal(
    await renewUploadBatchLease(prisma, {
      batchId: "b",
      ownerUserId: "u",
      workerToken: "t",
    }),
    true,
  );
  await markUploadBatchFailed(prisma, {
    batchId: "b",
    uploadRunId: "r",
    ownerUserId: "u",
    workerToken: "t",
    errorCategory: "P2002",
  });
  assert.match(rawCalls[0].sql, /"leaseExpiresAt" <= clock_timestamp\(\)/);
  assert.match(rawCalls[0].sql, /"ownerUserId" = \?/);
  assert.match(rawCalls[0].sql, /"status" IN/);
  assert.equal(rawCalls.at(-1).where.ownerUserId, "u");
  assert.equal(rawCalls.at(-1).where.workerToken, "t");
  assert.equal(rawCalls.at(-1).data.errorCategory, "P2002");
});

test("claim update gives only one simulated concurrent worker ownership", async () => {
  let available = true;
  const prisma = {
    $executeRaw: async () => {
      if (!available) return 0;
      available = false;
      return 1;
    },
  };
  const claims = await Promise.all([
    claimUploadBatch(prisma, {
      batchId: "b",
      uploadRunId: "r",
      ownerUserId: "u",
      workerToken: "worker-a",
    }),
    claimUploadBatch(prisma, {
      batchId: "b",
      uploadRunId: "r",
      ownerUserId: "u",
      workerToken: "worker-b",
    }),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
});

test("failed or incomplete checkpoints never reconcile to a terminal upload", () => {
  const run = {
    expectedBatchCount: 2,
    expectedRecordCount: 3,
    preRejectedCount: 0,
  };
  const [first, second] = sampleBatches();
  first.status = "COMPLETED";
  first.acceptedCount = first.recordCount;
  assert.equal(uploadTotalsReconcile(run, [first, second]), false);
  second.status = "FAILED";
  assert.equal(
    classifyUploadRecovery({ status: "PROCESSING", batches: [first, second] })
      .status,
    "RESUMABLE",
  );
});

test("legacy dataset without a ledger is never offered automatic replay", () => {
  assert.deepEqual(classifyUploadRecovery(null), {
    status: "UNKNOWN",
    retryAllowed: false,
  });
});

test("lease renewal hanya memperbarui batch dengan lease yang masih aktif", async () => {
  const rawCalls = [];
  const prisma = {
    $executeRaw: async (strings, ...values) => {
      rawCalls.push({ sql: strings.join("?"), values });
      return 1;
    },
  };

  const renewed = await renewUploadBatchLease(prisma, {
    batchId: "batch-1",
    ownerUserId: "owner-1",
    workerToken: "worker-1",
  });

  assert.equal(renewed, true);
  assert.equal(rawCalls.length, 1);

  const { sql, values } = rawCalls[0];

  assert.match(sql, /UPDATE "DatasetUploadBatch"/);
  assert.match(sql, /"id" = \?/);
  assert.match(sql, /"ownerUserId" = \?/);
  assert.match(sql, /"workerToken" = \?/);
  assert.match(sql, /"status" = 'PROCESSING'::"DatasetUploadBatchStatus"/);
  assert.match(sql, /"leaseExpiresAt" > clock_timestamp\(\)/);

  assert.deepEqual(values, [300000, "batch-1", "owner-1", "worker-1"]);
});

test("lease renewal mengembalikan false jika tidak ada batch yang berhasil diperbarui", async () => {
  const prisma = {
    $executeRaw: async () => 0,
  };

  const renewed = await renewUploadBatchLease(prisma, {
    batchId: "batch-1",
    ownerUserId: "owner-1",
    workerToken: "worker-1",
  });

  assert.equal(renewed, false);
});
