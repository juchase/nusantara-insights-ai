export type ForecastSelectionRow = {
  selectedModel: string;
  strategy: string;
  evaluationStatus: string;
  evaluationVersion: string;
  validationMae: number | null;
  validationRmse: number | null;
  validationWape: number | null;
  nPredictions: number;
  dataPoints: number;
  evaluatedAt: Date | string;
  updatedAt: Date | string;
};

export const STATIC_REGISTRY_EVALUATION_VERSION: string;
export const ADAPTIVE_EVALUATION_VERSION: string;
export function isCurrentSelectionVersion(frequency: string, strategy: string, evaluationVersion: string | null | undefined): boolean;
export function buildForecastSelectionView(selection: ForecastSelectionRow | null, latestPrediction: { modelVersion: string | null } | null, frequency: "D" | "W"): Record<string, unknown>;
