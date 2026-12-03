import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  analyzeSentimentInternally,
  createSentimentAnalysisSummary,
  MAX_SENTIMENT_TEXT_LENGTH,
  recordSentimentAnalysisOutcome,
  resolveInternalAiBaseUrl,
  SentimentInputError,
  validateSentimentText,
} from "../../lib/internal-sentiment-client.mjs";

test("sentiment input validation shares the 10,000 UTF-16-unit contract", () => {
  assert.equal(MAX_SENTIMENT_TEXT_LENGTH, 10000);
  assert.equal(validateSentimentText("  ulasan  "), "ulasan");
  assert.equal(validateSentimentText("x".repeat(MAX_SENTIMENT_TEXT_LENGTH)).length, MAX_SENTIMENT_TEXT_LENGTH);
  for (const [input, code, status] of [
    [null, "SENTIMENT_INPUT_TYPE_INVALID", 400],
    [" \t ", "SENTIMENT_INPUT_TEXT_EMPTY", 400],
    ["x".repeat(MAX_SENTIMENT_TEXT_LENGTH + 1), "SENTIMENT_INPUT_TOO_LONG", 413],
    ["😀".repeat(MAX_SENTIMENT_TEXT_LENGTH / 2 + 1), "SENTIMENT_INPUT_TOO_LONG", 413],
    ["\ud800", "SENTIMENT_INPUT_UNICODE_INVALID", 400],
  ]) {
    assert.throws(
      () => validateSentimentText(input),
      (error) => error instanceof SentimentInputError && error.code === code && error.status === status,
    );
  }
});

test("invalid sentiment input is rejected before any service request", async () => {
  let calls = 0;
  await assert.rejects(
    analyzeSentimentInternally({
      serviceUrl: "http://localhost:8000",
      secret: "test-only-secret",
      text: "",
      fetchImpl: async () => { calls += 1; throw new Error("must not be called"); },
    }),
    (error) => error instanceof SentimentInputError && error.code === "SENTIMENT_INPUT_TEXT_EMPTY",
  );
  assert.equal(calls, 0);
});

test("accepts remote HTTPS service URLs", () => {
  assert.equal(
    resolveInternalAiBaseUrl("https://ai.example.test:8443/service/"),
    "https://ai.example.test:8443/service",
  );
});

test("accepts only local HTTP loopback targets", () => {
  for (const url of [
    "http://localhost:8000/",
    "HTTP://LOCALHOST:8000/",
    "http://127.0.0.1:8000",
    "http://127.0.0.0:8000",
    "http://127.255.255.255:8000",
    "http://127.24.6.8:8000",
    "http://[::1]:8000",
    "http://[0:0:0:0:0:0:0:1]:8000",
  ]) {
    assert.ok(resolveInternalAiBaseUrl(url), `${url} should be accepted`);
  }
});

test("rejects remote HTTP including private network addresses", () => {
  for (const url of [
    "http://ai.example.test:8000",
    "http://10.0.0.5:8000",
    "http://172.16.0.1:8000",
    "http://172.31.255.254:8000",
    "http://192.168.1.20:8000",
    "http://localhost.evil:8000",
    "http://3232235777:8000",
  ]) {
    assert.equal(resolveInternalAiBaseUrl(url), null);
  }
});

test("rejects unsupported schemes, malformed URLs, missing hosts, and URL credentials", () => {
  for (const url of [
    "ftp://ai.example.test/model",
    "file:///tmp/ai",
    "not a URL",
    "http://",
    "https://user:password@ai.example.test",
    "https://%75ser:pass%3Aword@ai.example.test",
    "https://ai.example.test/?token=private",
    "https://ai.example.test/#fragment",
    "https://ai.example.test/?",
    "https://ai.example.test/#",
    "https://localhost:8000/analyze?",
    "https://localhost:8000/analyze#",
  ]) {
    assert.equal(resolveInternalAiBaseUrl(url), null, `${url} should be rejected`);
  }
});

test("does not call fetch or send the secret when the URL is rejected", async () => {
  let calls = 0;
  const result = await analyzeSentimentInternally({
    serviceUrl: "http://192.168.1.20:8000",
    secret: "test-only-secret",
    text: "ulasan",
    fetchImpl: async () => {
      calls += 1;
      throw new Error("fetch must not run for an unsafe target");
    },
  });

  assert.deepEqual(result, { status: "fallback", reason: "unsafe_service_url" });
  assert.equal(calls, 0);
});

test("missing secret does not call the internal service", async () => {
  let calls = 0;
  const result = await analyzeSentimentInternally({
    serviceUrl: "http://localhost:8000",
    secret: "",
    text: "ulasan",
    fetchImpl: async () => {
      calls += 1;
      throw new Error("fetch must not run without a secret");
    },
  });

  assert.deepEqual(result, { status: "fallback", reason: "missing_secret" });
  assert.equal(calls, 0);
});

test("FastAPI authentication rejection is a fallback outcome, not an AI result", async () => {
  let requestOptions;
  const result = await analyzeSentimentInternally({
    serviceUrl: "https://ai.example.test",
    secret: "test-only-secret",
    text: "ulasan",
    fetchImpl: async (_url, options) => {
      requestOptions = options;
      return new Response(JSON.stringify({ detail: "Unauthorized" }), { status: 401 });
    },
  });

  assert.deepEqual(result, {
    status: "fallback",
    reason: "authentication_rejected",
    upstreamStatus: 401,
  });
  assert.equal(new Headers(requestOptions.headers).get("x-internal-api-secret"), "test-only-secret");
  const summary = createSentimentAnalysisSummary();
  recordSentimentAnalysisOutcome(summary, result);
  assert.deepEqual(summary, {
    analyzedByAi: 0,
    fallbackNeutral: 1,
    fallbackByReason: { authentication_rejected: 1 },
  });
});

test("all redirect statuses are rejected with manual redirect mode and no second fetch", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const calls = [];
    const result = await analyzeSentimentInternally({
      serviceUrl: "https://ai.example.test",
      secret: "test-only-secret",
      text: "ulasan",
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return new Response(null, {
          status,
          headers: { Location: "https://redirect-attacker.example/collect" },
        });
      },
    });

    assert.deepEqual(result, {
      status: "fallback",
      reason: "redirect_rejected",
      upstreamStatus: status,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.redirect, "manual");
    assert.equal(new Headers(calls[0].options.headers).get("x-internal-api-secret"), "test-only-secret");
    assert.equal(calls.some(({ url }) => url.includes("redirect-attacker.example")), false);

    const summary = createSentimentAnalysisSummary();
    recordSentimentAnalysisOutcome(summary, result);
    assert.equal(summary.analyzedByAi, 0);
    assert.equal(summary.fallbackNeutral, 1);
    assert.deepEqual(summary.fallbackByReason, { redirect_rejected: 1 });
  }
});

test("real loopback redirect is not followed and does not forward the secret", async () => {
  let secondRequestCount = 0;
  let secretReachedSecond = false;
  const listen = (server) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  const close = (server) => new Promise((resolve) => server.close(resolve));

  const second = createServer((request, response) => {
    secondRequestCount += 1;
    secretReachedSecond = request.headers["x-internal-api-secret"] === "test-only-secret";
    response.end("unexpected second request");
  });
  const secondPort = await listen(second);
  const first = createServer((_request, response) => {
    response.statusCode = 302;
    response.setHeader("Location", `http://127.0.0.1:${secondPort}/collect`);
    response.end();
  });
  const firstPort = await listen(first);

  try {
    const result = await analyzeSentimentInternally({
      serviceUrl: `http://127.0.0.1:${firstPort}`,
      secret: "test-only-secret",
      text: "ulasan",
    });

    assert.deepEqual(result, {
      status: "fallback",
      reason: "redirect_rejected",
      upstreamStatus: 302,
    });
    assert.equal(secondRequestCount, 0);
    assert.equal(secretReachedSecond, false);
  } finally {
    await Promise.all([close(first), close(second)]);
  }
});

test("missing secret is counted as fallback, not AI analysis", async () => {
  const result = await analyzeSentimentInternally({
    serviceUrl: "http://localhost:8000",
    secret: undefined,
    text: "ulasan",
    fetchImpl: async () => { throw new Error("must not be called"); },
  });
  const summary = createSentimentAnalysisSummary();
  recordSentimentAnalysisOutcome(summary, result);

  assert.equal(summary.analyzedByAi, 0);
  assert.equal(summary.fallbackNeutral, 1);
  assert.deepEqual(summary.fallbackByReason, { missing_secret: 1 });
});

test("canonical FastAPI sentiment responses are analyzed without neutral fallback", async () => {
  for (const sentiment of ["positive", "negative", "neutral"]) {
    const result = await analyzeSentimentInternally({
      serviceUrl: "http://localhost:8000",
      secret: "test-only-secret",
      text: "bagus",
      fetchImpl: async () => new Response(JSON.stringify({ sentiment }), { status: 200 }),
    });

    assert.deepEqual(result, { status: "analyzed", sentiment });
    const summary = createSentimentAnalysisSummary();
    recordSentimentAnalysisOutcome(summary, result);
    assert.deepEqual(summary, {
      analyzedByAi: 1,
      fallbackNeutral: 0,
      fallbackByReason: {},
    });
  }
});

test("empty, malformed, and unsupported sentiment responses become fallback", async () => {
  for (const response of [
    new Response(null, { status: 200 }),
    new Response("not-json", { status: 200 }),
    new Response(JSON.stringify({ sentiment: "" }), { status: 200 }),
    new Response(JSON.stringify({ sentiment: null }), { status: 200 }),
    new Response(JSON.stringify({ sentiment: "unknown" }), { status: 200 }),
  ]) {
    const result = await analyzeSentimentInternally({
      serviceUrl: "https://ai.example.test",
      secret: "test-only-secret",
      text: "ulasan",
      fetchImpl: async () => response,
    });
    assert.equal(result.status, "fallback");
    assert.equal(result.reason, "invalid_response");
  }
});

test("explicit invalid model output is classified as an invalid response", async () => {
  const result = await analyzeSentimentInternally({
    serviceUrl: "https://ai.example.test",
    secret: "test-only-secret",
    text: "ulasan",
    fetchImpl: async () => new Response(JSON.stringify({ detail: "unavailable" }), {
      status: 503,
      headers: { "x-sentiment-error-code": "invalid_model_output" },
    }),
  });
  assert.deepEqual(result, {
    status: "fallback",
    reason: "invalid_response",
    upstreamStatus: 503,
  });
});
