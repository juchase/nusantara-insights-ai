export type InsightNarrativeResult = {
  text: string;
  available: boolean;
  source: "llm" | "rule_engine" | "unavailable";
  llm_used: boolean;
  sourceLabel: string;
  statusLabel: string;
};

export function resolveInsightNarrative(insight: unknown): InsightNarrativeResult;
export function previewInsightNarrative(text: string | null | undefined, maxSentences?: number): string;
