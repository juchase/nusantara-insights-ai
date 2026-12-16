export class InsightGenerationRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InsightGenerationRequestError";
    this.code = code;
  }
}

export function normalizeInsightGenerationRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InsightGenerationRequestError("INVALID_REQUEST", "Body harus berupa object JSON.");
  }

  const frequency = value.frequency === undefined ? "D" : value.frequency;
  if (frequency !== "D" && frequency !== "W") {
    throw new InsightGenerationRequestError("INVALID_FREQUENCY", "frequency harus D atau W.");
  }

  const requestedScope = value.scope;
  if (requestedScope !== undefined && requestedScope !== "SALES_ONLY" && requestedScope !== "MAPPED_COMBINED") {
    throw new InsightGenerationRequestError("INVALID_SCOPE", "scope tidak didukung.");
  }

  const suppliedMappingId = value.productMappingId;
  if (
    suppliedMappingId !== undefined &&
    (typeof suppliedMappingId !== "string" || suppliedMappingId.trim().length === 0)
  ) {
    throw new InsightGenerationRequestError("INVALID_MAPPING_ID", "productMappingId harus berupa string non-kosong.");
  }
  const productMappingId = typeof suppliedMappingId === "string" ? suppliedMappingId.trim() : undefined;

  if (requestedScope === "MAPPED_COMBINED" && !productMappingId) {
    throw new InsightGenerationRequestError("MAPPING_CONTEXT_REQUIRED", "MAPPED_COMBINED memerlukan productMappingId.");
  }
  if (requestedScope === "SALES_ONLY" && productMappingId) {
    throw new InsightGenerationRequestError("MAPPING_SCOPE_CONFLICT", "SALES_ONLY tidak menerima productMappingId.");
  }

  const scope = requestedScope ?? (productMappingId ? "MAPPED_COMBINED" : undefined);
  return {
    frequency,
    ...(scope ? { scope } : {}),
    ...(productMappingId ? { productMappingId } : {}),
  };
}
