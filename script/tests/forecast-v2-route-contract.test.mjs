import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(
  new URL("../../app/api/forecast/v2/[productid]/route.ts", import.meta.url),
);
const compiledRoute = ts.transpileModule(readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

const SECRET = "sentinel-internal-secret-9f2a";
const INTERNAL_URL = "https://internal-ai.example.test";

function matchesProduct(product, where) {
  if (!product || !where) return false;
  if (where.id !== undefined && product.id !== where.id) return false;
  if (where.userId !== undefined && product.userId !== where.userId) return false;
  if (where.dataset?.type !== undefined && product.dataset?.type !== where.dataset.type) {
    return false;
  }
  return true;
}

function loadForecastPost({
  session = { user: { id: "user-1" } },
  env = { INTERNAL_API_SECRET: SECRET, AI_SERVICE_URL: INTERNAL_URL },
  products = [{
    id: "product-1",
    userId: "user-1",
    dataset: { type: "SALES" },
  }],
  requestResult = {
    ok: true,
    response: new Response(JSON.stringify({ success: true, status: "success" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  },
  requestThrows = null,
} = {}) {
  const state = {
    productQuery: null,
    internalRequestOptions: null,
    internalRequestCalls: 0,
    consoleErrors: [],
  };
  const requestInternalService = async (options) => {
    state.internalRequestOptions = options;
    state.internalRequestCalls += 1;
    if (requestThrows) throw requestThrows;
    return requestResult;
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
      },
    },
    "@/lib/internal-api-client.mjs": { requestInternalService },
    "@/lib/internal-sentiment-client.mjs": {
      resolveSentimentServiceUrl: (routeEnv) =>
        routeEnv.AI_SERVICE_URL ?? "http://127.0.0.1:8000",
    },
  };
  const exports = {};
  const sandbox = {
    exports,
    module: { exports },
    require(specifier) {
      if (specifier in modules) return modules[specifier];
      return require(specifier);
    },
    process: { env },
    console: {
      log() {},
      warn() {},
      error: (...args) => state.consoleErrors.push(args),
    },
    Buffer,
    Response,
    Headers,
    URL,
    URLSearchParams,
    AbortSignal,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(compiledRoute, sandbox, { filename: routePath });
  return { post: exports.POST, state };
}

function makeRequest(frequency = "D") {
  return {
    nextUrl: new URL(`http://localhost/api/forecast/v2/product-1?frequency=${frequency}`),
  };
}

const productContext = { params: Promise.resolve({ productid: "product-1" }) };

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertNoSensitiveLeak(response, extras = []) {
  const serialized = JSON.stringify(response.body);
  for (const forbidden of [SECRET, INTERNAL_URL, ...extras]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `response body leaked sensitive value: ${forbidden}`,
    );
  }
}

test("POST /api/forecast/v2 returns 401 without a session and does not call upstream", async () => {
  const { post, state } = loadForecastPost({ session: null });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 401);
  assert.deepEqual(plain(response.body), { error: "Unauthorized" });
  assert.equal(state.internalRequestCalls, 0);
});

test("POST /api/forecast/v2 returns 400 for invalid frequency and does not call upstream", async () => {
  const { post, state } = loadForecastPost();
  const response = await post(makeRequest("M"), productContext);
  assert.equal(response.status, 400);
  assert.deepEqual(plain(response.body), { error: "frequency harus D atau W" });
  assert.equal(state.internalRequestCalls, 0);
  assertNoSensitiveLeak(response);
});

test("POST /api/forecast/v2 returns 404 when product is missing", async () => {
  const { post, state } = loadForecastPost({
    products: [{ id: "other-product", userId: "user-1", dataset: { type: "SALES" } }],
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 404);
  assert.deepEqual(plain(response.body), { error: "Produk tidak ditemukan" });
  assert.equal(state.internalRequestCalls, 0);
  assert.equal(state.productQuery.where.id, "product-1");
  assert.equal(state.productQuery.where.userId, "user-1");
  assert.equal(state.productQuery.where.dataset.type, "SALES");
});

test("POST /api/forecast/v2 returns 404 for a product owned by another user", async () => {
  const { post, state } = loadForecastPost({
    products: [{ id: "product-1", userId: "user-2", dataset: { type: "SALES" } }],
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 404);
  assert.equal(state.productQuery.where.userId, "user-1");
  assert.equal(state.internalRequestCalls, 0);
});

test("POST /api/forecast/v2 returns 404 for a non-SALES dataset product", async () => {
  const { post, state } = loadForecastPost({
    products: [{ id: "product-1", userId: "user-1", dataset: { type: "REVIEW" } }],
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 404);
  assert.equal(state.productQuery.where.dataset.type, "SALES");
  assert.equal(state.internalRequestCalls, 0);
});

test("POST /api/forecast/v2 returns 503 when INTERNAL_API_SECRET is missing", async () => {
  const { post, state } = loadForecastPost({
    env: { AI_SERVICE_URL: INTERNAL_URL },
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 503);
  assert.deepEqual(plain(response.body), { error: "INTERNAL_API_SECRET belum dikonfigurasi" });
  assert.equal(state.internalRequestCalls, 0);
  assertNoSensitiveLeak(response);
});

test("POST /api/forecast/v2 returns 504 on upstream timeout without leaking internals", async () => {
  const { post, state } = loadForecastPost({
    requestResult: { ok: false, category: "timeout" },
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 504);
  assert.deepEqual(plain(response.body), {
    error: "AI service tidak tersedia",
    category: "timeout",
  });
  assert.equal(state.internalRequestCalls, 1);
  assert.equal(state.internalRequestOptions.secret, SECRET);
  assert.equal(state.internalRequestOptions.serviceUrl, INTERNAL_URL);
  assertNoSensitiveLeak(response);
});

test("POST /api/forecast/v2 maps upstream 422 to 422 and hides upstream detail", async () => {
  const upstreamDetail = "upstream secret detail 422-sentinel";
  const { post } = loadForecastPost({
    requestResult: {
      ok: true,
      response: new Response(JSON.stringify({ detail: upstreamDetail }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      }),
    },
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 422);
  assert.deepEqual(plain(response.body), {
    error: "Forecasting V2 gagal",
    category: "upstream_http_error",
  });
  assertNoSensitiveLeak(response, [upstreamDetail]);
});

test("POST /api/forecast/v2 maps upstream 500 to 502 and hides upstream detail", async () => {
  const upstreamDetail = "internal stack trace 500-sentinel";
  const { post } = loadForecastPost({
    requestResult: {
      ok: true,
      response: new Response(JSON.stringify({ detail: upstreamDetail }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    },
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 502);
  assert.deepEqual(plain(response.body), {
    error: "Forecasting V2 gagal",
    category: "upstream_http_error",
  });
  assertNoSensitiveLeak(response, [upstreamDetail]);
});

test("POST /api/forecast/v2 maps malformed non-JSON 200 response to 502", async () => {
  const malformed = "not-json-upstream-body-sentinel";
  const { post } = loadForecastPost({
    requestResult: {
      ok: true,
      response: new Response(malformed, {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }),
    },
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 502);
  assert.deepEqual(plain(response.body), {
    error: "AI service mengembalikan respons tidak valid",
  });
  assertNoSensitiveLeak(response, [malformed]);
});

test("POST /api/forecast/v2 maps unexpected client exception to 503 without leaking message", async () => {
  const exceptionMessage = "transport exception secret 503-sentinel";
  const { post } = loadForecastPost({
    requestThrows: new Error(exceptionMessage),
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 503);
  assert.deepEqual(plain(response.body), { error: "AI service tidak dapat dijangkau" });
  assertNoSensitiveLeak(response, [exceptionMessage]);
});

test("POST /api/forecast/v2 passes successful payload through and does not leak request internals", async () => {
  const payload = {
    success: true,
    status: "success",
    product_id: "product-1",
    freq: "W",
    model_used: "naive",
    forecast: [{ date: "2026-12-21", predicted_sales: 4 }],
  };
  const { post, state } = loadForecastPost({
    requestResult: {
      ok: true,
      response: new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    },
  });
  const response = await post(makeRequest("W"), productContext);
  assert.equal(response.status, 200);
  assert.deepEqual(plain(response.body), payload);
  assert.equal(state.internalRequestOptions.path, "/forecast/v2/product-1?frequency=W");
  assert.equal(state.internalRequestOptions.timeoutMs, 120000);
  assert.equal(state.internalRequestOptions.secret, SECRET);
  assert.equal(state.internalRequestOptions.serviceUrl, INTERNAL_URL);
  assertNoSensitiveLeak(response);
});
