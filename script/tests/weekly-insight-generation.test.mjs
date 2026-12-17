import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("weekly Insight API prepares a weekly forecast before calling the generator", async () => {
  const route = await readFile(new URL("../../app/api/insights/[productId]/route.ts", import.meta.url), "utf8");
  const weeklyGuard = route.indexOf('if (generationRequest.frequency === "W")');
  const forecastCall = route.indexOf('path: `/forecast/v2/${encodeURIComponent(productId)}?frequency=W`');
  const insightCall = route.indexOf('path: `/generate-insight/${encodeURIComponent(productId)}`');
  assert.ok(weeklyGuard >= 0);
  assert.ok(forecastCall > weeklyGuard);
  assert.ok(insightCall > forecastCall);
});

test("Dashboard lazily generates a missing weekly context and reloads persisted contexts", async () => {
  const page = await readFile(new URL("../../app/dashboard/page.tsx", import.meta.url), "utf8");
  assert.match(page, /selectedContext\.frequency === "W"/);
  assert.match(page, /!selectedContext\.generationId/);
  assert.match(page, /method: "POST"/);
  assert.match(page, /JSON\.stringify\(\{[\s\S]*frequency: "W"/);
  assert.match(page, /safeFetch<Product\[]>\("\/api\/products", \[\]\)/);
  assert.match(page, /setForecastRefreshKey/);
});

test("Products API exposes weekly generation options only for SALES products with sales rows", async () => {
  const route = await readFile(new URL("../../app/api/products/route.ts", import.meta.url), "utf8");
  assert.match(route, /addWeeklyGenerationOptions\(persistedContexts/);
  assert.match(route, /product\.datasetType === "SALES"/);
  assert.match(route, /productCounts\?\.sales/);
});
