import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  assertDemoCapacity,
  DemoCapacityError,
  isValidCronAuthorization,
  lockExpiredDemoUserIds,
  MAX_ACTIVE_DEMO_ACCOUNTS,
} from "../../lib/demo-abuse-guards.mjs";
import { cleanupExpiredDemoAccounts } from "../../lib/demo-cleanup.mjs";

const spawnRoutePath = new URL("../../app/api/demo/spawn/route.ts", import.meta.url);
const cleanupRoutePath = new URL("../../app/api/demo/cleanup/route.ts", import.meta.url);
const cleanupLibPath = new URL("../../lib/demo-cleanup.mjs", import.meta.url);
const schemaPath = new URL("../../prisma/schema.prisma", import.meta.url);
const lockedDemoIds = ["demo-a", "demo-b"];

async function loadCleanupPost(prisma) {
  const source = await readFile(cleanupRoutePath, "utf8");
  const executable = source
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*/gm, "")
    .replace(/^export async function POST\(request: Request\)/m, "async function POST(request)");
  return runInNewContext(`(() => { ${executable}\n return POST; })()`, {
    prisma,
    process: { env: { CRON_SECRET: "test-secret" } },
    NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) },
    isValidCronAuthorization: (authorization, secret) => authorization === `Bearer ${secret}`,
    cleanupExpiredDemoAccounts,
    console: { log() {}, error() {} },
  });
}

function cleanupPrisma({
  failOn = null,
  expiredIds = lockedDemoIds,
  blockedCreatorIds = [],
  blockedValidatorIds = [],
  blockedActorIds = [],
} = {}) {
  const calls = [];
  const rawCalls = [];
  let committed = false;
  let rolledBack = false;
  const models = [
    "datasetProcessingStage",
    "datasetProcessingStageAttempt",
    "datasetProcessingStageRetryRequest",
    "notification",
    "notificationOutbox",
    "insight",
    "productMappingStatusEvent",
    "productMapping",
    "legacyProductMigration",
    "productMasterMappingEvent",
    "productMasterMapping",
    "productMaster",
    "keywordSummary",
    "forecastModelSelection",
    "prediction",
    "review",
    "sales",
    "aiLog",
    "product",
    "datasetUploadRun",
    "dataset",
    "user",
  ];
  const tx = {
    async $queryRaw(strings, ...values) {
      const sql = strings.join("?");
      rawCalls.push({ sql, values });
      if (/"isDemo"/.test(sql) && /FOR UPDATE/.test(sql)) {
        return expiredIds.map((id) => ({ id }));
      }
      if (/pg_advisory_xact_lock/.test(sql) && /hashtextextended/.test(sql)) {
        return [{ locked: true }];
      }
      throw new Error(`Unexpected raw query: ${sql}`);
    },
    ...Object.fromEntries(models.map((model) => [model, {
      async findMany(args) {
        calls.push({ model, method: "findMany", args });
        if (model === "productMapping") {
          if (args?.where?.createdByUserId) {
            const asked = args.where.createdByUserId.in ?? [];
            return blockedCreatorIds
              .filter((id) => asked.includes(id))
              .map((id) => ({ createdByUserId: id }));
          }
          if (args?.where?.lastValidatedByUserId) {
            const asked = args.where.lastValidatedByUserId.in ?? [];
            return blockedValidatorIds
              .filter((id) => asked.includes(id))
              .map((id) => ({ lastValidatedByUserId: id }));
          }
        }
        if (model === "productMappingStatusEvent") {
          const asked = args?.where?.actorUserId?.in ?? [];
          return blockedActorIds
            .filter((id) => asked.includes(id))
            .map((id) => ({ actorUserId: id }));
        }
        return model === "datasetProcessingStage"
          ? [{ id: "stage-a" }, { id: "stage-b" }]
          : model === "product"
            ? [{ id: "product-a" }, { id: "product-b" }]
            : [];
      },
      async deleteMany(args) {
        calls.push({ model, method: "deleteMany", args });
        if (failOn === model) throw new Error(`fake ${model} failure`);
        return {
          count: model === "user" ? (args?.where?.id?.in?.length ?? 0) : 1,
        };
      },
    }])),
  };
  const prisma = {
    async $transaction(callback) {
      try {
        const result = await callback(tx);
        committed = true;
        return result;
      } catch (error) {
        rolledBack = true;
        throw error;
      }
    },
  };
  return {
    prisma,
    calls,
    rawCalls,
    get committed() { return committed; },
    get rolledBack() { return rolledBack; },
  };
}

function normalized(value) {
  return JSON.parse(JSON.stringify(value));
}

function capacityTx(activeCount, retryAt = null) {
  const calls = [];
  return {
    calls,
    async $queryRaw(strings) {
      calls.push(strings.join("?"));
      return [];
    },
    user: {
      async count({ where }) {
        calls.push({ countWhere: where });
        return activeCount;
      },
      async findFirst(args) {
        calls.push({ findFirst: args });
        return retryAt ? { expiresAt: retryAt } : null;
      },
    },
  };
}

test("public demo capacity admits a spawn below the shared active-account cap", async () => {
  const tx = capacityTx(MAX_ACTIVE_DEMO_ACCOUNTS - 1);
  await assert.doesNotReject(assertDemoCapacity(tx, new Date("2026-11-30T00:00:00Z")));
  assert.match(tx.calls[0], /pg_advisory_xact_lock/);
  assert.equal(tx.calls[1].countWhere.isDemo, true);
});

test("repeated spawns stop at the bounded active-account cap", async () => {
  const retryAt = new Date("2026-11-30T01:00:00Z");
  let activeCount = 0;
  for (; activeCount < MAX_ACTIVE_DEMO_ACCOUNTS; activeCount += 1) {
    await assert.doesNotReject(
      assertDemoCapacity(capacityTx(activeCount), new Date("2026-11-30T00:00:00Z")),
    );
  }
  const tx = capacityTx(activeCount, retryAt);
  await assert.rejects(
    assertDemoCapacity(tx, new Date("2026-11-30T00:00:00Z")),
    (error) => error instanceof DemoCapacityError && error.retryAt === retryAt,
  );
  assert.match(tx.calls[0], /pg_advisory_xact_lock/);
  assert.equal(tx.calls[1].countWhere.isDemo, true);
  assert.ok(tx.calls[2].findFirst);
});

test("expired-demo cleanup locks only demo accounts whose expiry has passed", async () => {
  let sql = "";
  const tx = {
    async $queryRaw(strings, now) {
      sql = strings.join("?");
      assert.equal(now.toISOString(), "2026-11-30T00:00:00.000Z");
      return [{ id: "expired-demo" }];
    },
  };

  assert.deepEqual(await lockExpiredDemoUserIds(tx, new Date("2026-11-30T00:00:00Z")), ["expired-demo"]);
  assert.match(sql, /"isDemo"\s*=\s*TRUE/);
  assert.match(sql, /"expiresAt"\s*<=\s*\?/);
  assert.match(sql, /FOR UPDATE/);
});

test("cleanup authorization rejects missing or incorrect CRON_SECRET", () => {
  assert.equal(isValidCronAuthorization(null, "expected"), false);
  assert.equal(isValidCronAuthorization("Bearer wrong", "expected"), false);
  assert.equal(isValidCronAuthorization("Bearer expected", "expected"), true);
  assert.equal(isValidCronAuthorization("Bearer expected", ""), false);
});

test("spawn provisions only a new expiring demo identity in one transaction", async () => {
  const source = await readFile(spawnRoutePath, "utf8");
  assert.match(source, /export async function POST\(\)/);
  assert.doesNotMatch(source, /getServerSession|authOptions/);
  assert.match(source, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(source, /await assertDemoCapacity\(tx, now\)/);
  assert.match(source, /tx\.notification\.createMany/);
  assert.match(source, /isDemo:\s*true/);
  assert.match(source, /expiresAt,/);
  assert.match(source, /crypto\.randomBytes\(24\)/);
  assert.match(source, /credentials:\s*\{\s*email,\s*password:\s*demoPassword\s*\}/);
  assert.doesNotMatch(source, /password:\s*["']demo123["']/);
});

test("cleanup delegates to cleanupExpiredDemoAccounts and rejects unauthorized calls", async () => {
  const routeSource = await readFile(cleanupRoutePath, "utf8");
  const cleanupSource = await readFile(cleanupLibPath, "utf8");
  assert.match(routeSource, /isValidCronAuthorization\(authorization, cronSecret\)/);
  assert.match(
    routeSource,
    /prisma\.\$transaction\(\(tx\)\s*=>\s*cleanupExpiredDemoAccounts\(tx, now\)/,
  );
  assert.doesNotMatch(routeSource, /lockExpiredDemoUserIds/);
  assert.match(cleanupSource, /cleanupExpiredDemoAccounts\(tx, now\)/);
  assert.match(cleanupSource, /lockExpiredDemoUserIds\(tx, now\)/);
  assert.match(cleanupSource, /isDemo:\s*true/);
  assert.match(cleanupSource, /expiresAt:\s*\{\s*lte:\s*now\s*\}/);
  assert.match(cleanupSource, /id:\s*\{\s*in:\s*ids\s*\}/);
});

test("cleanup removes only locked demo stages and outbox before dependent business rows", async () => {
  const harness = cleanupPrisma();
  const post = await loadCleanupPost(harness.prisma);
  const response = await post({ headers: { get: () => "Bearer test-secret" } });
  assert.deepEqual(normalized(response), { body: { deleted: 2 }, status: 200 });
  assert.equal(harness.committed, true);
  assert.equal(harness.rolledBack, false);

  const lockQuery = harness.rawCalls.find((entry) => /"isDemo"/.test(entry.sql));
  assert.match(lockQuery.sql, /FOR UPDATE/);
  assert.match(lockQuery.sql, /"expiresAt"\s*<=\s*\?/);
  const productLockIds = harness.rawCalls
    .filter((entry) => /hashtextextended/.test(entry.sql))
    .map((entry) => entry.values[0])
    .sort();
  assert.deepEqual(productLockIds, ["product-a", "product-b"]);

  const call = (model, method = "deleteMany") => harness.calls.findIndex((entry) => entry.model === model && entry.method === method);
  const stageLookup = harness.calls.find((entry) => entry.model === "datasetProcessingStage" && entry.method === "findMany");
  assert.deepEqual(normalized(stageLookup.args.where), { ownerUserId: { in: lockedDemoIds } });
  const productLookup = harness.calls.find((entry) => entry.model === "product" && entry.method === "findMany");
  assert.deepEqual(normalized(productLookup.args.where), { userId: { in: lockedDemoIds } });
  assert.deepEqual(normalized(harness.calls[call("datasetProcessingStageAttempt")].args.where), {
    stageId: { in: ["stage-a", "stage-b"] },
  });
  assert.deepEqual(normalized(harness.calls[call("datasetProcessingStageRetryRequest")].args.where), {
    stageId: { in: ["stage-a", "stage-b"] },
  });
  assert.deepEqual(normalized(harness.calls[call("datasetProcessingStage")].args.where), {
    id: { in: ["stage-a", "stage-b"] }, ownerUserId: { in: lockedDemoIds },
  });

  assert.ok(call("datasetProcessingStageAttempt") < call("datasetProcessingStageRetryRequest"));
  assert.ok(call("datasetProcessingStageRetryRequest") < call("datasetProcessingStage"));
  assert.ok(call("datasetProcessingStage") < call("productMappingStatusEvent"));
  assert.ok(call("datasetProcessingStage") < call("review"));
  assert.ok(call("datasetProcessingStage") < call("product"));
  assert.ok(call("datasetProcessingStage") < call("dataset"));
  assert.ok(call("datasetProcessingStage") < call("datasetUploadRun"));
  assert.ok(call("notification") < call("notificationOutbox"));
  assert.ok(call("notificationOutbox") < call("insight"));
  assert.ok(call("insight") < call("productMappingStatusEvent"));
  assert.ok(call("productMappingStatusEvent") < call("productMapping"));
  assert.ok(call("productMapping") < call("productMasterMappingEvent"));
  assert.ok(call("productMasterMappingEvent") < call("productMasterMapping"));
  assert.ok(call("productMasterMapping") < call("productMaster"));
  assert.ok(call("productMaster") < call("keywordSummary"));
  assert.ok(call("keywordSummary") < call("forecastModelSelection"));
  assert.ok(call("forecastModelSelection") < call("prediction"));
  assert.ok(call("prediction") < call("review"));
  assert.ok(call("review") < call("sales"));
  assert.ok(call("sales") < call("aiLog"));
  assert.ok(call("aiLog") < call("product"));
  assert.ok(call("insight") < call("productMapping"));
  assert.ok(call("productMapping") < call("product"));
  assert.ok(call("product") < call("datasetUploadRun"));
  assert.ok(call("product") < call("dataset"));
  assert.ok(call("datasetUploadRun") < call("dataset"));
  assert.ok(call("dataset") < call("user"));

  const outboxWhere = harness.calls[call("notificationOutbox")].args.where;
  assert.deepEqual(normalized(outboxWhere), { ownerUserId: { in: lockedDemoIds } });
  assert.equal(harness.calls.some((entry) => entry.model === "notificationOutboxAttempt"), false);
  const schema = await readFile(schemaPath, "utf8");
  const outboxAttemptModel = schema.match(/model NotificationOutboxAttempt \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(outboxAttemptModel, /outbox\s+NotificationOutbox\s+@relation\([^\n]*onDelete:\s*Cascade/);
  assert.deepEqual(normalized(harness.calls[call("notification")].args.where), { userId: { in: lockedDemoIds } });
  assert.deepEqual(normalized(harness.calls[call("keywordSummary")].args.where), {
    productId: { in: ["product-a", "product-b"] },
  });
  assert.deepEqual(normalized(harness.calls[call("datasetUploadRun")].args.where), {
    ownerUserId: { in: lockedDemoIds },
  });
  const userWhere = normalized(harness.calls[call("user")].args.where);
  assert.deepEqual(userWhere.id, { in: lockedDemoIds });
  assert.equal(userWhere.isDemo, true);
  assert.equal(typeof userWhere.expiresAt.lte, "string");
});

test("cleanup excludes expired demo users referenced by external mapping activity", async () => {
  for (const option of ["blockedCreatorIds", "blockedValidatorIds", "blockedActorIds"]) {
    const harness = cleanupPrisma({ [option]: ["demo-b"] });
    const post = await loadCleanupPost(harness.prisma);
    const response = await post({ headers: { get: () => "Bearer test-secret" } });
    assert.deepEqual(normalized(response), { body: { deleted: 1 }, status: 200 }, option);
    assert.equal(harness.committed, true, option);
    assert.equal(harness.rolledBack, false, option);

    const userWhere = normalized(harness.calls.findLast((entry) => entry.model === "user" && entry.method === "deleteMany").args.where);
    assert.deepEqual(userWhere.id, { in: ["demo-a"] }, option);
    assert.equal(
      harness.calls.some(
        (entry) =>
          entry.method === "deleteMany" &&
          JSON.stringify(entry.args?.where ?? {}).includes("demo-b"),
      ),
      false,
      `${option} must keep demo-b out of all delete predicates`,
    );
  }
});

test("cleanup failure rolls back the transaction and preserves the error response contract", async () => {
  const harness = cleanupPrisma({ failOn: "notificationOutbox" });
  const post = await loadCleanupPost(harness.prisma);
  const response = await post({ headers: { get: () => "Bearer test-secret" } });
  assert.deepEqual(normalized(response), { body: { error: "Internal Server Error" }, status: 500 });
  assert.equal(harness.committed, false);
  assert.equal(harness.rolledBack, true);
  assert.equal(harness.calls.some((entry) => entry.model === "insight"), false);
  assert.equal(harness.calls.some((entry) => entry.model === "user"), false);
});

test("cleanup leaves the user deletion response unchanged and rejects unauthorized calls", async () => {
  const harness = cleanupPrisma({ expiredIds: [] });
  const post = await loadCleanupPost(harness.prisma);
  const unauthorized = await post({ headers: { get: () => "Bearer wrong" } });
  assert.deepEqual(normalized(unauthorized), { body: { error: "Unauthorized" }, status: 401 });
  assert.equal(harness.committed, false);
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.rawCalls.length, 0);
  const authorizedEmpty = await post({ headers: { get: () => "Bearer test-secret" } });
  assert.deepEqual(normalized(authorizedEmpty), { body: { deleted: 0 }, status: 200 });
  assert.equal(harness.committed, true);
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.rawCalls.length, 1);
  assert.match(harness.rawCalls[0].sql, /FOR UPDATE/);
});
