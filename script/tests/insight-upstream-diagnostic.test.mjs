import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

test("Insight POST forwards only the safe internal diagnostic code and UUID", async () => {
  const route = await readFile(new URL("../../app/api/insights/[productId]/route.ts", import.meta.url), "utf8");
  assert.match(route, /function getInsightUpstreamDiagnostic\(detail: unknown\)/);
  assert.match(route, /upstreamDetail\.code !== "INSIGHT_INTERNAL_ERROR"/);
  assert.match(route, /typeof errorId !== "string"/);
  assert.match(route, /uuidPattern\.test\(errorId\)/);
  assert.match(route, /\.\.\.\(diagnostic \? \{ errorId: diagnostic\.errorId \} : \{\}\)/);
  assert.match(route, /\.\.\.\(diagnostic \? \{ diagnostic \} : \{\}\)/);
  assert.doesNotMatch(route, /payload\?\.detail\?\.message/);
});

test("FastAPI emits an error ID for unexpected Insight generation failures", async () => {
  const route = await readFile(new URL("../../ai-service/app/routes/insight.py", import.meta.url), "utf8");
  assert.match(route, /error_id = str\(uuid\.uuid4\(\)\)/);
  assert.match(route, /"code": "INSIGHT_INTERNAL_ERROR", "error_id": error_id/);
});
