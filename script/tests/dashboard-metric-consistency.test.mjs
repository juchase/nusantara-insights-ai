import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildForecastChartMetrics,
  deriveInsightGrowthMetrics,
  getAveragePredicted,
  getLatestActual,
} from "../../lib/forecast-chart-metrics.mjs";

const read = (relativePath) =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

test("negative growth in low-volume data keeps declining alert and consistent unit difference", () => {
  const apiMetrics = deriveInsightGrowthMetrics(-100, 2);
  assert.equal(apiMetrics.growthPercentage, -100);
  assert.equal(apiMetrics.forecastTrend, "down");
  assert.equal(apiMetrics.lowVolume, true);

  const chart = buildForecastChartMetrics({
    data: [
      { date: "2026-12-01", actual: 1 },
      { date: "2026-12-02", predicted: 0 },
    ],
    growth: -100,
    forecastSummary: null,
  });
  assert.equal(chart.shouldShowAbsUnit, true);
  assert.equal(chart.unitDifference, -1);
  assert.equal(chart.growthDisplay, "-1 unit");
  assert.match(chart.alert.text, /menurun/i);

  const percentMode = buildForecastChartMetrics({
    data: [
      { date: "2026-12-01", actual: 100 },
      { date: "2026-12-02", predicted: 50 },
    ],
    growth: -50,
    forecastSummary: null,
  });
  assert.equal(percentMode.shouldShowAbsUnit, false);
  assert.equal(percentMode.growthDisplay, "-50%");
  assert.match(percentMode.alert.text, /menurun/i);
});

test("zero growth reports a stable trend and stable alert", () => {
  const apiMetrics = deriveInsightGrowthMetrics(0, 5);
  assert.equal(apiMetrics.growthPercentage, 0);
  assert.equal(apiMetrics.forecastTrend, "stable");

  const chart = buildForecastChartMetrics({
    data: [
      { date: "2026-12-01", actual: 10 },
      { date: "2026-12-02", predicted: 10 },
    ],
    growth: 0,
    forecastSummary: null,
  });
  assert.equal(chart.shouldShowAbsUnit, false);
  assert.equal(chart.growthDisplay, "0%");
  assert.match(chart.alert.text, /stabil/i);
});

test("all-zero predictions are available and compute an average of zero", () => {
  const data = [
    { date: "2026-12-01", actual: 4 },
    { date: "2026-12-02", predicted: 0 },
    { date: "2026-12-03", predicted: 0 },
  ];
  assert.equal(getAveragePredicted(data, null), 0);
  const chart = buildForecastChartMetrics({
    data,
    growth: 0,
    forecastSummary: null,
  });
  assert.equal(chart.avgPredicted, 0);
  assert.notEqual(chart.avgPredicted, null);
  assert.match(chart.growthDisplay, /unit/);
});

test("actual zero is treated as valid numeric data rather than missing", () => {
  const data = [
    { date: "2026-12-01", actual: 4 },
    { date: "2026-12-02", actual: 0 },
    { date: "2026-12-03", predicted: 0 },
  ];
  assert.equal(getLatestActual(data), 0);
  const chart = buildForecastChartMetrics({
    data,
    growth: 0,
    forecastSummary: null,
  });
  assert.equal(chart.latestActual, 0);
  assert.notEqual(chart.latestActual, null);
});

test("positive prediction average and summary average remain unchanged", () => {
  assert.equal(
    getAveragePredicted(
      [
        { predicted: 10 },
        { predicted: 20 },
      ],
      null,
    ),
    15,
  );
  assert.equal(
    getAveragePredicted(
      [{ predicted: 10 }, { predicted: 20 }],
      { avg: 12.5 },
    ),
    12.5,
  );
  const chart = buildForecastChartMetrics({
    data: [
      { date: "2026-12-01", actual: 50 },
      { date: "2026-12-02", predicted: 10 },
      { date: "2026-12-03", predicted: 20 },
    ],
    growth: -50,
    forecastSummary: { avg: 15, min: 10, max: 20, lower: 8, upper: 25 },
  });
  assert.equal(chart.avgPredicted, 15);
  assert.equal(chart.growthDisplay, "-50%");
});

test("ForecastChart renders numeric zero values instead of treating them as missing", () => {
  const source = read("../../components/dashboard/ForecastChart.tsx");
  assert.match(source, /latestActual != null/);
  assert.match(source, /avgPredicted != null/);
  assert.doesNotMatch(source, /latestActual \?/);
  assert.doesNotMatch(source, /avgPredicted\s*\?/);
  assert.doesNotMatch(source, /\.find\(\(d\) => d\.actual\)/);
  assert.doesNotMatch(source, /\.filter\(\(d\) => d\.predicted\)/);
});

test("sentiment period labels describe all valid reviews instead of a 30-day window", () => {
  const distribution = read("../../components/dashboard/SentimentDistribution.tsx");
  const trendCard = read("../../components/dashboard/SentimentTrendCard.tsx");
  assert.doesNotMatch(distribution, /30 hari terakhir/);
  assert.match(distribution, /Seluruh ulasan valid/);
  assert.doesNotMatch(trendCard, /30 hari terakhir/);
  assert.match(trendCard, /seluruh ulasan valid/i);
});

test("snapshot sentiment and live review analytics remain separate sources", () => {
  const route = read("../../app/api/insights/[productId]/route.ts");
  assert.match(route, /sentiment_score:\s*insight\.sentimentScore/);
  assert.match(route, /sentiment_available:\s*sentimentAvailable/);
  assert.match(route, /review_analytics:\s*\{/);
  assert.match(route, /metrics:\s*\{[\s\S]*?positive_percentage:\s*percentage\(positiveCount\)/);

  const dashboard = read("../../app/dashboard/page.tsx");
  assert.match(
    dashboard,
    /positive=\{Math\.round\(\s*visibleInsight\?\.metrics\?\.positive_percentage \?\? 0,?\s*\)\}/,
  );
  assert.doesNotMatch(dashboard, /insight\.sentiment_score\s*=/);
});
