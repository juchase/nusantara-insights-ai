import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import * as datasetLifecycle from "../../lib/dataset-upload-lifecycle.mjs";
import * as uploadBatchLedger from "../../lib/upload-batch-ledger.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(
  new URL("../../app/api/datasets/[datasetId]/route.ts", import.meta.url),
);
const compiledRoute = ts.transpileModule(readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

function matchesDataset(dataset, where) {
  if (!dataset || !where) return false;
  if (where.id !== undefined && dataset.id !== where.id) return false;
  if (where.ownerUserId !== undefined && dataset.ownerUserId !== where.ownerUserId) return false;
  if (where.sourceSystem !== undefined && dataset.sourceSystem !== where.sourceSystem) return false;
  return true;
}

function loadDatasetRoute({
  session = { user: { id: "user-1" } },
  datasets = [{
    id: "dataset-1",
    ownerUserId: "user-1",
    sourceSystem: "CSV_UPLOAD",
    type: "SALES",
    status: "PROCESSED",
    rowsAccepted: 10,
    rowsRejected: 1,
    checksum: "abc",
    dataThroughDate: new Date("2026-12-18T00:00:00.000Z"),
    createdAt: new Date("2026-12-19T01:00:00.000Z"),
    updatedAt: new Date("2026-12-19T01:05:00.000Z"),
    uploadRun: null,
  }],
  queryThrows = null,
} = {}) {
  const state = {
    datasetQuery: null,
    transactionCalls: 0,
  };
  const modules = {
    "next/server": {
      NextResponse: {
        json: (body, init = {}) => ({ body, status: init.status ?? 200 }),
      },
    },
    "next-auth": {
      getServerSession: async () => session,
    },
    "@/app/api/auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": {
      prisma: {
        dataset: {
          findFirst: async (query) => {
            state.datasetQuery = query;
            if (queryThrows) throw queryThrows;
            return datasets.find((dataset) => matchesDataset(dataset, query.where)) ?? null;
          },
        },
        $transaction: async (callback) => {
          state.transactionCalls += 1;
          return callback({
            product: { count: async () => 0 },
            review: { count: async () => 0 },
            sales: { count: async () => 0 },
            keywordSummary: { count: async () => 0 },
          });
        },
      },
    },
    "@/lib/dataset-upload-lifecycle.mjs": datasetLifecycle,
    "@/lib/upload-batch-ledger.mjs": uploadBatchLedger,
  };
  const exports = {};
  const sandbox = {
    exports,
    module: { exports },
    require(specifier) {
      if (specifier in modules) return modules[specifier];
      return require(specifier);
    },
    console: { log() {}, warn() {}, error() {} },
    Buffer,
  };
  vm.runInNewContext(compiledRoute, sandbox, { filename: routePath });
  return { get: exports.GET, state };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

const context = { params: Promise.resolve({ datasetId: "dataset-1" }) };

test("GET /api/datasets returns 401 without a session", async () => {
  const { get, state } = loadDatasetRoute({ session: null });
  const response = await get({}, context);
  assert.equal(response.status, 401);
  assert.deepEqual(plain(response.body), { error: "Unauthorized" });
  assert.equal(state.datasetQuery, null);
});

test("GET /api/datasets returns 404 for missing dataset and validates owner/sourceSystem query", async () => {
  const { get, state } = loadDatasetRoute({ datasets: [] });
  const response = await get({}, context);
  assert.equal(response.status, 404);
  assert.deepEqual(plain(response.body), { error: "Dataset tidak ditemukan" });
  assert.equal(state.datasetQuery.where.id, "dataset-1");
  assert.equal(state.datasetQuery.where.ownerUserId, "user-1");
  assert.equal(state.datasetQuery.where.sourceSystem, "CSV_UPLOAD");
});

test("GET /api/datasets returns 404 when dataset belongs to another user", async () => {
  const { get, state } = loadDatasetRoute({
    datasets: [{
      id: "dataset-1",
      ownerUserId: "user-2",
      sourceSystem: "CSV_UPLOAD",
      type: "SALES",
      status: "PROCESSED",
      rowsAccepted: 1,
      rowsRejected: 0,
      checksum: "abc",
      dataThroughDate: null,
      createdAt: new Date("2026-12-19T01:00:00.000Z"),
      updatedAt: new Date("2026-12-19T01:05:00.000Z"),
      uploadRun: null,
    }],
  });
  const response = await get({}, context);
  assert.equal(response.status, 404);
  assert.equal(state.datasetQuery.where.ownerUserId, "user-1");
});

test("GET /api/datasets returns 404 when sourceSystem is not CSV_UPLOAD", async () => {
  const { get, state } = loadDatasetRoute({
    datasets: [{
      id: "dataset-1",
      ownerUserId: "user-1",
      sourceSystem: "DEMO_FIXTURE",
      type: "SALES",
      status: "PROCESSED",
      rowsAccepted: 1,
      rowsRejected: 0,
      checksum: "abc",
      dataThroughDate: new Date("2026-12-18T00:00:00.000Z"),
      createdAt: new Date("2026-12-19T01:00:00.000Z"),
      updatedAt: new Date("2026-12-19T01:05:00.000Z"),
      uploadRun: null,
    }],
  });
  const response = await get({}, context);
  assert.equal(response.status, 404);
  assert.equal(state.datasetQuery.where.sourceSystem, "CSV_UPLOAD");
});

test("GET /api/datasets returns owned CSV_UPLOAD dataset and dataThroughDate", async () => {
  const { get } = loadDatasetRoute();
  const response = await get({}, context);
  assert.equal(response.status, 200);
  assert.equal(response.body.dataset.id, "dataset-1");
  assert.equal(response.body.dataset.type, "SALES");
  assert.equal(response.body.dataset.status, "PROCESSED");
  assert.equal(response.body.dataset.rowsAccepted, 10);
  assert.equal(response.body.dataset.rowsRejected, 1);
  assert.equal(response.body.dataset.dataThroughDate, "2026-12-18");
  assert.equal(response.body.recovery, undefined);
});

test("GET /api/datasets returns null dataThroughDate for legacy dataset", async () => {
  const { get } = loadDatasetRoute({
    datasets: [{
      id: "dataset-1",
      ownerUserId: "user-1",
      sourceSystem: "CSV_UPLOAD",
      type: "SALES",
      status: "PROCESSED",
      rowsAccepted: 2,
      rowsRejected: 0,
      checksum: "def",
      dataThroughDate: null,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-01T00:00:00.000Z"),
      uploadRun: null,
    }],
  });
  const response = await get({}, context);
  assert.equal(response.status, 200);
  assert.equal(response.body.dataset.dataThroughDate, null);
  assert.equal(response.body.dataset.id, "dataset-1");
});

test("GET /api/datasets maps query failure to 503 without leaking exception detail", async () => {
  const exceptionDetail = "database internal host secret detail";
  const { get } = loadDatasetRoute({
    queryThrows: new Error(exceptionDetail),
  });
  const response = await get({}, context);
  assert.equal(response.status, 503);
  assert.deepEqual(plain(response.body), {
    error: "Status Dataset belum dapat diperiksa",
  });
  assert.equal(JSON.stringify(response.body).includes(exceptionDetail), false);
});
