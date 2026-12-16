import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  InsightGenerationRequestError,
  normalizeInsightGenerationRequest,
} from "../../lib/insight-generation-request.mjs";

test("SALES_ONLY generation does not require mapping identity", () => {
  assert.deepEqual(
    normalizeInsightGenerationRequest({ frequency: "D", scope: "SALES_ONLY" }),
    { frequency: "D", scope: "SALES_ONLY" },
  );
});

test("a selected mapping produces an explicit MAPPED_COMBINED request", () => {
  assert.deepEqual(
    normalizeInsightGenerationRequest({
      frequency: "W",
      scope: "MAPPED_COMBINED",
      productMappingId: "mapping-123",
    }),
    { frequency: "W", scope: "MAPPED_COMBINED", productMappingId: "mapping-123" },
  );
});

test("mapping ID without scope safely means MAPPED_COMBINED", () => {
  assert.deepEqual(
    normalizeInsightGenerationRequest({ frequency: "D", productMappingId: "mapping-123" }),
    { frequency: "D", scope: "MAPPED_COMBINED", productMappingId: "mapping-123" },
  );
});

test("MAPPED_COMBINED requires a mapping ID and SALES_ONLY cannot carry one", () => {
  assert.throws(
    () => normalizeInsightGenerationRequest({ scope: "MAPPED_COMBINED" }),
    (error) => error instanceof InsightGenerationRequestError && error.code === "MAPPING_CONTEXT_REQUIRED",
  );
  assert.throws(
    () => normalizeInsightGenerationRequest({ scope: "SALES_ONLY", productMappingId: "mapping-123" }),
    (error) => error instanceof InsightGenerationRequestError && error.code === "MAPPING_SCOPE_CONFLICT",
  );
});

test("Insight page sends the selected mapping ID in its generation payload", async () => {
  const page = await readFile(new URL("../../app/dashboard/insight/page.tsx", import.meta.url), "utf8");
  assert.match(page, /choices\.find\(\(mapping\) => mapping\.id === selectedMappingId\)/);
  assert.match(page, /productMappingId\s*=\s*selected\.id/);
  assert.match(page, /choices\.length === 1 \? choices\[0\] : undefined/);
  assert.match(page, /normalizeInsightGenerationRequest\(\{[\s\S]*?scope,[\s\S]*?productMappingId \? \{ productMappingId \} : \{\}/);
  assert.match(page, /body:\s*JSON\.stringify\(generationRequest\)/);
});

test("Next.js Insight API scopes the Sales Product to the session and forwards normalized mapping context", async () => {
  const route = await readFile(new URL("../../app/api/insights/[productId]/route.ts", import.meta.url), "utf8");
  assert.match(route, /getServerSession\(authOptions\)/);
  assert.match(route, /userId:\s*session\.user\.id/);
  assert.match(route, /dataset:\s*\{\s*type:\s*"SALES",\s*ownerUserId:\s*session\.user\.id\s*\}/);
  assert.match(route, /normalizeInsightGenerationRequest\(rawBody\)/);
  assert.match(route, /body:\s*JSON\.stringify\(generationRequest\)/);
  assert.match(route, /AMBIGUOUS_MAPPING:[\s\S]*?status:\s*409/);
  assert.match(route, /MAPPING_NOT_FOUND:[\s\S]*?status:\s*404/);
  assert.match(route, /MAPPING_NOT_VALID:[\s\S]*?status:\s*409/);
});
