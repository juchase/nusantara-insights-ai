import assert from "node:assert/strict";
import test from "node:test";
import {
  requestInternalService,
  resolveInternalServiceBaseUrl,
} from "../../lib/internal-api-client.mjs";
import {
  DEFAULT_SENTIMENT_SERVICE_URL,
  resolveSentimentServiceUrl,
} from "../../lib/internal-sentiment-client.mjs";
import {
  classifyKeywordSummaryFailure,
} from "../../lib/keyword-summary-stage.mjs";
import {
  KeywordWorkerConfigurationError,
  readKeywordWorkerConfiguration,
} from "../../lib/keyword-summary-worker-runtime.mjs";

const baseEnv = {
  DATABASE_URL: "postgresql://user:password@localhost:5432/test",
  INTERNAL_API_SECRET: "test-only-secret",
};

test("keyword worker configuration uses the shared URL fallback order", () => {
  assert.equal(
    readKeywordWorkerConfiguration({
      ...baseEnv,
      AI_SERVICE_URL: "https://ai.example.test/",
      NEXT_PUBLIC_API_BASE_URL: "http://localhost:9000",
    }).aiServiceBaseUrl,
    "https://ai.example.test",
  );
  assert.equal(
    readKeywordWorkerConfiguration({
      ...baseEnv,
      AI_SERVICE_URL: "",
      NEXT_PUBLIC_API_BASE_URL: "http://localhost:9000",
    }).aiServiceBaseUrl,
    "http://localhost:9000",
  );
  assert.equal(
    readKeywordWorkerConfiguration({
      ...baseEnv,
      AI_SERVICE_URL: "",
      NEXT_PUBLIC_API_BASE_URL: "",
    }).aiServiceBaseUrl,
    DEFAULT_SENTIMENT_SERVICE_URL,
  );
  assert.equal(
    resolveSentimentServiceUrl({}),
    "http://127.0.0.1:8000",
  );
});

test("keyword worker rejects unsafe or invalid service URLs", () => {
  for (const AI_SERVICE_URL of [
    "http://10.0.0.5:8000",
    "ftp://ai.example.test",
    "https://user:pass@ai.example.test",
  ]) {
    assert.throws(
      () =>
        readKeywordWorkerConfiguration({
          ...baseEnv,
          AI_SERVICE_URL,
        }),
      (error) =>
        error instanceof KeywordWorkerConfigurationError &&
        error.code === "AI_SERVICE_URL_INVALID",
    );
  }
});

test("keyword request receives a valid resolved URL and the internal secret header", async () => {
  const config = readKeywordWorkerConfiguration({
    ...baseEnv,
    AI_SERVICE_URL: "",
    NEXT_PUBLIC_API_BASE_URL: "",
  });
  let observed;
  const result = await requestInternalService({
    serviceUrl: config.aiServiceBaseUrl,
    secret: config.internalApiSecret,
    path: "/update-keyword-summary/product-1",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input_fingerprint: "fp-1" }),
    timeoutMs: 120000,
    fetchImpl: async (url, options) => {
      observed = { url, options };
      return new Response("{}", { status: 200 });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(observed.url, "http://127.0.0.1:8000/update-keyword-summary/product-1");
  assert.equal(observed.options.method, "POST");
  assert.equal(
    new Headers(observed.options.headers).get("x-internal-api-secret"),
    "test-only-secret",
  );
});

test("unsafe keyword URLs are rejected before fetch while failure classification stays intact", async () => {
  let calls = 0;
  const result = await requestInternalService({
    serviceUrl: resolveSentimentServiceUrl({
      AI_SERVICE_URL: "http://10.0.0.5:8000",
    }),
    secret: "test-only-secret",
    path: "/update-keyword-summary/product-1",
    fetchImpl: async () => {
      calls += 1;
      throw new Error("must not be called");
    },
  });
  assert.deepEqual(result, { ok: false, category: "unsafe_service_url" });
  assert.equal(calls, 0);
  assert.equal(resolveInternalServiceBaseUrl("http://10.0.0.5:8000"), null);

  assert.deepEqual(
    classifyKeywordSummaryFailure({ request: result }),
    {
      permanent: true,
      errorCategory: "invalid_input",
      errorCode: "internal_unsafe_service_url",
    },
  );
  assert.deepEqual(
    classifyKeywordSummaryFailure({
      request: { ok: false, category: "timeout" },
    }),
    {
      permanent: false,
      errorCategory: "dependency_unavailable",
      errorCode: "internal_timeout",
    },
  );
  assert.deepEqual(
    classifyKeywordSummaryFailure({ httpStatus: 503 }),
    {
      permanent: false,
      errorCategory: "dependency_unavailable",
      errorCode: "http_503",
    },
  );
});
