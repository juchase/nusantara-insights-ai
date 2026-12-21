import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  buildInsightDiscoveryUrl,
  buildInsightReadUrl,
  getInsightContextKey,
  getInsightContextStorageKey,
  insightContextLabel,
  insightResponseMatchesContext,
  resolveDashboardInsightContext,
} from "../../lib/dashboard-insight-context.mjs";

const salesDaily = {
  frequency: "D",
  scope: "SALES_ONLY",
  productMappingId: null,
};
const salesWeekly = {
  frequency: "W",
  scope: "SALES_ONLY",
  productMappingId: null,
};
const mappedDaily = {
  frequency: "D",
  scope: "MAPPED_COMBINED",
  productMappingId: "mapping-1",
  provenance: { reviewDatasetId: "review-dataset-1" },
};

test("one context is selected automatically and no context produces an empty state", () => {
  assert.deepEqual(resolveDashboardInsightContext("product-1", [], ""), {
    kind: "none",
  });
  assert.deepEqual(
    resolveDashboardInsightContext("product-1", [salesDaily], ""),
    {
      kind: "selected",
      context: salesDaily,
    },
  );
});

test("multiple contexts require a user choice and never use array order", () => {
  const first = resolveDashboardInsightContext(
    "product-1",
    [salesWeekly, mappedDaily, salesDaily],
    "",
  );
  const reversed = resolveDashboardInsightContext(
    "product-1",
    [salesDaily, mappedDaily, salesWeekly],
    "",
  );
  assert.equal(first.kind, "required");
  assert.equal(reversed.kind, "required");
  assert.deepEqual(first.contexts, reversed.contexts);
});

test("stored reader selection is isolated by Product ID and safely round-trips", async () => {
  assert.equal(
    getInsightContextStorageKey("product-1"),
    "nusantara-insight:selected-context:product-1",
  );
  assert.equal(getInsightContextStorageKey(""), null);
  assert.equal(getInsightContextStorageKey(null), null);

  const previousWindow = globalThis.window;
  const values = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  };
  try {
    const { getStoredInsightContextKey, setStoredInsightContextKey } = await import(
      "../../lib/dashboard-insight-context.mjs"
    );
    setStoredInsightContextKey("product-1", "context-key");
    assert.equal(getStoredInsightContextKey("product-1"), "context-key");
    assert.equal(getStoredInsightContextKey("product-2"), null);
    setStoredInsightContextKey("product-1", null);
    assert.equal(getStoredInsightContextKey("product-1"), null);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("selected context key resolves the user's explicit choice", () => {
  const key = getInsightContextKey("product-1", mappedDaily);
  const result = resolveDashboardInsightContext(
    "product-1",
    [salesDaily, mappedDaily],
    key,
  );
  assert.equal(result.kind, "selected");
  if (result.kind === "selected")
    assert.equal(result.context.productMappingId, "mapping-1");
});

test("SALES_ONLY and MAPPED_COMBINED generate explicit reader URLs", () => {
  assert.equal(
    buildInsightReadUrl("sales id", salesDaily),
    "/api/insights/sales%20id?frequency=D&scope=SALES_ONLY",
  );
  assert.equal(
    buildInsightReadUrl("product-1", mappedDaily),
    "/api/insights/product-1?frequency=D&scope=MAPPED_COMBINED&productMappingId=mapping-1",
  );
  assert.match(insightContextLabel(mappedDaily), /Dataset ulasan review-/);
});

test("context discovery is separate from explicit generated-context reload", () => {
  assert.equal(
    buildInsightDiscoveryUrl("product-1"),
    "/api/insights/product-1",
  );
  const generated = {
    frequency: "W",
    scope: "MAPPED_COMBINED",
    productMappingId: "mapping-1",
  };
  assert.equal(
    buildInsightReadUrl("product-1", generated),
    "/api/insights/product-1?frequency=W&scope=MAPPED_COMBINED&productMappingId=mapping-1",
  );
});

test("forecast context follows Insight frequency and response matching fails closed", () => {
  for (const context of [salesDaily, salesWeekly, mappedDaily]) {
    const url = new URL(
      buildInsightReadUrl("product-1", context),
      "http://local.test",
    );
    assert.equal(url.searchParams.get("frequency"), context.frequency);
    assert.equal(
      insightResponseMatchesContext(
        {
          freq: context.frequency,
          scope: context.scope,
          productMappingId: context.productMappingId,
        },
        context,
      ),
      true,
    );
    assert.equal(
      insightResponseMatchesContext(
        {
          freq: context.frequency === "D" ? "W" : "D",
          scope: context.scope,
          productMappingId: context.productMappingId,
        },
        context,
      ),
      false,
    );
  }
  assert.equal(
    insightResponseMatchesContext(
      { freq: "D", scope: "SALES_ONLY" },
      salesDaily,
    ),
    true,
  );
});

test("a revoked context cannot fall back to a different available context", () => {
  const choices = [salesDaily, { ...mappedDaily, productMappingId: null }];
  const result = resolveDashboardInsightContext(
    "product-1",
    choices,
    getInsightContextKey("product-1", mappedDaily),
  );
  assert.equal(result.kind, "invalid");
  assert.throws(
    () => buildInsightReadUrl("product-1", choices[1]),
    /valid Insight context/,
  );
});

test("Dashboard and Insight page do not choose Product insights by array index", async () => {
  const dashboard = await readFile(
    new URL("../../app/dashboard/page.tsx", import.meta.url),
    "utf8",
  );
  const insightPage = await readFile(
    new URL("../../app/dashboard/insight/page.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(dashboard, /insights\s*\?\.\s*\[0\]/);
  assert.doesNotMatch(insightPage, /insights\s*\?\.\s*\[0\]/);
  assert.match(dashboard, /buildInsightReadUrl\(/);
  assert.match(dashboard, /selectedContext\?\.frequency/);
  assert.match(insightPage, /buildInsightReadUrl\(/);
  assert.match(insightPage, /buildInsightDiscoveryUrl\(/);
  assert.match(insightPage, /frequency:\s*selectedFrequency/);
  assert.match(insightPage, /payload\?\.code === "CONTEXT_REQUIRED"/);
  assert.match(insightPage, /payload\?\.code === "INVALID_CONTEXT"/);
  assert.match(
    insightPage,
    /setReaderRequestVersion\(\(version\) => version \+ 1\)/,
  );
  assert.match(insightPage, /setSelectedContextKey\(contextKey \?\? ""\)/);
  assert.match(insightPage, /getStoredInsightContextKey\(initialProduct\.id\)/);
  assert.match(insightPage, /setStoredInsightContextKey\(selectedProduct, event\.target\.value\)/);
  assert.match(insightPage, /generationId: existing\.generationId \?\? context\.generationId/);
  assert.doesNotMatch(insightPage, /fetchInsightFromDB\(productId\)\s*;/);
});

test("Insight UI renders sentiment snapshot from the selected API context, not current Review analytics", async () => {
  const insightPage = await readFile(
    new URL("../../app/dashboard/insight/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    insightPage,
    /const visibleInsight = insight && selectedReaderContext &&[\s\S]*insightResponseMatchesContext\(insight, selectedReaderContext\)/,
  );
  assert.match(
    insightPage,
    /visibleInsight\.sentiment_available === true[\s\S]*visibleInsight\.sentiment_score \?\? "—"/,
  );
  assert.match(
    insightPage,
    /visibleInsight\.sentiment_available === false[\s\S]*Sentiment tidak tersedia saat Insight dibuat/,
  );
  assert.match(
    insightPage,
    /Status sentiment belum diketahui untuk Insight legacy/,
  );
  assert.doesNotMatch(
    insightPage,
    /SentimentDistribution[\s\S]*stats\.sentimentStats/,
  );
  assert.match(insightPage, /sentiment_trend\}\s*loading/);
  assert.match(
    insightPage,
    /readerContext\s*\?\s*buildInsightReadUrl\(productId, readerContext\)/,
  );
});
