export type InsightFrequency = "D" | "W";
export type InsightScope = "SALES_ONLY" | "MAPPED_COMBINED";

export type ExplicitInsightReaderContext = {
  kind: "explicit";
  frequency: InsightFrequency;
  scope: InsightScope;
  productMappingId: string | null;
};

export type InsightReaderContext = ExplicitInsightReaderContext | { kind: "implicit" };

export class InsightReaderContextError extends Error {
  code: "INVALID_FREQUENCY" | "INVALID_CONTEXT";
}

export function parseInsightReaderContext(searchParams: URLSearchParams): InsightReaderContext;
export function buildInsightReaderWhere(context: ExplicitInsightReaderContext): {
  freq: InsightFrequency;
  scope: InsightScope;
  productMappingId: string | null;
};
export function getInsightContextDescriptor(insight: any): {
  frequency: unknown;
  scope: unknown;
  productMappingId: string | null;
  provenance: null | {
    mappingVersion: unknown;
    validatedAt: unknown;
    reviewProductId: unknown;
    reviewDatasetId: unknown;
    salesDatasetId: unknown;
  };
};
export function selectAvailableInsightContext(
  insights: any[],
  ownerUserId: string,
):
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "selected"; insight: any }
  | { kind: "required"; contexts: ReturnType<typeof getInsightContextDescriptor>[] };
