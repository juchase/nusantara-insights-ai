import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { resolveSentimentServiceUrl } from "../../lib/internal-sentiment-client.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(
  new URL("../../app/api/demo/spawn/route.ts", import.meta.url),
);
const source = readFileSync(routePath, "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

function loadDemoSpawn({
  env = {},
  requestInternalService,
  console: consoleImpl,
  afterImpl,
} = {}) {
  const routeEnv = {
    INTERNAL_API_SECRET: "test-only-secret",
    ...env,
  };
  const afterCallbacks = [];
  const tx = {
    user: { create: async ({ data }) => ({ ...data }) },
    dataset: {
      create: async ({ data }) => ({
        ...data,
        id: `dataset-${Math.random().toString(36).slice(2)}`,
      }),
    },
    product: {
      create: async ({ data }) => ({ ...data }),
    },
    review: { createMany: async () => ({ count: 5 }) },
    sales: { createMany: async () => ({ count: 10 }) },
    notification: { createMany: async () => ({ count: 2 }) },
  };
  const prisma = {
    $transaction: async (callback) => callback(tx),
  };
  const modules = {
    "next/server": {
      NextResponse: {
        json: (body, init = {}) => ({ body, status: init.status ?? 200 }),
      },
      after:
        afterImpl ??
        ((callback) => {
          afterCallbacks.push(callback);
        }),
    },
    "@/lib/prisma": { prisma },
    "@/lib/internal-api-client.mjs": {
      requestInternalService:
        requestInternalService ??
        (async () => ({ ok: true, response: new Response("{}", { status: 200 }) })),
    },
    "@/lib/internal-sentiment-client.mjs": {
      resolveSentimentServiceUrl: (envArg) =>
        resolveSentimentServiceUrl(envArg ?? routeEnv),
    },
    "@/lib/keyword-summary-lock.mjs": {
      lockKeywordSummaryProducts: async (_tx, ids) => ids,
    },
    "@/lib/demo-abuse-guards.mjs": {
      assertDemoCapacity: async () => undefined,
      DemoCapacityError: class DemoCapacityError extends Error {
        constructor(message) {
          super(message);
          this.retryAt = null;
        }
      },
    },
    bcryptjs: {
      hash: async () => "hashed-password",
    },
    "@prisma/client": {
      Product: class Product {},
    },
  };
  const logs = { warn: [], error: [] };
  const exports = {};
  const sandbox = {
    exports,
    module: { exports },
    require(specifier) {
      if (specifier in modules) return modules[specifier];
      return require(specifier);
    },
    process: { env: routeEnv },
    console: consoleImpl ?? {
      log() {},
      warn: (message) => logs.warn.push(message),
      error: (...args) => logs.error.push(args),
    },
    Response,
    Headers,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(compiled, sandbox, { filename: routePath });
  return { post: exports.POST, afterCallbacks, logs };
}

test("demo spawn uses the shared URL fallback, secret, timeouts, and forecast-before-insight ordering", async () => {
  const requests = [];
  let resolveForecastDaily;
  const forecastDailyResponse = new Promise((resolve) => {
    resolveForecastDaily = resolve;
  });
  const { post, afterCallbacks, logs } = loadDemoSpawn({
    env: {},
    requestInternalService: async (request) => {
      requests.push(request);
      if (request.path.startsWith("/forecast/") && request.path.endsWith("frequency=D")) {
        return forecastDailyResponse;
      }
      return { ok: true, response: new Response("{}", { status: 200 }) };
    },
  });

  const response = await post();
  const body = JSON.parse(JSON.stringify(response.body));
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(requests.length, 0, "AI warmup must not run before the demo response is created");
  assert.equal(afterCallbacks.length, 1);

  const warmup = afterCallbacks[0]();
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(requests.some((request) => request.path.startsWith("/forecast/")));
  const forecastDailyIndex = requests.findIndex(
    (request) => request.path.startsWith("/forecast/") && request.path.endsWith("frequency=D"),
  );
  assert.equal(
    requests.some((request) => request.path.startsWith("/generate-insight/")),
    false,
    "Daily insight must wait for Daily forecast",
  );
  assert.ok(
    requests.some((request) => request.path.startsWith("/forecast/") && request.path.endsWith("frequency=W")),
  );
  assert.ok(
    requests.some((request) => request.path.startsWith("/rebuild-keywords/")),
  );

  resolveForecastDaily({ ok: true, response: new Response("{}", { status: 200 }) });
  await warmup;

  const insightIndex = requests.findIndex((request) =>
    request.path.startsWith("/generate-insight/"),
  );
  assert.ok(forecastDailyIndex >= 0);
  assert.ok(insightIndex > forecastDailyIndex);
  for (const request of requests) {
    assert.equal(request.serviceUrl, "http://127.0.0.1:8000");
    assert.equal(request.secret, "test-only-secret");
    assert.equal(request.timeoutMs, 120000);
    assert.ok(request.timeoutMs !== 5000);
  }
  assert.equal(logs.warn.length, 0);
});

test("demo spawn logs partial downstream failures without failing the demo response", async () => {
  const { post, afterCallbacks, logs } = loadDemoSpawn({
    env: {},
    requestInternalService: async (request) => {
      if (request.path.startsWith("/forecast/") && request.path.endsWith("frequency=W")) {
        return { ok: false, category: "service_unavailable" };
      }
      if (request.path.startsWith("/rebuild-keywords/")) {
        throw new Error("keyword rebuild failed");
      }
      return { ok: true, response: new Response("{}", { status: 200 }) };
    },
  });

  const response = await post();
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(JSON.stringify(response.body)).success, true);
  await afterCallbacks[0]();
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0]), /Demo AI initialization failures: 2/);
  assert.doesNotMatch(String(logs.warn[0]), /test-only-secret|http:\/\/|https:\/\//);
});

test("demo spawn keeps success when after scheduling fails and logs safe category", async () => {
  const requests = [];
  const { post, logs } = loadDemoSpawn({
    env: {},
    afterImpl: () => {
      throw new Error("after unavailable: test-only-secret demo_user@example.com");
    },
    requestInternalService: async (request) => {
      requests.push(request);
      return { ok: true, response: new Response("{}", { status: 200 }) };
    },
  });

  const response = await post();
  const body = JSON.parse(JSON.stringify(response.body));
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(typeof body.credentials?.email, "string");
  assert.equal(typeof body.credentials?.password, "string");
  assert.equal(requests.length, 0, "failed scheduling must not run warmup");
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0]), /not scheduled/);
  assert.match(String(logs.warn[0]), /after_scheduling_failed/);
  assert.doesNotMatch(String(logs.warn[0]), /test-only-secret|demo_user@example\.com|http:\/\/|https:\/\//);
});

test("demo spawn source uses shared resolver and no raw AI_SERVICE_URL", () => {
  assert.match(source, /resolveSentimentServiceUrl\(process\.env\)/);
  assert.doesNotMatch(source, /process\.env\.AI_SERVICE_URL/);
  assert.doesNotMatch(source, /timeoutMs:\s*5000/);
});
