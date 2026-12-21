export type ProductInsightContext = {
  healthScore: number | null;
  healthScoreAvailable: boolean | null;
  sentimentAvailable: boolean | null;
  sentimentAvailabilityStatus: "available" | "unavailable" | "unknown";
  sentimentScore: number | null;
  scope: string;
  riskLevel: string;
  dominantIssue: string;
  updatedAt: Date | string | null;
  frequency: string | null;
  freq: string | null;
  productMappingId: string | null;
  generationId: string | null;
  provenance: null | {
    mappingVersion: number;
    validatedAt: Date;
    reviewProductId: string;
    reviewDatasetId: string;
    salesDatasetId: string;
  };
};

export function buildProductInsightContexts(
  insights: any[],
  ownerUserId: string,
): ProductInsightContext[];

export function addSalesInsightGenerationOptions(
  contexts: ProductInsightContext[],
  options?: { hasSales?: boolean },
): ProductInsightContext[];
