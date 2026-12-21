import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const dashboardUrl = new URL("../../app/dashboard/page.tsx", import.meta.url);

async function readDashboard() {
  return readFile(dashboardUrl, "utf8");
}

test("Dashboard renders Insight only after the selected product and context response is loaded", async () => {
  const source = await readDashboard();

  assert.match(source, /const insightIsCurrent = Boolean\([\s\S]*effectiveContextKey && loadedInsightContextKey === effectiveContextKey/);
  assert.match(source, /const visibleInsight = insightIsCurrent \? insight : null/);
  assert.match(source, /setLoadedInsightContextKey\(effectiveContextKey\)/);
  assert.match(source, /insightResponseMatchesContext\(insightData, selectedContext\)/);

  for (const component of ["InsightCard", "InsightPanel", "SentimentDistribution", "SentimentTrendCard", "RiskOverview"]) {
    assert.match(source, new RegExp(`<${component}[\\s\\S]*?insight=\\{visibleInsight\\}|<${component}[\\s\\S]*?data=\\{visibleInsight\\?\\.sentiment_trend\\}`));
  }
  assert.doesNotMatch(source, /insight=\{insight\}/);
});

test("Dashboard hides previous product/frequency forecast while the selected forecast is loading", async () => {
  const source = await readDashboard();

  assert.match(source, /const forecastContextKey = JSON\.stringify\(\[[\s\S]*selectedProduct,[\s\S]*forecastFrequency,[\s\S]*forecastRefreshKey/);
  assert.match(source, /loadedForecastContextKey === forecastContextKey/);
  assert.match(source, /const visibleForecastData = forecastIsCurrent \? forecastData : \[\]/);
  assert.match(source, /setLoadedForecastContextKey\(forecastContextKey\)/);
  assert.match(source, /\?freq=\$\{frequency\}/);
  assert.match(source, /const frequency = selectedContext \? selectedContext\.frequency : "D"/);
  assert.match(source, /<ForecastChart[\s\S]*?data=\{visibleForecastData\}[\s\S]*?loading=\{forecastDisplayLoading\}/);
  assert.match(source, /<SalesChart[\s\S]*?data=\{visibleForecastData\}[\s\S]*?loading=\{forecastDisplayLoading\}/);
  assert.doesNotMatch(source, /data=\{forecastData\}/);
});

test("Dashboard hides complaints from the previously selected Review product", async () => {
  const source = await readDashboard();

  assert.match(source, /loadedComplaintsProductId === reviewProductId/);
  assert.match(source, /const visibleComplaints = complaintsIsCurrent \? complaints : \[\]/);
  assert.match(source, /setLoadedComplaintsProductId\(reviewProductId\)/);
  assert.match(source, /<ComplaintsCard\s+data=\{visibleComplaints\}\s+loading=\{complaintsDisplayLoading\}\s*\/>/);
});

test("Dashboard lazily generates the explicitly selected synthetic D or W context", async () => {
  const source = await readDashboard();

  assert.match(source, /if \(!selectedContext\.generationId\)\s*\{/);
  assert.match(source, /frequency:\s*selectedContext\.frequency/);
  assert.match(source, /setProducts\(refreshedProducts\)/);
  assert.match(source, /buildInsightReadUrl\(selectedProduct, selectedContext\)/);
});
