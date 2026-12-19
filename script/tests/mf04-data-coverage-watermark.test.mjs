import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import * as datasetLifecycle from "../../lib/dataset-upload-lifecycle.mjs";
import * as uploadBatchLedger from "../../lib/upload-batch-ledger.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function transpile(relativePath) {
  const routePath = path.join(root, relativePath);
  const source = readFileSync(routePath, "utf8");
  return {
    source,
    compiled: ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText,
  };
}

const predictionsRoute = transpile("app/api/predictions/[productId]/route.ts");
const datasetRoute = transpile("app/api/datasets/[datasetId]/route.ts");
const uploadPageSource = readFileSync(path.join(root, "app/dashboard/upload/page.tsx"), "utf8");
const forecastPageSource = readFileSync(path.join(root, "app/dashboard/forecast/page.tsx"), "utf8");
const dashboardPageSource = readFileSync(path.join(root, "app/dashboard/page.tsx"), "utf8");
const schemaSource = readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");

function loadPredictionsRoute({ product, sales = [], predictions = [] }) {
  const state = { productQuery: null };
  const exports = {};
  const modules = {
    "next/server": {
      NextResponse: {
        json: (body, init = {}) => ({ body, status: init.status ?? 200 }),
      },
    },
    "next-auth": {
      getServerSession: async () => ({ user: { id: "user-1" } }),
    },
    "../../auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": {
      prisma: {
        product: {
          findFirst: async (query) => {
            state.productQuery = query;
            return product;
          },
        },
        sales: { findMany: async () => sales },
        prediction: { findMany: async () => predictions },
      },
    },
    "@/lib/forecast-selection-view.mjs": {
      buildForecastSelectionView: () => ({ confidence: null }),
    },
    "@/lib/forecast-reliability": {
      resolveForecastReliability: async () => ({ confidence: null }),
    },
  };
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
  vm.runInNewContext(predictionsRoute.compiled, sandbox, {
    filename: "app/api/predictions/[productId]/route.ts",
  });
  return { get: exports.GET, state };
}

function loadDatasetRoute({ dataset }) {
  const exports = {};
  const modules = {
    "next/server": {
      NextResponse: {
        json: (body, init = {}) => ({ body, status: init.status ?? 200 }),
      },
    },
    "next-auth": {
      getServerSession: async () => ({ user: { id: "user-1" } }),
    },
    "@/app/api/auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": {
      prisma: {
        dataset: { findFirst: async () => dataset },
      },
    },
    "@/lib/dataset-upload-lifecycle.mjs": datasetLifecycle,
    "@/lib/upload-batch-ledger.mjs": uploadBatchLedger,
  };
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
  vm.runInNewContext(datasetRoute.compiled, sandbox, {
    filename: "app/api/datasets/[datasetId]/route.ts",
  });
  return { get: exports.GET };
}

test("predictions API distinguishes last transaction from data coverage without breaking lastActualDate", async () => {
  const route = loadPredictionsRoute({
    product: {
      id: "product-1",
      dataset: { dataThroughDate: new Date("2026-12-18T00:00:00.000Z") },
    },
    sales: [
      { date: new Date("2026-12-15T00:00:00.000Z"), quantity: 4 },
      { date: new Date("2026-12-17T00:00:00.000Z"), quantity: 7 },
    ],
  });

  const response = await route.get(
    { nextUrl: new URL("http://local.test/api/predictions/product-1?freq=D") },
    { params: Promise.resolve({ productId: "product-1" }) },
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.lastActualDate, "2026-12-17");
  assert.equal(response.body.lastTransactionDate, "2026-12-17");
  assert.equal(response.body.dataThroughDate, "2026-12-18");
  assert.equal(
    route.state.productQuery.select.dataset.select.dataThroughDate,
    true,
  );
});

test("predictions API keeps legacy behavior when Dataset watermark is NULL", async () => {
  const route = loadPredictionsRoute({
    product: { id: "product-1", dataset: { dataThroughDate: null } },
    sales: [{ date: new Date("2026-12-17T00:00:00.000Z"), quantity: 7 }],
  });

  const response = await route.get(
    { nextUrl: new URL("http://local.test/api/predictions/product-1") },
    { params: Promise.resolve({ productId: "product-1" }) },
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.lastActualDate, "2026-12-17");
  assert.equal(response.body.lastTransactionDate, "2026-12-17");
  assert.equal(response.body.dataThroughDate, null);
});

test("dataset status API adds dataThroughDate while keeping existing fields", async () => {
  const createdAt = new Date("2026-12-19T01:00:00.000Z");
  const updatedAt = new Date("2026-12-19T01:05:00.000Z");
  const route = loadDatasetRoute({
    dataset: {
      id: "dataset-1",
      type: "SALES",
      status: "PROCESSED",
      rowsAccepted: 10,
      rowsRejected: 1,
      checksum: "abc",
      dataThroughDate: new Date("2026-12-18T00:00:00.000Z"),
      createdAt,
      updatedAt,
      uploadRun: null,
    },
  });

  const response = await route.get(
    {},
    { params: Promise.resolve({ datasetId: "dataset-1" }) },
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.dataset.id, "dataset-1");
  assert.equal(response.body.dataset.status, "PROCESSED");
  assert.equal(response.body.dataset.rowsAccepted, 10);
  assert.equal(response.body.dataset.dataThroughDate, "2026-12-18");
});

test("dataset status API returns null dataThroughDate for legacy datasets", async () => {
  const route = loadDatasetRoute({
    dataset: {
      id: "dataset-legacy",
      type: "SALES",
      status: "PROCESSED",
      rowsAccepted: 2,
      rowsRejected: 0,
      checksum: "def",
      dataThroughDate: null,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-01T00:00:00.000Z"),
      uploadRun: null,
    },
  });

  const response = await route.get(
    {},
    { params: Promise.resolve({ datasetId: "dataset-legacy" }) },
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.dataset.dataThroughDate, null);
});

test("upload UI exposes optional SALES-only coverage watermark and sends it only when set", () => {
  assert.match(uploadPageSource, /datasetType === "SALES" && \(/);
  assert.match(uploadPageSource, /Data tersedia sampai tanggal/);
  assert.match(uploadPageSource, /type="date"/);
  assert.match(uploadPageSource, /max=\{new Date\(\)\.toISOString\(\)\.slice\(0, 10\)\}/);
  assert.match(uploadPageSource, /if \(datasetType === "SALES" && dataThroughDate\.trim\(\)\)/);
  assert.match(uploadPageSource, /formData\.append\("dataThroughDate", dataThroughDate\.trim\(\)\)/);
  assert.match(uploadPageSource, /parseDataThroughDate\(dataThroughDate\)/);
});

test("forecast and dashboard UI distinguish transaction date from unknown or known coverage", () => {
  for (const source of [forecastPageSource, dashboardPageSource]) {
    assert.match(source, /Transaksi terakhir:/);
    assert.match(source, /Data tersedia sampai:/);
    assert.match(source, /Belum ditentukan/);
  }
  assert.match(forecastPageSource, /result\.dataThroughDate \?\? null/);
  assert.match(dashboardPageSource, /setForecastDataThroughDate\(forecast\.dataThroughDate \?\? null\)/);
});

test("dataThroughDate migration is additive nullable DATE with no backfill and Prisma schema matches", () => {
  const migrationsRoot = path.join(root, "prisma/migrations");
  const migrationName = "20261219000000_add_dataset_data_through_date";
  const migrationNames = readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const sql = readFileSync(path.join(migrationsRoot, migrationName, "migration.sql"), "utf8");

  assert.ok(migrationNames.includes(migrationName));
  assert.ok(
    migrationNames.indexOf(migrationName) >
      migrationNames.indexOf("20261217120000_preserve_prediction_decimal_precision"),
  );
  assert.match(sql, /^\s*BEGIN;\s/m);
  assert.match(
    sql,
    /ALTER TABLE "Dataset"\s+ADD COLUMN "dataThroughDate" DATE;/,
  );
  assert.match(sql, /\bCOMMIT;\s*$/);
  assert.doesNotMatch(sql, /"dataThroughDate" DATE\s+NOT NULL/i);
  assert.doesNotMatch(sql, /"dataThroughDate" DATE\s+DEFAULT/i);
  assert.doesNotMatch(sql, /\b(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\b/i);

  const datasetModel = schemaSource.match(/model Dataset \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(datasetModel, /^\s*dataThroughDate\s+DateTime\?\s+@db\.Date\s*$/m);
});
