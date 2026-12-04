import { resolveInsightReviewProduct } from "./insight-mapping-provenance.mjs";

const validRisks = new Set(["high", "medium", "low"]);

function sortKey(context) {
  return [
    context.frequency ?? "",
    context.scope ?? "",
    context.productMappingId ?? "",
    context.generationId ?? "",
  ].join("\u0000");
}

/** Build all safe active Insight summaries without choosing one by recency. */
export function buildProductInsightContexts(insights, ownerUserId) {
  return (Array.isArray(insights) ? insights : [])
    .filter((insight) => insight?.isActive === true && insight?.isStale === false)
    .filter((insight) => {
      if (insight.scope !== "MAPPED_COMBINED") return true;
      return resolveInsightReviewProduct(insight, insight.productMapping, ownerUserId).allowed;
    })
    .filter((insight) => insight?.product?.userId === ownerUserId)
    .map((insight) => {
      const mapping = resolveInsightReviewProduct(insight, insight.productMapping, ownerUserId);
      const sentimentAvailable = insight.sentimentAvailable === true
        ? true
        : insight.sentimentAvailable === false ? false : null;
      const sentimentAvailabilityStatus = sentimentAvailable === true
        ? "available"
        : sentimentAvailable === false ? "unavailable" : "unknown";
      const healthScoreAvailable = sentimentAvailable === null
        ? null
        : sentimentAvailable && insight.scope === "MAPPED_COMBINED" &&
          validRisks.has(insight.riskLevel) &&
          typeof insight.healthScore === "number" && Number.isFinite(insight.healthScore);
      const canonicalMapped = insight.scope === "MAPPED_COMBINED" && mapping.allowed;
      const provenance = canonicalMapped ? {
        mappingVersion: insight.mappingVersion,
        validatedAt: insight.mappingValidatedAt,
        reviewProductId: insight.mappingReviewProductId,
        reviewDatasetId: insight.productMapping.reviewDatasetId,
        salesDatasetId: insight.productMapping.salesDatasetId,
      } : null;

      return {
        // Existing summary fields consumed by Product, Dashboard, and exports.
        healthScore: healthScoreAvailable === true ? insight.healthScore : null,
        healthScoreAvailable,
        sentimentAvailable,
        sentimentAvailabilityStatus,
        sentimentScore: Number.isFinite(insight.sentimentScore) ? insight.sentimentScore : null,
        scope: insight.scope,
        riskLevel: healthScoreAvailable === null ? "unknown" : healthScoreAvailable ? insight.riskLevel : "unavailable",
        dominantIssue: sentimentAvailable === null
          ? "unknown"
          : sentimentAvailable && mapping.allowed && mapping.reviewProductId !== null
            ? insight.dominantIssue
            : "unavailable",
        updatedAt: insight.updatedAt,

        // Explicit reader context and generation identity.
        frequency: insight.freq ?? null,
        freq: insight.freq ?? null,
        productMappingId: insight.productMappingId ?? null,
        generationId: insight.id,
        provenance,
      };
    })
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
}
