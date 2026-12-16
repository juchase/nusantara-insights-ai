function availabilityStatus(value) {
  if (value === true) return "available";
  if (value === false) return "unavailable";
  return "unknown";
}

/** Present Insight snapshot claims without substituting current Review data. */
export function buildInsightSentimentView(insight) {
  const snapshotAvailability = insight?.sentimentAvailable === true
    ? true
    : insight?.sentimentAvailable === false ? false : null;
  const status = availabilityStatus(snapshotAvailability);

  if (snapshotAvailability === true && insight?.scope === "MAPPED_COMBINED") {
    const healthScoreAvailable =
      insight.riskLevel !== "unavailable" &&
      typeof insight.healthScore === "number" &&
      Number.isFinite(insight.healthScore);
    return {
      summary: insight.summary ?? "",
      executive_summary: insight.executiveSummary ?? "",
      insights: Array.isArray(insight.insights) ? insight.insights : [],
      recommendations: Array.isArray(insight.recommendations) ? insight.recommendations : [],
      dominant_issue: insight.dominantIssue ?? "—",
      health_score: healthScoreAvailable ? insight.healthScore : null,
      health_label: healthScoreAvailable ? insight.healthLabel ?? null : "Belum tersedia",
      risk_level: healthScoreAvailable ? insight.riskLevel : "unavailable",
      health_score_available: healthScoreAvailable,
      health_score_basis: healthScoreAvailable ? "SENTIMENT_AND_SALES" : "unavailable",
      sentiment_available: snapshotAvailability,
      sentiment_score: Number.isFinite(insight.sentimentScore) ? insight.sentimentScore : null,
      sentiment_availability_status: status,
    };
  }

  const salesInsights = (Array.isArray(insight?.insights) ? insight.insights : []).filter((item) =>
    item?.evidenceDomain === "sales" ||
    (typeof item?.title === "string" && item.title.startsWith("Permintaan Produk")),
  );
  const salesDescriptions = salesInsights
    .map((item) => item?.description)
    .filter((description) => typeof description === "string" && description.trim());
  const fallbackSummary = status === "unknown"
    ? "Status analisis sentiment pada Insight legacy tidak diketahui."
    : "Analisis sentiment belum tersedia.";
  const salesSummary = salesDescriptions.join(" ") || fallbackSummary;
  const unknown = status === "unknown";

  return {
    summary: salesSummary,
    executive_summary: salesSummary,
    insights: salesInsights,
    // Rule Engine appends the demand recommendation before Review-category items.
    recommendations: salesInsights.length && Array.isArray(insight?.recommendations)
      ? insight.recommendations.slice(0, 1)
      : [],
    dominant_issue: unknown ? "unknown" : "unavailable",
    health_score: null,
    health_label: unknown ? "Status tidak diketahui" : "Belum tersedia",
    risk_level: unknown ? "unknown" : "unavailable",
    health_score_available: unknown ? null : false,
    health_score_basis: unknown ? "unknown" : "unavailable",
    sentiment_available: snapshotAvailability,
    sentiment_score: Number.isFinite(insight?.sentimentScore) ? insight.sentimentScore : null,
    sentiment_availability_status: status,
  };
}
