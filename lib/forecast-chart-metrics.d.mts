export interface ForecastChartAlert {
  text: string;
  className: string;
}

export function hasFiniteNumber(value: unknown): boolean;

export function deriveInsightGrowthMetrics(
  demandGrowthPct: unknown,
  averageForecast: unknown,
): {
  growthPercentage: number;
  forecastTrend: "up" | "down" | "stable";
  lowVolume: boolean;
};

export function getLatestActual(
  data: Array<{ actual?: number | null }>,
): number | null;

export function getAveragePredicted(
  data: Array<{ predicted?: number | null }>,
  forecastSummary?: { avg?: number | null } | null,
): number | null;

export function getDemandAlert(growth: number): ForecastChartAlert;
export function getUnitDemandAlert(unitDifference: number): ForecastChartAlert;

export function buildForecastChartMetrics(input: {
  data: Array<{ actual?: number | null; predicted?: number | null }>;
  growth: unknown;
  forecastSummary?: { avg?: number | null } | null;
}): {
  latestActual: number | null;
  avgPredicted: number | null;
  shouldShowAbsUnit: boolean;
  unitDifference: number | null;
  growthDisplay: string;
  growthColor: string;
  alert: ForecastChartAlert;
};
