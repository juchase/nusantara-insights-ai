import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { requestInternalService, resolveInternalServiceBaseUrl } from "../../lib/internal-api-client.mjs";

const repositoryRoot = new URL("../../", import.meta.url);

test("permits HTTPS services and local HTTP loopback only", () => {
  assert.equal(resolveInternalServiceBaseUrl("https://ai.example.test/base"), "https://ai.example.test/base");
  assert.equal(resolveInternalServiceBaseUrl("http://localhost:8000"), "http://localhost:8000");
  assert.equal(resolveInternalServiceBaseUrl("http://127.255.255.255:8000"), "http://127.255.255.255:8000");
  assert.equal(resolveInternalServiceBaseUrl("http://[::1]:8000"), "http://[::1]:8000");
  assert.equal(resolveInternalServiceBaseUrl("http://10.0.0.1:8000"), null);
  assert.equal(resolveInternalServiceBaseUrl("http://172.16.0.1:8000"), null);
  assert.equal(resolveInternalServiceBaseUrl("http://192.168.1.2:8000"), null);
  assert.equal(resolveInternalServiceBaseUrl("https://user:pass@ai.example.test"), null);
  assert.equal(resolveInternalServiceBaseUrl("https://ai.example.test/?"), null);
  assert.equal(resolveInternalServiceBaseUrl("https://ai.example.test/#"), null);
  assert.equal(resolveInternalServiceBaseUrl("ftp://ai.example.test"), null);
});

test("invalid URL and missing secret fail before fetch", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return new Response("ok"); };
  assert.deepEqual(await requestInternalService({ serviceUrl: "http://10.1.2.3:8000", secret: "never-log", path: "/work", fetchImpl }), {
    ok: false,
    category: "unsafe_service_url",
  });
  assert.deepEqual(await requestInternalService({ serviceUrl: "https://ai.example.test", secret: "", path: "/work", fetchImpl }), {
    ok: false,
    category: "missing_secret",
  });
  assert.equal(calls, 0);
});

test("request uses a manual redirect policy and never follows Location", async () => {
  const locations = [301, 302, 303, 307, 308];
  for (const status of locations) {
    const observed = [];
    const result = await requestInternalService({
      serviceUrl: "https://ai.example.test",
      secret: "test-only-secret",
      path: "/work",
      fetchImpl: async (url, options) => {
        observed.push({ url, options });
        return new Response(null, { status, headers: { Location: "https://attacker.example.test/collect" } });
      },
    });
    assert.deepEqual(result, { ok: false, category: "redirect_rejected", upstreamStatus: status });
    assert.equal(observed.length, 1);
    assert.equal(observed[0].options.redirect, "manual");
    assert.equal(observed[0].options.headers.get("x-internal-api-secret"), "test-only-secret");
    assert.equal(observed[0].url, "https://ai.example.test/work");
  }
});

test("timeout is categorized without exposing the exception", async () => {
  let seenSignal;
  const result = await requestInternalService({
    serviceUrl: "https://ai.example.test",
    secret: "test-only-secret",
    path: "/work",
    fetchImpl: async (_url, options) => {
      seenSignal = options.signal;
      throw new DOMException("timeout detail", "TimeoutError");
    },
  });
  assert.deepEqual(result, { ok: false, category: "timeout" });
  assert.ok(seenSignal instanceof AbortSignal);
});

test("secret-bearing Next.js service routes use the shared transport instead of direct fetch", () => {
  const paths = [
    "app/api/upload-dataset/route.ts",
    "app/api/predict-demand/route.ts",
    "app/api/forecast/v2/[productid]/route.ts",
    "app/api/insights/[productId]/route.ts",
    "app/api/demo/spawn/route.ts",
  ];
  for (const path of paths) {
    const source = readFileSync(fileURLToPath(new URL(path, repositoryRoot)), "utf8");
    assert.match(source, /requestInternalService/);
    assert.doesNotMatch(source, /\bfetch\s*\(/);
  }
  for (const path of ["app/api/analyze-sentiment/route.ts", "app/api/reviews/route.ts"]) {
    const source = readFileSync(fileURLToPath(new URL(path, repositoryRoot)), "utf8");
    assert.match(source, /analyzeSentimentInternally/);
    assert.doesNotMatch(source, /\bfetch\s*\(/);
  }
});
