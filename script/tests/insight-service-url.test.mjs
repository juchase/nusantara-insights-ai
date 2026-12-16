import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { requestInternalService } from "../../lib/internal-api-client.mjs";
import { resolveSentimentServiceUrl } from "../../lib/internal-sentiment-client.mjs";
import {
  InsightGenerationRequestError,
  normalizeInsightGenerationRequest,
} from "../../lib/insight-generation-request.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(
  new URL("../../app/api/insights/[productId]/route.ts", import.meta.url),
);
const compiledRoute = ts.transpileModule(readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

function loadInsightPost(env = {}) {
  const routeEnv = {
    INTERNAL_API_SECRET: "test-only-secret",
    ...env,
  };
  const fetchCalls = [];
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
          findFirst: async () => ({ id: "product-1" }),
        },
      },
    },
    "@/lib/insight-mapping-provenance.mjs": { resolveInsightReviewProduct: () => ({ allowed: true }) },
    "@/lib/sentiment-aggregation.mjs": { isCanonicalSentiment: () => false, summarizeSentiments: () => ({}) },
    "@/lib/insight-sentiment-view.mjs": { buildInsightSentimentView: () => ({}) },
    "@/lib/forecast-chart-metrics.mjs": {
      deriveInsightGrowthMetrics: () => ({
        growthPercentage: 0,
        forecastTrend: "stable",
        lowVolume: false,
      }),
    },
    "@/lib/insight-generation-request.mjs": {
      InsightGenerationRequestError,
      normalizeInsightGenerationRequest,
    },
    "@/lib/insight-reader-context.mjs": {
      InsightReaderContextError: class InsightReaderContextError extends Error {},
      buildInsightReaderWhere: () => ({}),
      getInsightContextDescriptor: () => ({}),
      parseInsightReaderContext: () => ({ kind: "auto" }),
      selectAvailableInsightContext: () => ({ kind: "none" }),
    },
    "@/lib/internal-api-client.mjs": {
      requestInternalService: (options) =>
        requestInternalService({
          ...options,
          fetchImpl: async (url, request) => {
            fetchCalls.push({ url, request });
            return new Response(JSON.stringify({ insight: "ok" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        }),
    },
    "@/lib/internal-sentiment-client.mjs": (() => {
      return { resolveSentimentServiceUrl };
    })(),
  };
  const exports = {};
  const sandbox = {
    exports,
    module: { exports },
    require(specifier) {
      if (specifier in modules) return modules[specifier];
      return require(specifier);
    },
    process: { env: routeEnv },
    console: { log() {}, warn() {}, error() {} },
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
  assert.equal(typeof exports.POST, "function");
  return {
    post: exports.POST,
    fetchCalls,
    env: routeEnv,
  };
}

function makeRequest() {
  return {
    json: async () => ({ frequency: "D", scope: "SALES_ONLY" }),
  };
}

const productContext = { params: Promise.resolve({ productId: "product-1" }) };

test("Insight POST falls back to loopback when AI_SERVICE_URL is unavailable", async () => {
  const { post, fetchCalls } = loadInsightPost({});
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(response.body)), { insight: "ok" });
  assert.equal(fetchCalls.length, 1);
  assert.equal(
    fetchCalls[0].url,
    "http://127.0.0.1:8000/generate-insight/product-1",
  );
  assert.equal(
    new Headers(fetchCalls[0].request.headers).get("x-internal-api-secret"),
    "test-only-secret",
  );
  assert.equal(fetchCalls[0].request.method, "POST");
});

test("Insight POST accepts a valid localhost AI_SERVICE_URL", async () => {
  const { post, fetchCalls } = loadInsightPost({
    AI_SERVICE_URL: "http://localhost:8000",
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(
    fetchCalls[0].url,
    "http://localhost:8000/generate-insight/product-1",
  );
});

test("Insight POST accepts a valid HTTPS AI_SERVICE_URL", async () => {
  const { post, fetchCalls } = loadInsightPost({
    AI_SERVICE_URL: "https://ai.example.test/",
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(
    fetchCalls[0].url,
    "https://ai.example.test/generate-insight/product-1",
  );
});

test("Insight POST rejects HTTP non-loopback AI_SERVICE_URL without fetching", async () => {
  const { post, fetchCalls } = loadInsightPost({
    AI_SERVICE_URL: "http://10.0.0.5:8000",
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 503);
  assert.equal(response.body.category, "unsafe_service_url");
  assert.equal(fetchCalls.length, 0);
});

test("Insight route uses the shared URL resolver", () => {
  const source = readFileSync(routePath, "utf8");
  assert.match(source, /resolveSentimentServiceUrl\(process\.env\)/);
});
