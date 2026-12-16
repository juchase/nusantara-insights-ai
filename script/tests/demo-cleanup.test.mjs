
import assert from "node:assert/strict";
import test from "node:test";

import { cleanupExpiredDemoAccounts } from "../../lib/demo-cleanup.mjs";

function createMockPrisma({
  candidateIds,
  mappings = [],
  events = [],
} = {}) {
  const state = {
    deletedUserIds: [],
    calls: [],
  };

  function matchesCondition(value, condition) {
    if (condition.in && !condition.in.includes(value)) return false;
    if (condition.notIn && condition.notIn.includes(value)) return false;
    return true;
  }

  function matchesWhere(record, where) {
    return Object.entries(where).every(([field, condition]) =>
      matchesCondition(record[field], condition)
    );
  }

  function createReferenceDelegate(records) {
    return {
      async findMany({ where, select }) {
        state.calls.push({ op: "findMany", where });

        return records
          .filter((record) => matchesWhere(record, where))
          .map((record) =>
            Object.fromEntries(
              Object.keys(select).map((field) => [field, record[field]])
            )
          );
      },

      async deleteMany({ where }) {
        state.calls.push({ op: "deleteMany", where });
        return { count: 0 };
      },
    };
  }

  const deleteOnly = {
    async deleteMany({ where }) {
      state.calls.push({ op: "deleteMany", where });
      return { count: 0 };
    },
  };

  const tx = {
    async $queryRaw(strings) {
      const sql = strings.join("?");

      state.calls.push({ op: "queryRaw", sql });

      if (sql.includes('FROM "User"')) {
        return candidateIds.map((id) => ({ id }));
      }

      return [];
    },

    productMapping: createReferenceDelegate(mappings),
    productMappingStatusEvent: createReferenceDelegate(events),

    product: {
      async findMany() {
        return [];
      },
      ...deleteOnly,
    },

    datasetProcessingStage: {
      async findMany() {
        return [];
      },
      ...deleteOnly,
    },

    user: {
      async deleteMany({ where }) {
        state.deletedUserIds = where.id.in;
        state.calls.push({ op: "user.deleteMany", where });
        return { count: where.id.in.length };
      },
    },

    notification: deleteOnly,
    notificationOutbox: deleteOnly,
    insight: deleteOnly,
    legacyProductMigration: deleteOnly,
    productMasterMappingEvent: deleteOnly,
    productMasterMapping: deleteOnly,
    productMaster: deleteOnly,
    datasetUploadRun: deleteOnly,
    dataset: deleteOnly,

    datasetProcessingStageAttempt: deleteOnly,
    datasetProcessingStageRetryRequest: deleteOnly,

    keywordSummary: deleteOnly,
    forecastModelSelection: deleteOnly,
    prediction: deleteOnly,
    review: deleteOnly,
    sales: deleteOnly,
    aiLog: deleteOnly,
  };

  return { tx, state };
}

const now = new Date("2026-12-14T00:00:00.000Z");

test("cleanup preserves users referenced by external mappings and events", async () => {
  const { tx, state } = createMockPrisma({
    candidateIds: ["creator", "validator", "actor", "safe"],
    mappings: [
      {
        ownerUserId: "external-owner",
        createdByUserId: "creator",
        lastValidatedByUserId: null,
      },
      {
        ownerUserId: "external-owner",
        createdByUserId: "another-user",
        lastValidatedByUserId: "validator",
      },
    ],
    events: [
      {
        ownerUserId: "external-owner",
        actorUserId: "actor",
      },
    ],
  });

  const removed = await cleanupExpiredDemoAccounts(tx, now);

  assert.equal(removed, 1);
  assert.deepEqual(state.deletedUserIds, ["safe"]);
});

test("cleanup repeats filtering until transitive external references are resolved", async () => {
  const { tx, state } = createMockPrisma({
    candidateIds: ["user-a", "user-b", "user-c"],
    mappings: [
      {
        // External owner blocks user-b.
        ownerUserId: "external-owner",
        createdByUserId: "user-b",
        lastValidatedByUserId: null,
      },
      {
        // Once user-b is blocked, this mapping becomes external
        // and blocks user-a in the next iteration.
        ownerUserId: "user-b",
        createdByUserId: "user-a",
        lastValidatedByUserId: null,
      },
    ],
  });

  const removed = await cleanupExpiredDemoAccounts(tx, now);

  assert.equal(removed, 1);
  assert.deepEqual(state.deletedUserIds, ["user-c"]);
});

test("cleanup returns zero without deleting users when every candidate is blocked", async () => {
  const { tx, state } = createMockPrisma({
    candidateIds: ["user-a", "user-b"],
    mappings: [
      {
        ownerUserId: "external-owner",
        createdByUserId: "user-a",
        lastValidatedByUserId: null,
      },
      {
        ownerUserId: "external-owner",
        createdByUserId: "user-b",
        lastValidatedByUserId: null,
      },
    ],
  });

  const removed = await cleanupExpiredDemoAccounts(tx, now);

  assert.equal(removed, 0);
  assert.deepEqual(state.deletedUserIds, []);
  assert.equal(
    state.calls.some((call) => call.op === "user.deleteMany"),
    false
  );
});

test("cleanup returns zero when there are no expired demo users", async () => {
  const { tx, state } = createMockPrisma({
    candidateIds: [],
  });

  const removed = await cleanupExpiredDemoAccounts(tx, now);

  assert.equal(removed, 0);
  assert.deepEqual(state.deletedUserIds, []);
  assert.equal(
    state.calls.some((call) => call.op === "user.deleteMany"),
    false
  );
});
