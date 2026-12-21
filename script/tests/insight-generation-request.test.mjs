import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  InsightGenerationRequestError,
  normalizeInsightGenerationRequest,
} from "../../lib/insight-generation-request.mjs";
import { hasPersistedInsightContext } from "../../lib/dashboard-insight-context.mjs";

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


test("Insight generation button distinguishes a new context from an existing context", async () => {
  const page = await readFile(new URL("../../app/dashboard/insight/page.tsx", import.meta.url), "utf8");
  assert.match(page, /const generationMappingId = generationScope === "MAPPED_COMBINED"/);
  assert.match(page, /hasPersistedInsightContext\(selectedProduct, productContexts, \{[\s\S]*frequency: selectedFrequency,[\s\S]*scope: generationScope,[\s\S]*productMappingId: generationMappingId/);
  assert.match(page, /const generateButtonLabel = hasExistingGenerationContext \? "Generate Ulang" : "Generate Insight"/);
  assert.match(page, /generating \? "Memproses\.\.\." : generateButtonLabel/);
  assert.match(page, /typeof payload\?\.id !== "string"/);
  assert.match(page, /generationId: payload\.id/);
  assert.match(page, /matchingIndex === -1[\s\S]*contexts: contexts\.map/);
});

test("generation label treats synthetic options as new and persisted rows as existing", () => {
  const target = { frequency: "D", scope: "SALES_ONLY", productMappingId: null };
  assert.equal(hasPersistedInsightContext("product-1", [{ ...target, generationId: null }], target), false);
  assert.equal(hasPersistedInsightContext("product-1", [{ ...target, generationId: "insight-1" }], target), true);
  assert.equal(hasPersistedInsightContext("product-1", [{ ...target, generationId: "insight-1", frequency: "W" }], target), false);
});

test("Dashboard overview lazily generates a selected synthetic context", async () => {
  const page = await readFile(new URL("../../app/dashboard/page.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(!selectedContext\.generationId\)/);
  assert.match(page, /method: "POST"/);
  assert.match(page, /frequency: selectedContext\.frequency/);
  assert.match(page, /scope: selectedContext\.scope/);
  assert.match(page, /setProducts\(refreshedProducts\)/);
});

test("dedicated Insight page labels generation based on persisted context identity", async () => {
  const page = await readFile(new URL("../../app/dashboard/insight/page.tsx", import.meta.url), "utf8");
  assert.match(page, /hasPersistedInsightContext\(/);
  assert.match(page, /const generateButtonLabel = hasExistingGenerationContext \? "Generate Ulang" : "Generate Insight"/);
  assert.match(page, /generating \? "Memproses\.\.\." : generateButtonLabel/);
});
