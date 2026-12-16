import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { requestInternalService } from "../../lib/internal-api-client.mjs";
import { resolveSentimentServiceUrl } from "../../lib/internal-sentiment-client.mjs";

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

function loadForecastPost(env = {}) {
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
    "@/app/api/auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": {
      prisma: {
        product: {
          findFirst: async () => ({ id: "product-1" }),
        },
      },
    },
    "@/lib/internal-api-client.mjs": {
      requestInternalService: (options) =>
        requestInternalService({
          ...options,
          fetchImpl: async (url, request) => {
            fetchCalls.push({ url, request });
            return new Response(JSON.stringify({ success: true, status: "success" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        }),
    },
    "@/lib/internal-sentiment-client.mjs": {
      resolveSentimentServiceUrl,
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
  return { post: exports.POST, fetchCalls };
}

function makeRequest(frequency = "D") {
  return {
    nextUrl: new URL(`http://localhost/api/forecast/v2/product-1?frequency=${frequency}`),
  };
}

const productContext = { params: Promise.resolve({ productid: "product-1" }) };

test("Forecast POST falls back to loopback when AI_SERVICE_URL is unavailable", async () => {
  const { post, fetchCalls } = loadForecastPost({});
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "http://127.0.0.1:8000/forecast/v2/product-1?frequency=D");
  assert.equal(fetchCalls[0].request.method, "POST");
  assert.equal(
    new Headers(fetchCalls[0].request.headers).get("x-internal-api-secret"),
    "test-only-secret",
  );
});

test("Forecast POST accepts valid localhost and HTTPS AI_SERVICE_URL values", async () => {
  const cases = [
    ["http://localhost:8000", "http://localhost:8000/forecast/v2/product-1?frequency=D"],
    ["https://ai.example.test/", "https://ai.example.test/forecast/v2/product-1?frequency=W"],
  ];
  for (const [url, expectedUrl] of cases) {
    const frequency = url.startsWith("https") ? "W" : "D";
    const { post, fetchCalls } = loadForecastPost({ AI_SERVICE_URL: url });
    const response = await post(makeRequest(frequency), productContext);
    assert.equal(response.status, 200);
    assert.equal(fetchCalls[0].url, expectedUrl);
    assert.equal(
      new Headers(fetchCalls[0].request.headers).get("x-internal-api-secret"),
      "test-only-secret",
    );
  }
});

test("Forecast POST rejects HTTP non-loopback AI_SERVICE_URL without fetching", async () => {
  const { post, fetchCalls } = loadForecastPost({
    AI_SERVICE_URL: "http://10.0.0.5:8000",
  });
  const response = await post(makeRequest(), productContext);
  assert.equal(response.status, 503);
  assert.equal(response.body.category, "unsafe_service_url");
  assert.equal(fetchCalls.length, 0);
});

test("Forecast route uses the shared URL resolver", () => {
  const source = readFileSync(routePath, "utf8");
  assert.match(source, /resolveSentimentServiceUrl\(process\.env\)/);
  assert.doesNotMatch(source, /process\.env\.AI_SERVICE_URL/);
});
