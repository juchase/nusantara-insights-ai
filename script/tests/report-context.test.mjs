import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  getInsightContextKey,
  resolveDashboardInsightContext,
} from "../../lib/dashboard-insight-context.mjs";
import {
  reportSentimentAvailabilityLabel,
  reportSentimentSnapshotLabel,
} from "../../lib/report-sentiment-view.mjs";

const productId = "sales-report-product";
const dailySales = { frequency: "D", scope: "SALES_ONLY", productMappingId: null };
const weeklyMapped = {
  frequency: "W",
  scope: "MAPPED_COMBINED",
  productMappingId: "mapping-7",
  provenance: { reviewDatasetId: "review-dataset-7" },
};

test("Report context selection supports zero, one, and multiple active contexts", () => {
  assert.equal(resolveDashboardInsightContext(productId, [], "").kind, "none");
  const single = resolveDashboardInsightContext(productId, [dailySales], "");
  assert.equal(single.kind, "selected");
  assert.equal(single.context.frequency, "D");
  const multiple = resolveDashboardInsightContext(productId, [weeklyMapped, dailySales], "");
  assert.equal(multiple.kind, "required");
  assert.equal(multiple.contexts.length, 2);
});

test("explicit user choice resolves the matching D/W and scope metadata", () => {
  const key = getInsightContextKey(productId, weeklyMapped);
  const selected = resolveDashboardInsightContext(productId, [dailySales, weeklyMapped], key);
  assert.equal(selected.kind, "selected");
  assert.equal(selected.context.frequency, "W");
  assert.equal(selected.context.scope, "MAPPED_COMBINED");
  assert.equal(selected.context.productMappingId, "mapping-7");
});

test("a context that disappeared or was revoked never falls back to another context", () => {
  const selectedKey = getInsightContextKey(productId, weeklyMapped);
  assert.deepEqual(resolveDashboardInsightContext(productId, [dailySales], selectedKey), { kind: "invalid" });
});

test("Report reads Insight with the selected context and requests forecast at the same frequency", async () => {
  const page = await readFile(new URL("../../app/dashboard/report/page.tsx", import.meta.url), "utf8");
  assert.match(page, /buildInsightReadUrl\(p\.id, context\)/);
  assert.match(page, /insightResponseMatchesContext\(data, context\)/);
  assert.match(page, /\?freq=\$\{p\.context\.frequency\}/);
  assert.match(page, /p\.insightData\?\.freq === p\.context\.frequency/);
  assert.doesNotMatch(page, /`\/api\/insights\/\$\{p\.id\}`/);
});

test("PDF, Word, and Excel exports retain context metadata", async () => {
  const page = await readFile(new URL("../../app/dashboard/report/page.tsx", import.meta.url), "utf8");
  for (const label of ["Frequency", "Scope", "ProductMapping ID", "Review Dataset ID"]) {
    assert.ok(page.includes(label), `export is missing context metadata ${label}`);
  }
  assert.match(page, /contextMetadataHtml\(p\)/);
  assert.match(page, /contextMetadata\(p\)/);
  assert.match(page, /"Konteks"/);
});

test("Report does not resolve contexts by array order or createdAt", async () => {
  const page = await readFile(new URL("../../app/dashboard/report/page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /insights\s*\??\.\s*\[0\]|insights\[0\]/);
  assert.doesNotMatch(page, /createdAt/);
  assert.match(page, /resolveDashboardInsightContext\(/);
  assert.match(page, /\.kind !== "selected"/);
});

test("Report sentiment labels preserve snapshot tri-state and a valid zero score", () => {
  assert.equal(reportSentimentSnapshotLabel(true, 0), "Skor sentimen: 0");
  assert.equal(reportSentimentSnapshotLabel(true, 12.5), "Skor sentimen: 12.5");
  assert.equal(reportSentimentAvailabilityLabel(true), "Sentiment tersedia");
  assert.equal(reportSentimentSnapshotLabel(false, 0), "Sentiment tidak tersedia");
  assert.equal(reportSentimentAvailabilityLabel(false), "Sentiment tidak tersedia");
  assert.equal(reportSentimentSnapshotLabel(null, 0), "Status sentiment belum diketahui");
  assert.equal(reportSentimentAvailabilityLabel(null), "Status sentiment belum diketahui");
});

test("Report exports use persisted snapshot score rather than current Review metrics", async () => {
  const page = await readFile(new URL("../../app/dashboard/report/page.tsx", import.meta.url), "utf8");
  const helper = await readFile(new URL("../../lib/report-sentiment-view.mjs", import.meta.url), "utf8");
  assert.match(page, /sentimentSnapshotLabel\(insight\)/);
  assert.match(page, /"Snapshot Sentiment"/);
  assert.match(page, /reportSentimentAvailabilityLabel\(contexts\[0\]\.sentimentAvailable\)/);
  assert.ok((page.match(/sentimentSnapshotLabel\(insight\)/g) ?? []).length >= 3, "PDF, Word, and Excel should use the same snapshot label helper");
  assert.match(helper, /insight snapshot/i);
  assert.doesNotMatch(page, /positive_percentage/);
  assert.doesNotMatch(helper, /positive_percentage/);
});
