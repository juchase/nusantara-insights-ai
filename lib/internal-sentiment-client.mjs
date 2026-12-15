import { requestInternalService, resolveInternalServiceBaseUrl } from "./internal-api-client.mjs";

const ALLOWED_SENTIMENTS = new Set(["positive", "negative", "neutral"]);
export const MAX_SENTIMENT_TEXT_LENGTH = 10000;
export const DEFAULT_SENTIMENT_SERVICE_URL = "http://127.0.0.1:8000";
export const DEFAULT_SENTIMENT_TIMEOUT_MS = 15000;

/**
 * Selects the configured sentiment service URL using the same fallback order
 * as the manual sentiment endpoints. Validation of the selected URL remains
 * in resolveInternalServiceBaseUrl() / analyzeSentimentInternally().
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {string}
 */
export function resolveSentimentServiceUrl(env = process.env) {
  const configured = [env?.AI_SERVICE_URL, env?.NEXT_PUBLIC_API_BASE_URL]
    .find((value) => typeof value === "string" && value.trim() !== "");
  return configured ? configured.trim() : DEFAULT_SENTIMENT_SERVICE_URL;
}

/** Return only a validated model prediction for persistence. */
export function sentimentForReviewPersistence(outcome) {
  if (
    !outcome ||
    outcome.status !== "analyzed" ||
    typeof outcome.sentiment !== "string" ||
    !ALLOWED_SENTIMENTS.has(outcome.sentiment)
  ) {
    return null;
  }
  return outcome.sentiment;
}

export class SentimentInputError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "SentimentInputError";
    this.code = code;
    this.status = status;
  }
}

export function validateSentimentText(value) {
  if (typeof value !== "string") {
    throw new SentimentInputError("SENTIMENT_INPUT_TYPE_INVALID", "Text harus berupa string.", 400);
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new SentimentInputError("SENTIMENT_INPUT_UNICODE_INVALID", "Text berisi Unicode yang tidak valid.", 400);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new SentimentInputError("SENTIMENT_INPUT_UNICODE_INVALID", "Text berisi Unicode yang tidak valid.", 400);
    }
  }
  if (value.length > MAX_SENTIMENT_TEXT_LENGTH) {
    throw new SentimentInputError(
      "SENTIMENT_INPUT_TOO_LONG",
      `Text maksimal ${MAX_SENTIMENT_TEXT_LENGTH} karakter.`,
      413,
    );
  }
  const text = value.trim();
  if (!text) {
    throw new SentimentInputError("SENTIMENT_INPUT_TEXT_EMPTY", "Text tidak boleh kosong.", 400);
  }
  return text;
}

/**
 * @typedef {{ status: "analyzed", sentiment: string }} SentimentSuccess
 * @typedef {{ status: "fallback", reason: "missing_secret" | "unsafe_service_url" | "authentication_rejected" | "service_rejected" | "redirect_rejected" | "timeout" | "service_unavailable" | "invalid_response", upstreamStatus?: number }} SentimentFallback
 * @typedef {SentimentSuccess | SentimentFallback} SentimentOutcome
 * @typedef {{ analyzedByAi: number, fallbackNeutral: number, fallbackByReason: Record<string, number> }} SentimentAnalysisSummary
 */

/**
 * Returns a normalized service base URL only when its transport is permitted.
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function resolveInternalAiBaseUrl(rawUrl) {
  return resolveInternalServiceBaseUrl(rawUrl);
}

/**
 * @returns {SentimentAnalysisSummary}
 */
export function createSentimentAnalysisSummary() {
  return { analyzedByAi: 0, fallbackNeutral: 0, fallbackByReason: {} };
}

/**
 * @param {SentimentAnalysisSummary} summary
 * @param {SentimentOutcome} outcome
 */
export function recordSentimentAnalysisOutcome(summary, outcome) {
  if (outcome.status === "analyzed") {
    summary.analyzedByAi += 1;
    return;
  }

  summary.fallbackNeutral += 1;
  summary.fallbackByReason[outcome.reason] =
    (summary.fallbackByReason[outcome.reason] ?? 0) + 1;
}

/**
 * @param {{ serviceUrl: unknown, secret: unknown, text: unknown, fetchImpl?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<SentimentOutcome>}
 */
export async function analyzeSentimentInternally({
  serviceUrl,
  secret,
  text,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_SENTIMENT_TIMEOUT_MS,
}) {
  const normalizedText = validateSentimentText(text);
  if (typeof secret !== "string" || !secret) {
    return { status: "fallback", reason: "missing_secret" };
  }

  const baseUrl = resolveInternalAiBaseUrl(serviceUrl);
  if (!baseUrl) {
    return { status: "fallback", reason: "unsafe_service_url" };
  }

  const request = await requestInternalService({
    serviceUrl: baseUrl,
    secret,
    path: "/analyze",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: normalizedText }),
    timeoutMs,
    fetchImpl,
  });
  if (!request.ok) {
    if (request.category === "redirect_rejected") {
      return { status: "fallback", reason: "redirect_rejected", upstreamStatus: request.upstreamStatus };
    }
    if (request.category === "missing_secret") return { status: "fallback", reason: "missing_secret" };
    if (request.category === "unsafe_service_url") return { status: "fallback", reason: "unsafe_service_url" };
    if (request.category === "timeout") return { status: "fallback", reason: "timeout" };
    return { status: "fallback", reason: "service_unavailable" };
  }

  const response = request.response;
  if (!response.ok) {
    if (response.headers.get("x-sentiment-error-code") === "invalid_model_output") {
      return {
        status: "fallback",
        reason: "invalid_response",
        upstreamStatus: response.status,
      };
    }
    return {
      status: "fallback",
      reason: response.status === 401 || response.status === 403
        ? "authentication_rejected"
        : "service_rejected",
      upstreamStatus: response.status,
    };
  }

  try {
    const payload = await response.json();
    if (
      !payload ||
      typeof payload !== "object" ||
      typeof payload.sentiment !== "string" ||
      !ALLOWED_SENTIMENTS.has(payload.sentiment)
    ) {
      return {
        status: "fallback",
        reason: "invalid_response",
        upstreamStatus: response.status,
      };
    }

    return { status: "analyzed", sentiment: payload.sentiment };
  } catch {
    return {
      status: "fallback",
      reason: "invalid_response",
      upstreamStatus: response.status,
    };
  }
}
