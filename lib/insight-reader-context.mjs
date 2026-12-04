import { resolveInsightReviewProduct } from "./insight-mapping-provenance.mjs";

const FREQUENCIES = new Set(["D", "W"]);
const SCOPES = new Set(["SALES_ONLY", "MAPPED_COMBINED"]);

export class InsightReaderContextError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InsightReaderContextError";
    this.code = code;
  }
}

/** Parse an explicit context or mark the request as context-free. */
export function parseInsightReaderContext(searchParams) {
  const keys = ["frequency", "scope", "productMappingId"];
  for (const key of keys) {
    if (typeof searchParams?.getAll === "function" && searchParams.getAll(key).length > 1) {
      throw new InsightReaderContextError("INVALID_CONTEXT", "Konteks Insight tidak valid.");
    }
  }

  const hasFrequency = searchParams?.has("frequency") ?? false;
  const hasScope = searchParams?.has("scope") ?? false;
  const hasMapping = searchParams?.has("productMappingId") ?? false;
  if (!hasFrequency && !hasScope && !hasMapping) return { kind: "implicit" };

  const frequency = searchParams.get("frequency");
  const scope = searchParams.get("scope");
  const rawMappingId = searchParams.get("productMappingId");

  if (hasFrequency && !FREQUENCIES.has(frequency)) {
    throw new InsightReaderContextError("INVALID_FREQUENCY", "Frequency harus D atau W.");
  }
  if (!hasFrequency || !hasScope || !SCOPES.has(scope)) {
    throw new InsightReaderContextError("INVALID_CONTEXT", "Frequency dan scope Insight harus ditentukan bersama.");
  }

  const productMappingId = hasMapping ? rawMappingId?.trim() ?? "" : null;
  if (hasMapping && !productMappingId) {
    throw new InsightReaderContextError("INVALID_CONTEXT", "ProductMapping ID tidak valid.");
  }
  if (scope === "MAPPED_COMBINED" && !productMappingId) {
    throw new InsightReaderContextError("INVALID_CONTEXT", "MAPPED_COMBINED memerlukan ProductMapping.");
  }
  if (scope === "SALES_ONLY" && productMappingId !== null) {
    throw new InsightReaderContextError("INVALID_CONTEXT", "SALES_ONLY tidak menerima ProductMapping.");
  }

  return { kind: "explicit", frequency, scope, productMappingId };
}

export function buildInsightReaderWhere(context) {
  if (!context || context.kind !== "explicit") {
    throw new TypeError("An explicit Insight reader context is required.");
  }
  return {
    freq: context.frequency,
    scope: context.scope,
    productMappingId: context.productMappingId,
  };
}

export function getInsightContextDescriptor(insight) {
  const mapped = insight.scope === "MAPPED_COMBINED";
  return {
    frequency: insight.freq,
    scope: insight.scope,
    productMappingId: mapped ? insight.productMappingId : null,
    provenance: mapped ? {
      mappingVersion: insight.mappingVersion,
      validatedAt: insight.mappingValidatedAt,
      reviewProductId: insight.mappingReviewProductId,
      reviewDatasetId: insight.productMapping?.reviewDatasetId ?? null,
      salesDatasetId: insight.productMapping?.salesDatasetId ?? null,
    } : null,
  };
}

function contextSortKey(context) {
  return `${context.frequency}:${context.scope}:${context.productMappingId ?? ""}`;
}

/** Select a sole valid active context, or return the choices without choosing. */
export function selectAvailableInsightContext(insights, ownerUserId) {
  const active = (Array.isArray(insights) ? insights : []).filter((insight) =>
    insight?.product?.userId === ownerUserId && insight?.isActive === true && insight?.isStale === false,
  );
  const available = [];
  for (const insight of active) {
    if (!SCOPES.has(insight?.scope)) continue;
    if (!FREQUENCIES.has(insight?.freq)) return { kind: "invalid" };
    if (insight.scope === "SALES_ONLY" && insight.productMappingId != null) return { kind: "invalid" };
    if (!resolveInsightReviewProduct(insight, insight.productMapping, ownerUserId).allowed) {
      return { kind: "invalid" };
    }
    available.push(insight);
  }

  if (available.length === 0) return { kind: "none" };
  if (available.length > 1) {
    const contexts = available.map(getInsightContextDescriptor).sort((a, b) =>
      contextSortKey(a).localeCompare(contextSortKey(b)),
    );
    return { kind: "required", contexts };
  }
  return { kind: "selected", insight: available[0] };
}
