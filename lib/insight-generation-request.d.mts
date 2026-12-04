export type InsightGenerationScope = "SALES_ONLY" | "MAPPED_COMBINED";
export type InsightGenerationRequest = {
  frequency: "D" | "W";
  scope?: InsightGenerationScope;
  productMappingId?: string;
};

export class InsightGenerationRequestError extends Error {
  code: string;
}

export function normalizeInsightGenerationRequest(value: unknown): InsightGenerationRequest;
