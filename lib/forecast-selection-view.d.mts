export type ForecastSelectionRow = {
  selectedModel: string;
  selectionReason?: string | null;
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

export type ForecastGenerationRow = {
  id?: string;
  productId?: string;
  frequency?: string;
  selectionSnapshot?: unknown;
  createdAt?: Date | string;
};

export type ForecastPredictionIdentity = {
  productId?: string;
  freq?: string | null;
  modelVersion?: string | null;
  createdAt?: Date | string;
  forecastGenerationId?: string | null;
};

export const STATIC_REGISTRY_EVALUATION_VERSION: string;
export const ADAPTIVE_EVALUATION_VERSION: string;
export function isCurrentSelectionVersion(frequency: string, strategy: string, evaluationVersion: string | null | undefined): boolean;
export function buildForecastSelectionView(
  selection: ForecastSelectionRow | null,
  latestPrediction: ForecastPredictionIdentity | null,
  frequency: "D" | "W",
  generation?: ForecastGenerationRow | null,
): Record<string, unknown>;
