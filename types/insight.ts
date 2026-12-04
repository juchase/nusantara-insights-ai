export interface InsightItem {
  type: string;
  title: string;
  description: string;
  priority: string;
}

export interface SentimentTrend {
  status: "ok" | "insufficient_data" | "unavailable";
  first_period_positive: number;
  second_period_positive: number;
  delta: number;
  trend: "improving" | "declining" | "stable" | "insufficient_data" | "unavailable";
  label: string;
  message: string;
  first_period_range?: string;
  second_period_range?: string;
  first_period_count?: number;
  second_period_count?: number;
}

export interface ForecastValidation {
  wape: number | null;
  mae?: number | null;
  rmse?: number | null;
  n_predictions: number;
  evaluation_status?: string;
}

export interface ConfidenceContext {
  status: "available" | "unavailable";
  reason?: string | null;
  label: string;
  message: string;
  color: "green" | "yellow" | "red" | "gray";
}

export type SentimentAvailabilityStatus = "available" | "unavailable" | "unknown";

export interface CurrentReviewAnalytics {
  status: "available" | "unavailable" | "not_applicable";
  available: boolean;
  analyzed_total: number | null;
  positive_percentage: number | null;
  negative_percentage: number | null;
  neutral_percentage: number | null;
  trend: SentimentTrend;
}

export interface InsightResponse {
  executive_summary: string;
  summary: string;
  health_score: number | null;
  health_score_available?: boolean | null;
  health_score_basis?: "SENTIMENT_AND_SALES" | "unavailable" | "unknown";
  health_label?: string;
  risk_level?: string;
  dominant_issue?: string;
  llm_used: boolean;
  sentiment_trend?: SentimentTrend;
  insights: Array<{
    type: string;
    title: string;
    description: string;
    priority: "HIGH" | "MEDIUM" | "LOW";
  }>;
  recommendations: string[];
  scope?: "SALES_ONLY" | "MAPPED_COMBINED";
  /** Snapshot availability stored with this Insight; null means legacy unknown. */
  sentiment_available?: boolean | null;
  /** Persisted Insight snapshot score. Interpret using sentiment_available. */
  sentiment_score?: number | null;
  sentiment_availability_status?: SentimentAvailabilityStatus;
  /** Current Review analytics, separate from the Insight generation snapshot. */
  review_analytics?: CurrentReviewAnalytics;
  metrics?: {
    positive_percentage: number | null;
    negative_percentage: number | null;
    neutral_percentage: number | null;
    total_reviews?: number | null;
    growth_percentage: number;
    forecast_trend: "up" | "down" | "stable";
    top_keyword: string;
  };
  confidence: number | null;
  confidence_context: ConfidenceContext | null;
  validation?: ForecastValidation | null;
  modelVersion: string;
  freq: "D" | "W";
  forecastSummary?: { avg: number; min: number; max: number } | null;
}
