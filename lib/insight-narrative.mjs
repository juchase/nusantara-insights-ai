function normalizeText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/**
 * Resolve the persisted narrative for an Insight without inventing prose.
 * `summary` is the persisted LLM narrative when llm_used is true, and the
 * persisted rule-engine fallback otherwise.
 */
export function resolveInsightNarrative(insight) {
  if (!insight) {
    return {
      text: "",
      available: false,
      source: "unavailable",
      llm_used: false,
      sourceLabel: "Belum tersedia",
      statusLabel: "Belum tersedia",
    };
  }

  const summary = normalizeText(insight.summary);
  const executiveSummary = normalizeText(insight.executive_summary);
  const text = summary || executiveSummary;
  const llmUsed = insight.llm_used === true;

  if (!text) {
    return {
      text: "",
      available: false,
      source: "unavailable",
      llm_used: false,
      sourceLabel: "Belum tersedia",
      statusLabel: "Belum tersedia",
    };
  }

  return {
    text,
    available: true,
    source: llmUsed ? "llm" : "rule_engine",
    llm_used: llmUsed,
    sourceLabel: llmUsed ? "AI generatif (LLM)" : "Fallback rule engine",
    statusLabel: "Tersedia",
  };
}

export function previewInsightNarrative(text, maxSentences = 3) {
  const normalized = normalizeText(text);
  if (!normalized) return "";
  const limit = Math.max(1, Number.isFinite(maxSentences) ? Math.floor(maxSentences) : 3);
  const sentences = normalized
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  if (sentences.length <= limit) return normalized;
  return `${sentences.slice(0, limit).join(" ")}…`;
}
