import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUploadBatchPlan,
  classifyUploadRecovery,
  summarizeUploadBatches,
  uploadBatchesNeedingClaim,
  uploadPlanMatches,
  uploadTotalsReconcile,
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
