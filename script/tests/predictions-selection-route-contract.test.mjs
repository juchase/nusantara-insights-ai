import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");

function transpile(relativePath) {
  const routePath = fileURLToPath(new URL(relativePath, import.meta.url));
  return {
    routePath,
    compiled: ts.transpileModule(readFileSync(routePath, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText,
  };
}

const predictionsRoute = transpile("../../app/api/predictions/[productId]/route.ts");
const selectionRoute = transpile("../../app/api/forecast/selection/[productId]/route.ts");

function matchesProduct(product, where) {
  if (!product || !where) return false;
  if (where.id !== undefined && product.id !== where.id) return false;
  if (where.userId !== undefined && product.userId !== where.userId) return false;
  if (where.dataset?.type !== undefined && product.dataset?.type !== where.dataset.type) {
    return false;
  }
  return true;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeSandbox(modules, extra = {}) {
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
    ...extra,
  };
  return { sandbox, exports };
}

function loadPredictionsRoute({
  session = { user: { id: "user-1" } },
  products = [{
    id: "product-1",
    userId: "user-1",
    dataset: { type: "SALES", dataThroughDate: new Date("2026-12-18T00:00:00.000Z") },
  }],
  sales = [
    { date: new Date("2026-12-15T00:00:00.000Z"), quantity: 4 },
    { date: new Date("2026-12-17T00:00:00.000Z"), quantity: 7 },
  ],
  predictions = [
    {
      id: "pred-1",
      productId: "product-1",
      predictionDate: new Date("2026-12-19T00:00:00.000Z"),
      predictedSales: 8,
      freq: "D",
      modelVersion: "forecasting_v2:D:naive",
      createdAt: new Date("2026-12-18T01:00:00.000Z"),
    },
  ],
  reliability = {
    status: "success",
    evaluation_status: "success",
    freq: "D",
    model_selected: "naive",
    model_used: "naive",
    strategy: "adaptive_selection",
    fallback_used: false,
    validation: { mae: 1, rmse: 1, wape: 10, n_predictions: 4 },
    confidence: { score: 90, status: "available", label: "Reliabilitas tinggi", message: "ok", color: "green" },
  },
} = {}) {
  const state = {
    productQuery: null,
    salesQuery: null,
    predictionQuery: null,
    reliabilityCalls: [],
    baseViewCalls: [],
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
    "../../auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": {
      prisma: {
        product: {
          findFirst: async (query) => {
            state.productQuery = query;
            return products.find((product) => matchesProduct(product, query.where)) ?? null;
          },
        },
        sales: {
          findMany: async (query) => {
            state.salesQuery = query;
            return sales;
          },
        },
        prediction: {
          findMany: async (query) => {
            state.predictionQuery = query;
            return predictions;
          },
        },
      },
    },
    "@/lib/forecast-selection-view.mjs": {
      buildForecastSelectionView: (...args) => {
        state.baseViewCalls.push(args);
        return { confidence: null, status: "unavailable" };
      },
    },
    "@/lib/forecast-reliability": {
      resolveForecastReliability: async (...args) => {
        state.reliabilityCalls.push(args);
        return reliability;
      },
    },
  };
  const { sandbox, exports } = makeSandbox(modules);
  vm.runInNewContext(predictionsRoute.compiled, sandbox, {
    filename: predictionsRoute.routePath,
  });
  return { get: exports.GET, state };
}

function loadSelectionRoute({
  session = { user: { id: "user-1" } },
  products = [{ id: "product-1", userId: "user-1", dataset: { type: "SALES" } }],
  latestPrediction = {
    id: "pred-1",
    productId: "product-1",
    freq: "D",
    modelVersion: "forecasting_v2:D:naive",
    createdAt: new Date("2026-12-18T01:00:00.000Z"),
  },
  reliability = {
    status: "success",
    evaluation_status: "success",
    freq: "D",
    model_selected: "naive",
    model_used: "naive",
    strategy: "adaptive_selection",
    fallback_used: false,
    validation: { mae: 1, rmse: 1, wape: 10, n_predictions: 4 },
    confidence: { score: 90, status: "available", label: "Reliabilitas tinggi", message: "ok", color: "green" },
  },
} = {}) {
  const state = {
    productQuery: null,
    predictionQuery: null,
    reliabilityCalls: [],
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
        product: {
          findFirst: async (query) => {
            state.productQuery = query;
            return products.find((product) => matchesProduct(product, query.where)) ?? null;
          },
        },
        prediction: {
          findFirst: async (query) => {
            state.predictionQuery = query;
            return latestPrediction;
          },
        },
      },
    },
    "@/lib/forecast-reliability": {
      resolveForecastReliability: async (...args) => {
        state.reliabilityCalls.push(args);
        return reliability;
      },
    },
  };
  const { sandbox, exports } = makeSandbox(modules);
  vm.runInNewContext(selectionRoute.compiled, sandbox, {
    filename: selectionRoute.routePath,
  });
  return { get: exports.GET, state };
}

const predictionContext = { params: Promise.resolve({ productId: "product-1" }) };

test("GET /api/predictions returns 401 without a session", async () => {
  const { get, state } = loadPredictionsRoute({ session: null });
  const response = await get(
    { nextUrl: new URL("http://local.test/api/predictions/product-1?freq=D") },
    predictionContext,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(plain(response.body), { error: "Unauthorized" });
  assert.equal(state.productQuery, null);
  assert.equal(state.salesQuery, null);
});

test("GET /api/predictions returns 400 for invalid freq", async () => {
  const { get, state } = loadPredictionsRoute();
  const response = await get(
    { nextUrl: new URL("http://local.test/api/predictions/product-1?freq=M") },
    predictionContext,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(plain(response.body), { error: "freq harus D atau W" });
  assert.equal(state.productQuery, null);
});

test("GET /api/predictions returns 404 for missing, other-owner, and non-SALES products", async () => {
  const cases = [
    { products: [] },
    { products: [{ id: "product-1", userId: "user-2", dataset: { type: "SALES" } }] },
    { products: [{ id: "product-1", userId: "user-1", dataset: { type: "REVIEW" } }] },
  ];
  for (const fixture of cases) {
    const { get, state } = loadPredictionsRoute(fixture);
    const response = await get(
      { nextUrl: new URL("http://local.test/api/predictions/product-1?freq=D") },
      predictionContext,
    );
    assert.equal(response.status, 404);
    assert.deepEqual(plain(response.body), { error: "Produk tidak ditemukan" });
    assert.equal(state.productQuery.where.id, "product-1");
    assert.equal(state.productQuery.where.userId, "user-1");
    assert.equal(state.productQuery.where.dataset.type, "SALES");
    assert.equal(state.salesQuery, null);
  }
});

test("GET /api/predictions preserves ownership/frequency filters and response contract", async () => {
  const { get, state } = loadPredictionsRoute();
  const response = await get(
    { nextUrl: new URL("http://local.test/api/predictions/product-1?freq=D") },
    predictionContext,
  );
  assert.equal(response.status, 200);
  assert.equal(state.productQuery.where.userId, "user-1");
  assert.equal(state.productQuery.where.dataset.type, "SALES");
  assert.deepEqual(plain(state.salesQuery.where), { productId: "product-1" });
  assert.deepEqual(plain(state.predictionQuery.where), { productId: "product-1", freq: "D" });
  assert.deepEqual(state.reliabilityCalls[0][0], "product-1");
  assert.equal(state.reliabilityCalls[0][1], "D");
  assert.equal(state.reliabilityCalls[0][2].id, "pred-1");

  assert.deepEqual(Object.keys(response.body).sort(), [
    "confidence",
    "dataThroughDate",
    "evaluation_status",
    "fallback_used",
    "forecastGeneratedAt",
    "freq",
    "lastActualDate",
    "lastTransactionDate",
    "model_selected",
    "model_used",
    "predictions",
    "sales",
    "status",
    "strategy",
    "validation",
  ].sort());
  assert.equal(response.body.lastActualDate, "2026-12-17");
  assert.equal(response.body.lastTransactionDate, "2026-12-17");
  assert.equal(response.body.dataThroughDate, "2026-12-18");
  assert.equal(response.body.forecastGeneratedAt, "2026-12-18T01:00:00.000Z");
  assert.equal(response.body.sales.length, 2);
  assert.equal(response.body.predictions.length, 1);
  assert.equal(response.body.predictions[0].freq, "D");
});

test("GET /api/predictions returns null watermark and preserves legacy metadata when unset", async () => {
  const { get } = loadPredictionsRoute({
    products: [{ id: "product-1", userId: "user-1", dataset: { type: "SALES", dataThroughDate: null } }],
    predictions: [],
  });
  const response = await get(
    { nextUrl: new URL("http://local.test/api/predictions/product-1") },
    predictionContext,
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.dataThroughDate, null);
  assert.equal(response.body.lastActualDate, "2026-12-17");
  assert.equal(response.body.lastTransactionDate, "2026-12-17");
  assert.equal(response.body.forecastGeneratedAt, null);
  assert.equal(response.body.predictions.length, 0);
});

test("GET /api/predictions derives metadata frequency from latest prediction when freq is omitted", async () => {
  const { get, state } = loadPredictionsRoute({
    predictions: [
      {
        id: "pred-d",
        productId: "product-1",
        predictionDate: new Date("2026-12-19T00:00:00.000Z"),
        predictedSales: 8,
        freq: "D",
        createdAt: new Date("2026-12-18T01:00:00.000Z"),
      },
      {
        id: "pred-w",
        productId: "product-1",
        predictionDate: new Date("2026-12-21T00:00:00.000Z"),
        predictedSales: 9,
        freq: "W",
        createdAt: new Date("2026-12-18T02:00:00.000Z"),
      },
    ],
  });
  const response = await get(
    { nextUrl: new URL("http://local.test/api/predictions/product-1") },
    predictionContext,
  );
  assert.equal(response.status, 200);
  assert.equal(state.predictionQuery.where.freq, undefined);
  assert.equal(state.reliabilityCalls[0][1], "W");
  assert.equal(state.reliabilityCalls[0][2].id, "pred-w");
});

const selectionContext = { params: Promise.resolve({ productId: "product-1" }) };

test("GET /api/forecast/selection returns 401 without a session", async () => {
  const { get, state } = loadSelectionRoute({ session: null });
  const response = await get(
    { nextUrl: new URL("http://local.test/api/forecast/selection/product-1?frequency=D") },
    selectionContext,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(plain(response.body), { error: "Unauthorized" });
  assert.equal(state.productQuery, null);
});

test("GET /api/forecast/selection returns 400 for invalid frequency", async () => {
  const { get, state } = loadSelectionRoute();
  const response = await get(
    { nextUrl: new URL("http://local.test/api/forecast/selection/product-1?frequency=M") },
    selectionContext,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(plain(response.body), { error: "frequency harus D atau W" });
  assert.equal(state.productQuery, null);
});

test("GET /api/forecast/selection returns 404 for missing, other-owner, and non-SALES products", async () => {
  const cases = [
    { products: [] },
    { products: [{ id: "product-1", userId: "user-2", dataset: { type: "SALES" } }] },
    { products: [{ id: "product-1", userId: "user-1", dataset: { type: "REVIEW" } }] },
  ];
  for (const fixture of cases) {
    const { get, state } = loadSelectionRoute(fixture);
    const response = await get(
      { nextUrl: new URL("http://local.test/api/forecast/selection/product-1?frequency=D") },
      selectionContext,
    );
    assert.equal(response.status, 404);
    assert.deepEqual(plain(response.body), { error: "Produk tidak ditemukan" });
    assert.equal(state.productQuery.where.userId, "user-1");
    assert.equal(state.productQuery.where.dataset.type, "SALES");
    assert.equal(state.predictionQuery, null);
  }
});

test("GET /api/forecast/selection defaults to D and returns reliability contract", async () => {
  const { get, state } = loadSelectionRoute();
  const response = await get(
    { nextUrl: new URL("http://local.test/api/forecast/selection/product-1") },
    selectionContext,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(plain(state.predictionQuery.where), { productId: "product-1", freq: "D" });
  assert.deepEqual(plain(state.predictionQuery.orderBy), [
    { createdAt: "desc" },
    { predictionDate: "desc" },
  ]);
  assert.equal(state.reliabilityCalls[0][0], "product-1");
  assert.equal(state.reliabilityCalls[0][1], "D");
  assert.equal(state.reliabilityCalls[0][2].id, "pred-1");
  assert.equal(response.body.status, "success");
  assert.equal(response.body.freq, "D");
  assert.equal(response.body.confidence.score, 90);
  assert.equal(response.body.validation.wape, 10);
});

test("GET /api/forecast/selection accepts weekly frequency", async () => {
  const { get, state } = loadSelectionRoute();
  const response = await get(
    { nextUrl: new URL("http://local.test/api/forecast/selection/product-1?frequency=W") },
    selectionContext,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(plain(state.predictionQuery.where), { productId: "product-1", freq: "W" });
  assert.equal(state.reliabilityCalls[0][1], "W");
});
