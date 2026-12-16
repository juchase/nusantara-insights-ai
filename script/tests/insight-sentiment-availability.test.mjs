import assert from "node:assert/strict";
import { buildInsightSentimentView } from "../../lib/insight-sentiment-view.mjs";

let assertions = 0;
function check(name, callback) {
  callback();
  assertions += 1;
  process.stdout.write(`PASS ${name}\n`);
}

check("mapped scope without available sentiment does not surface review claims", () => {
  const view = buildInsightSentimentView({
    scope: "MAPPED_COMBINED",
    sentimentAvailable: false,
    summary: "Sentimen pelanggan belum tersedia; permintaan stabil.",
    executiveSummary: "Keluhan pelanggan meningkat; permintaan stabil.",
    insights: [
      { title: "Keluhan pelanggan meningkat", description: "Keluhan bertambah", evidenceDomain: "sentiment" },
      { title: "Permintaan stabil", description: "Penjualan stabil", evidenceDomain: "sales" },
    ],
    recommendations: ["Pertahankan stok", "Tinjau keluhan pelanggan"],
    healthScore: 70,
    healthLabel: "Baik",
    riskLevel: "low",
  });

  assert.equal(view.health_score_available, false);
  assert.equal(view.health_score, null);
  assert.equal(view.risk_level, "unavailable");
  assert.deepEqual(view.insights.map(({ evidenceDomain }) => evidenceDomain), ["sales"]);
  assert.deepEqual(view.recommendations, ["Pertahankan stok"]);
});

check("SALES_ONLY output removes sentiment claims but preserves structured Sales narrative", () => {
  const view = buildInsightSentimentView({
    summary: "Sentimen negatif mencapai 90%.",
    scope: "SALES_ONLY",
    sentimentAvailable: false,
    executiveSummary: "Pelanggan tidak puas; permintaan diprediksi meningkat.",
    insights: [
      { title: "Sentimen Negatif Tinggi", description: "90% ulasan negatif", evidenceDomain: "sentiment" },
      { title: "Keluhan Utama: Pengiriman", description: "Pengiriman lambat", evidenceDomain: "review" },
      { title: "Permintaan Produk Meningkat", description: "Permintaan diprediksi meningkat 12%", evidenceDomain: "sales" },
    ],
    recommendations: ["Siapkan stok tambahan", "Tinjau keluhan pengiriman"],
    healthScore: 0,
    healthLabel: "Kritis",
    riskLevel: "high",
  });

  assert.equal(view.summary, "Permintaan diprediksi meningkat 12%");
  assert.equal(view.executive_summary, view.summary);
  assert.deepEqual(view.insights.map(({ evidenceDomain }) => evidenceDomain), ["sales"]);
  assert.deepEqual(view.recommendations, ["Siapkan stok tambahan"]);
  assert.equal(view.health_score, null);
  assert.equal(view.risk_level, "unavailable");
  assert.equal(view.health_score_available, false);
});

check("legacy unknown availability remains unknown and hides unverified sentiment claims", () => {
  const view = buildInsightSentimentView({
    scope: "SALES_ONLY",
    sentimentAvailable: null,
    sentimentScore: 0,
    summary: "Mayoritas pelanggan memberikan ulasan positif.",
    executiveSummary: "Produk dalam kondisi baik berdasarkan sentimen.",
    insights: [
      { title: "Sentimen Pelanggan Positif", description: "Sentimen positif 80%" },
      { title: "Permintaan Produk Stabil", description: "Permintaan relatif stabil" },
    ],
    recommendations: ["Tingkatkan kepuasan pelanggan"],
    healthScore: 85,
    healthLabel: "Sangat Baik",
    riskLevel: "low",
  });

  assert.deepEqual(view.insights.map(({ title }) => title), ["Permintaan Produk Stabil"]);
  assert.equal(view.summary, "Permintaan relatif stabil");
  assert.deepEqual(view.recommendations, ["Tingkatkan kepuasan pelanggan"]);
  assert.equal(view.health_score, null);
  assert.equal(view.health_score_available, null);
  assert.equal(view.sentiment_available, null);
  assert.equal(view.sentiment_availability_status, "unknown");
  assert.equal(view.dominant_issue, "unknown");
  assert.equal(view.sentiment_score, 0);
  assert.equal(view.health_score_basis, "unknown");
});

check("valid mapped sentiment preserves real zero percent and calculated health", () => {
  const view = buildInsightSentimentView({
    scope: "MAPPED_COMBINED",
    sentimentAvailable: true,
    sentimentScore: 0,
    summary: "Sentimen negatif 100%.",
    executiveSummary: "Sentimen negatif 100%.",
    insights: [{ title: "Sentimen Negatif", description: "100% negatif" }],
    recommendations: [],
    healthScore: 0,
    healthLabel: "Kritis",
    riskLevel: "high",
  });

  assert.equal(view.health_score_available, true);
  assert.equal(view.health_score, 0);
  assert.equal(view.risk_level, "high");
  assert.equal(view.sentiment_availability_status, "available");
  assert.equal(view.sentiment_score, 0);
  assert.match(view.summary, /100%/);
});

check("sentiment availability does not override an explicitly unavailable health score", () => {
  const view = buildInsightSentimentView({
    scope: "MAPPED_COMBINED",
    sentimentAvailable: true,
    summary: "Sentiment tersedia.",
    executiveSummary: "Sentiment tersedia.",
    insights: [],
    recommendations: [],
    healthScore: 0,
    healthLabel: "Belum tersedia",
    riskLevel: "unavailable",
  });

  assert.equal(view.health_score, null);
  assert.equal(view.health_score_available, false);
  assert.equal(view.risk_level, "unavailable");
});

check("persisted availability does not expose sentiment claims for SALES_ONLY scope", () => {
  const view = buildInsightSentimentView({
    scope: "SALES_ONLY",
    sentimentAvailable: true,
    sentimentScore: 0,
    summary: "Sentimen negatif mencapai 90%.",
    executiveSummary: "Pelanggan tidak puas.",
    insights: [{ title: "Sentimen Negatif", description: "90% negatif", evidenceDomain: "sentiment" }],
    recommendations: ["Tingkatkan kepuasan pelanggan"],
  });

  assert.equal(view.health_score_available, false);
  assert.equal(view.health_score, null);
  assert.deepEqual(view.insights, []);
  assert.deepEqual(view.recommendations, []);
  assert.equal(view.sentiment_available, true);
});

process.stdout.write(`${assertions} MF-05 availability checks passed.\n`);
