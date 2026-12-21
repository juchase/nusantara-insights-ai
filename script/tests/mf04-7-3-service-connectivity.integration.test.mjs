import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";

import { requestInternalService, resolveInternalServiceBaseUrl } from "../../lib/internal-api-client.mjs";

const enabled = process.env.MF04_E2E_SERVICE_CONNECTIVITY === "1";
const nextBaseUrl = (process.env.MF04_E2E_NEXT_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const aiBaseUrl = (process.env.MF04_E2E_AI_SERVICE_URL || "http://127.0.0.1:8100").replace(/\/+$/, "");
const internalSecret = process.env.INTERNAL_API_SECRET;

function liveTest(name, fn) {
  test(name, { skip: !enabled, timeout: 20_000 }, fn);
}

async function getJson(url) {
  const response = await fetch(url, {
    method: "GET",
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  return { response, payload: await response.json().catch(() => null) };
}

liveTest("MF04.7.3.1 Next.js health is reachable and returns its liveness contract", async () => {
  const { response, payload } = await getJson(`${nextBaseUrl}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(payload, { status: "ok", service: "nextjs" });
});

liveTest("MF04.7.3.1 unauthenticated Next.js protected API rejects the request", async () => {
  const { response, payload } = await getJson(`${nextBaseUrl}/api/products`);
  assert.equal(response.status, 401);
  assert.equal(payload?.error, "Unauthorized");
});

liveTest("MF04.7.3.1 FastAPI health and OpenAPI are reachable", async () => {
  const health = await getJson(`${aiBaseUrl}/health`);
  assert.equal(health.response.status, 200);
  assert.equal(health.payload?.status, "ok");
  assert.equal(health.payload?.service, "nusantara-insight-ai");

  const openapi = await getJson(`${aiBaseUrl}/openapi.json`);
  assert.equal(openapi.response.status, 200);
  assert.equal(typeof openapi.payload?.openapi, "string");
  assert.equal(typeof openapi.payload?.paths, "object");
});

liveTest("MF04.7.3.2 internal client refuses a missing secret before network access", async () => {
  let fetchCalls = 0;
  const result = await requestInternalService({
    serviceUrl: aiBaseUrl,
    secret: "",
    path: `/generate-insight/${randomUUID()}`,
    method: "POST",
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response(null, { status: 500 });
    },
  });
  assert.deepEqual(result, { ok: false, category: "missing_secret" });
  assert.equal(fetchCalls, 0);
});

liveTest("MF04.7.3.2 FastAPI rejects an incorrect internal API secret", async () => {
  assert.equal(typeof internalSecret, "string");
  assert.ok(internalSecret.length >= 32, "INTERNAL_API_SECRET must be set in this PowerShell process");

  const result = await requestInternalService({
    serviceUrl: aiBaseUrl,
    secret: `${internalSecret}-invalid`,
    path: `/generate-insight/${randomUUID()}`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    timeoutMs: 10_000,
  });

  assert.equal(result.ok, true, "the FastAPI service should be reachable");
  assert.equal(result.response.status, 401);
  await result.response.body?.cancel().catch(() => {});
});

liveTest("MF04.7.3.2 FastAPI accepts the configured secret and reaches the read-only product lookup", async () => {
  assert.equal(typeof internalSecret, "string");
  assert.ok(internalSecret.length >= 32, "INTERNAL_API_SECRET must be set in this PowerShell process");

  // A random UUID is guaranteed not to be a fixture. The endpoint performs
  // only a SELECT before returning 404; it does not create or modify records.
  const result = await requestInternalService({
    serviceUrl: aiBaseUrl,
    secret: internalSecret,
    path: `/generate-insight/${randomUUID()}`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    timeoutMs: 10_000,
  });

  assert.equal(result.ok, true, "the FastAPI service should be reachable");
  assert.equal(result.response.status, 404, "valid secret should pass auth and reach product lookup");
  const payload = await result.response.json();
  assert.equal(payload?.detail, "Sales Product not found");
});

test("MF04.7.3 live suite is opt-in and validates loopback service targets", { skip: enabled }, () => {
  assert.equal(resolveInternalServiceBaseUrl("http://127.0.0.1:8100"), "http://127.0.0.1:8100");
  assert.equal(resolveInternalServiceBaseUrl("http://10.0.0.5:8100"), null);
  assert.equal(resolveInternalServiceBaseUrl("http://127.0.0.1:3100"), "http://127.0.0.1:3100");
});
