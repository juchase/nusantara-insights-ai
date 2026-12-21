export type InsightContextChoice = {
  frequency?: "D" | "W" | null;
  freq?: "D" | "W" | null;
  scope: string;
  productMappingId?: string | null;
  generationId?: string | null;
  provenance?: { reviewDatasetId?: string | null } | null;
  [key: string]: unknown;
};

export type NormalizedInsightContext<T extends InsightContextChoice = InsightContextChoice> = Omit<
  T,
  "frequency" | "freq" | "scope" | "productMappingId"
> & {
  frequency: "D" | "W";
  scope: "SALES_ONLY" | "MAPPED_COMBINED";
  productMappingId: string | null;
};

export function normalizeInsightContext<T extends InsightContextChoice>(context: T): NormalizedInsightContext<T> | null;
export function normalizeInsightContext(context: unknown): NormalizedInsightContext | null;
export function getInsightContextKey(productId: string, context: InsightContextChoice): string | null;
export function hasPersistedInsightContext(productId: string, contexts: InsightContextChoice[], targetContext: InsightContextChoice): boolean;
export function resolveDashboardInsightContext<T extends InsightContextChoice>(
  productId: string,
  contexts: T[],
  selectedKey: string,
):
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "selected"; context: NormalizedInsightContext<T> }
  | { kind: "required"; contexts: NormalizedInsightContext<T>[] };
export function buildInsightReadUrl(productId: string, context: InsightContextChoice): string;
export function buildInsightDiscoveryUrl(productId: string): string;
export function insightResponseMatchesContext(payload: unknown, context: InsightContextChoice): boolean;
export function insightContextLabel(context: InsightContextChoice): string;
