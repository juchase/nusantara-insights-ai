import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  previewInsightNarrative,
  resolveInsightNarrative,
} from "../../lib/insight-narrative.mjs";

const llmNarrative = "Produk ini menerima 46% ulasan negatif. Permintaan diprediksi menurun 11 unit. Kualitas layanan perlu dijaga.";

test("persisted LLM narrative is preferred and marked as LLM", () => {
  const result = resolveInsightNarrative({
    summary: llmNarrative,
    executive_summary: "Rule executive summary.",
    llm_used: true,
  });

  assert.equal(result.available, true);
  assert.equal(result.text, llmNarrative);
  assert.equal(result.source, "llm");
  assert.equal(result.llm_used, true);
  assert.equal(result.sourceLabel, "AI generatif (LLM)");
  assert.equal(result.statusLabel, "Tersedia");
});

test("rule-engine fallback never claims LLM was used", () => {
  const result = resolveInsightNarrative({
    summary: "Permintaan relatif stabil.",
    executive_summary: "Rule executive summary.",
    llm_used: false,
  });

  assert.equal(result.available, true);
  assert.equal(result.text, "Permintaan relatif stabil.");
  assert.equal(result.source, "rule_engine");
  assert.equal(result.llm_used, false);
  assert.equal(result.sourceLabel, "Fallback rule engine");
});

test("executive summary is used when persisted summary is empty", () => {
  const result = resolveInsightNarrative({
    summary: " ",
    executive_summary: "Ringkasan rule engine.",
    llm_used: false,
  });

  assert.equal(result.text, "Ringkasan rule engine.");
  assert.equal(result.source, "rule_engine");
});

test("missing narrative returns an explicit unavailable state", () => {
  const result = resolveInsightNarrative({
    summary: "",
    executive_summary: "",
    llm_used: false,
  });

  assert.equal(result.available, false);
  assert.equal(result.text, "");
  assert.equal(result.source, "unavailable");
  assert.equal(result.statusLabel, "Belum tersedia");
});

test("preview keeps at most three sentences without inventing content", () => {
  const fourSentences = "Satu. Dua. Tiga. Empat.";
  assert.equal(previewInsightNarrative(fourSentences, 3), "Satu. Dua. Tiga.…");
  assert.equal(previewInsightNarrative("Satu. Dua.", 3), "Satu. Dua.");
  assert.equal(previewInsightNarrative(""), "");
});

test("insight API and UI wire persisted narrative, source, context, and CTA", async () => {
  const route = await readFile(new URL("../../app/api/insights/[productId]/route.ts", import.meta.url), "utf8");
  const panel = await readFile(new URL("../../components/dashboard/InsightPanel.tsx", import.meta.url), "utf8");
  const insightPage = await readFile(new URL("../../app/dashboard/insight/page.tsx", import.meta.url), "utf8");
  const dashboard = await readFile(new URL("../../app/dashboard/page.tsx", import.meta.url), "utf8");

  assert.match(route, /executive_summary:\s*sentimentView\.executive_summary/);
  assert.match(route, /summary:\s*sentimentView\.summary/);
  assert.match(route, /llm_used:\s*insight\.llmUsed/);
  assert.match(panel, /Ringkasan Insight AI/);
  assert.match(panel, /Lihat insight lengkap →/);
  assert.match(dashboard, /showInsightCta/);
  assert.match(insightPage, /Ringkasan Eksekutif AI/);
  assert.match(insightPage, /Status narasi:/);
  assert.match(insightPage, /narrative\.sourceLabel/);
  assert.match(insightPage, /analyzedProductName/);
});
