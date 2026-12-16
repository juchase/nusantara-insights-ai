import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  analyzeSentimentInternally as actualAnalyzeSentimentInternally,
  resolveSentimentServiceUrl,
  SentimentInputError,
  validateSentimentText,
} from "../../lib/internal-sentiment-client.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");

function transpileRoute(path) {
  const routePath = fileURLToPath(new URL(path, import.meta.url));
  const source = readFileSync(routePath, "utf8");
  return {
    routePath,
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

const notificationsRoute = transpileRoute("../../app/api/notifications/route.ts");
const reviewsRoute = transpileRoute("../../app/api/reviews/route.ts");

function loadNotificationsRoute({ session = null, env = {} } = {}) {
  const routeEnv = {
    INTERNAL_API_SECRET: "test-only-secret",
    ...env,
  };
  const created = [];
  const modules = {
    "next/server": {
      NextResponse: {
        json: (body, init = {}) => ({ body, status: init.status ?? 200 }),
      },
    },
    "next-auth": {
      getServerSession: async () => session,
    },
    "../auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": {
      prisma: {
        notification: {
          create: async ({ data }) => {
            created.push(data);
            return { id: "notification-1", ...data };
          },
        },
      },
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
    Headers,
    Buffer,
  };
  vm.runInNewContext(notificationsRoute.compiled, sandbox, {
    filename: notificationsRoute.routePath,
  });
  return { post: exports.POST, created };
}

function notificationRequest({ secret, body, hasSecret = true } = {}) {
  const headers = new Headers();
  if (hasSecret && secret !== undefined) {
    headers.set("x-internal-api-secret", secret);
  }
  return {
    headers,
    json: async () => body ?? {
      userId: "target-user",
      title: "Hello",
      message: "Message",
      type: "info",
    },
  };
}

test("notifications trusted internal calls accept only matching constant-time secrets", async () => {
  const secret = "test-only-secret";
  const body = {
    userId: "target-user",
    title: "Hello",
    message: "Message",
    type: "info",
  };
  const trusted = loadNotificationsRoute();
  const accepted = await trusted.post(notificationRequest({ secret, body }));
  assert.equal(accepted.status, 201);
  assert.equal(trusted.created.length, 1);
  assert.equal(trusted.created[0].userId, "target-user");

  for (const invalid of [
    { secret: undefined, hasSecret: false },
    { secret: "" },
    { secret: "short" },
    { secret: "wrong-secret-value" },
    { secret: `${secret}-extra` },
  ]) {
    const route = loadNotificationsRoute();
    const response = await route.post(notificationRequest({ ...invalid, body }));
    assert.equal(response.status, 401);
    assert.equal(route.created.length, 0);
  }
});

test("notifications authenticated users still create only their own notification", async () => {
  const route = loadNotificationsRoute({
    session: { user: { id: "session-user" } },
  });
  const response = await route.post(
    notificationRequest({
      secret: undefined,
      hasSecret: false,
      body: {
        userId: "other-user",
        title: "Hello",
        message: "Message",
        type: "info",
      },
    }),
  );
  assert.equal(response.status, 201);
  assert.equal(route.created[0].userId, "session-user");
});

function loadReviewsRoute({ failureMessage = null, analyzeResult } = {}) {
  const routeEnv = {
    INTERNAL_API_SECRET: "test-only-secret",
  };
  const logs = [];
  const modules = {
    "next/server": {
      NextResponse: {
        json: (body, init = {}) => ({ body, status: init.status ?? 200 }),
      },
    },
    "next-auth": {
      getServerSession: async () => ({ user: { id: "user-1" } }),
    },
    "../auth/[...nextauth]/route": { authOptions: {} },
    "@/lib/prisma": {
      prisma: {
        product: {
          findFirst: async () => ({ id: "product-1" }),
        },
      },
    },
    "@/lib/internal-sentiment-client.mjs": {
      analyzeSentimentInternally:
        analyzeResult ??
        (async (args) =>
          actualAnalyzeSentimentInternally({
            ...args,
            fetchImpl: async () =>
              new Response(JSON.stringify({ sentiment: "positive" }), { status: 200 }),
          })),
      resolveSentimentServiceUrl,
      SentimentInputError,
      validateSentimentText,
    },
    "@/lib/keyword-summary-stage.mjs": {
      createReviewAndEnqueueKeywordSummaryStage: async () => {
        if (failureMessage) throw new Error(failureMessage);
        return { review: { id: "review-1", reviewText: "Bagus" } };
      },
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
    console: {
      log() {},
      warn() {},
      error: (...args) => logs.push(args),
    },
    Buffer,
    Response,
    Headers,
  };
  vm.runInNewContext(reviewsRoute.compiled, sandbox, {
    filename: reviewsRoute.routePath,
  });
  return { post: exports.POST, logs };
}

function reviewRequest() {
  return {
    json: async () => ({
      reviewText: "Bagus sekali",
      rating: 5,
      productId: "product-1",
    }),
  };
}

test("reviews route preserves success contract", async () => {
  const route = loadReviewsRoute();
  const response = await route.post(reviewRequest());
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(response.body)), {
    data: { id: "review-1", reviewText: "Bagus" },
  });
});

test("reviews route hides internal error messages and logs only safe category", async () => {
  const sensitive = "password=super-secret database failure";
  const route = loadReviewsRoute({ failureMessage: sensitive });
  const response = await route.post(reviewRequest());
  assert.equal(response.status, 500);
  assert.deepEqual(JSON.parse(JSON.stringify(response.body)), {
    error: "Internal Server Error",
  });
  assert.doesNotMatch(JSON.stringify(response.body), /super-secret|password|database failure/);
  assert.equal(route.logs.length, 1);
  assert.doesNotMatch(JSON.stringify(route.logs), /super-secret|password|database failure/);
});

test("security hardening source checks retain constant-time comparison and generic errors", () => {
  assert.match(notificationsRoute.source, /timingSafeEqual/);
  assert.match(notificationsRoute.source, /supplied\.length !== expected\.length/);
  assert.doesNotMatch(reviewsRoute.source, /error instanceof Error \? error\.message/);
});
