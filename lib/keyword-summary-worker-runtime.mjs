import { resolveInternalServiceBaseUrl } from "./internal-api-client.mjs";
import { resolveSentimentServiceUrl } from "./internal-sentiment-client.mjs";

export const DEFAULT_KEYWORD_WORKER_POLL_INTERVAL_MS = 1_000;
export const MAX_KEYWORD_WORKER_BACKOFF_MS = 30_000;
export const KEYWORD_WORKER_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_KEYWORD_WORKER_DRAIN_TIMEOUT_MS = 75_000;
export const MAX_KEYWORD_WORKER_DRAIN_TIMEOUT_MS = 300_000;

const transientDatabaseCodes = new Set([
  "P1001", "P1002", "P1008", "P1017", "P2024", "P2034", "P2037",
  "57P01", "57P02", "57P03", "53300", "40001", "40P01",
]);
const expectedFencingRaceCodes = new Set(["STAGE_CLAIM_LOST", "STAGE_ATTEMPT_CLAIM_LOST"]);
const safeLoggedErrorCodes = new Set([
  ...transientDatabaseCodes,
  ...expectedFencingRaceCodes,
  "DATABASE_URL_REQUIRED",
  "INTERNAL_API_SECRET_REQUIRED",
  "AI_SERVICE_URL_INVALID",
  "KEYWORD_STAGE_POLL_INTERVAL_INVALID",
  "KEYWORD_WORKER_MAX_BACKOFF_INVALID",
  "KEYWORD_WORKER_DRAIN_TIMEOUT_INVALID",
  "KEYWORD_WORKER_PRISMA_REQUIRED",
  "KEYWORD_WORKER_DEPENDENCY_INVALID",
  "KEYWORD_WORKER_RECOVERY_RESULT_INVALID",
  "KEYWORD_WORKER_RESULT_INVALID",
  "MANUAL_RETRY_REQUEST_MISSING",
  "KEYWORD_STAGE_RETRY_CONFIG_INVALID",
  "STAGE_EXPIRED_LEASE_STATE_INVALID",
  "KEYWORD_STAGE_ATTEMPT_STATE_INVALID",
  "KEYWORD_WORKER_STAGE_TYPES_INVALID",
]);

const supportedStageTypes = new Set(["KEYWORD_SUMMARY", "FORECAST", "INSIGHT"]);

const validStageStatuses = new Set(["idle", "stale", "success", "failed", "interrupted", "reconciliation_pending"]);

export class KeywordWorkerConfigurationError extends Error {
  constructor(code) {
    super(code);
    this.name = "KeywordWorkerConfigurationError";
    this.code = code;
  }
}

export function readKeywordWorkerConfiguration(env = process.env) {
  const databaseUrl = env.DATABASE_URL;
  if (typeof databaseUrl !== "string" || !databaseUrl.trim()) {
    throw new KeywordWorkerConfigurationError("DATABASE_URL_REQUIRED");
  }
  const internalApiSecret = env.INTERNAL_API_SECRET;
  if (typeof internalApiSecret !== "string" || !internalApiSecret.trim()) {
    throw new KeywordWorkerConfigurationError("INTERNAL_API_SECRET_REQUIRED");
  }
  const aiServiceBaseUrl = resolveInternalServiceBaseUrl(
    resolveSentimentServiceUrl(env),
  );
  if (!aiServiceBaseUrl) {
    throw new KeywordWorkerConfigurationError("AI_SERVICE_URL_INVALID");
  }
  const pollIntervalMs = Number(env.KEYWORD_STAGE_POLL_INTERVAL_MS || DEFAULT_KEYWORD_WORKER_POLL_INTERVAL_MS);
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 100) {
    throw new KeywordWorkerConfigurationError("KEYWORD_STAGE_POLL_INTERVAL_INVALID");
  }
  const drainTimeoutMs = Number(
    env.KEYWORD_WORKER_DRAIN_TIMEOUT_MS || DEFAULT_KEYWORD_WORKER_DRAIN_TIMEOUT_MS,
  );
  if (
    !Number.isInteger(drainTimeoutMs) ||
    drainTimeoutMs < 100 ||
    drainTimeoutMs > MAX_KEYWORD_WORKER_DRAIN_TIMEOUT_MS
  ) {
    throw new KeywordWorkerConfigurationError("KEYWORD_WORKER_DRAIN_TIMEOUT_INVALID");
  }
  return { aiServiceBaseUrl, internalApiSecret, pollIntervalMs, drainTimeoutMs };
}

function structuredLog(logger, level, event, fields = {}) {
  const record = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  const write = logger?.[level];
  if (typeof write === "function") write.call(logger, record);
  else console[level](record);
}

function safeErrorFields(error) {
  const candidates = [
    error?.code,
    error?.errorCode,
    error?.meta?.code,
    error?.cause?.code,
    error?.cause?.meta?.code,
  ];
  const code = candidates.find((candidate) => safeLoggedErrorCodes.has(candidate)) ?? null;
  return {
    errorType: typeof error?.name === "string" ? error.name : "UnknownError",
    errorCode: typeof code === "string" && safeLoggedErrorCodes.has(code) ? code : null,
  };
}

export function isTransientKeywordWorkerError(error) {
  const candidates = [
    error?.code,
    error?.errorCode,
    error?.meta?.code,
    error?.cause?.code,
    error?.cause?.meta?.code,
  ];
  return candidates.some((code) => typeof code === "string" && transientDatabaseCodes.has(code));
}

function sleepUntilAborted(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

async function runActivePoll({ processNext, args, shutdownSignal, drainTimeoutMs, logger }) {
  if (shutdownSignal?.aborted) return { kind: "shutdown" };
  const activeController = new AbortController();
  let settled = false;
  let started = false;
  let drainExpired = false;
  const active = Promise.resolve()
    .then(() => {
      if (shutdownSignal?.aborted) return { kind: "shutdown" };
      started = true;
      return processNext({ ...args, signal: activeController.signal });
    })
    .then(
      (value) => value?.kind === "shutdown" ? value : ({ kind: "result", result: value }),
      (error) => ({ kind: "error", error }),
    )
    .finally(() => { settled = true; });
  void active.then((outcome) => {
    if (drainExpired && outcome.kind === "error") {
      structuredLog(logger, "error", "keyword_worker_late_active_error", safeErrorFields(outcome.error));
    }
  });

  let abortListener;
  const shutdown = new Promise((resolve) => {
    if (!shutdownSignal) return;
    if (shutdownSignal.aborted) resolve({ kind: "shutdown" });
    else {
      abortListener = () => resolve({ kind: "shutdown" });
      shutdownSignal.addEventListener("abort", abortListener, { once: true });
    }
  });
  const first = await Promise.race([active, shutdown]);
  if (abortListener) shutdownSignal.removeEventListener("abort", abortListener);
  if (first.kind !== "shutdown") return first;
  if (!started) return first;

  structuredLog(logger, "info", "keyword_worker_drain_started", { timeoutMs: drainTimeoutMs });
  let drainTimer;
  const drained = await Promise.race([
    active,
    new Promise((resolve) => {
      drainTimer = setTimeout(() => resolve({ kind: "drain_timeout" }), drainTimeoutMs);
    }),
  ]);
  clearTimeout(drainTimer);
  if (drained.kind !== "drain_timeout") return drained;

  structuredLog(logger, "warn", "keyword_worker_drain_timed_out", { timeoutMs: drainTimeoutMs });
  drainExpired = true;
  activeController.abort();
  // The processor observes this signal and exits without finalizing its claim.
  // Keep the rejection handler attached even if an operation cannot cancel.
  if (!settled) void active;
  return { kind: "drain_timeout" };
}

function validatePollResult(result) {
  if (!result || !validStageStatuses.has(result.status)) {
    throw new TypeError("KEYWORD_WORKER_RESULT_INVALID");
  }
}

/** Runs one persistent KEYWORD_SUMMARY poller. Active work drains before shutdown. */
export async function runKeywordSummaryWorker({
  prisma,
  recoverExpired = recoverExpiredDefault,
  processNext = processNextDefault,
  requestKeywordSummary,
  pollIntervalMs = DEFAULT_KEYWORD_WORKER_POLL_INTERVAL_MS,
  signal,
  logger = console,
  sleepFn = sleepUntilAborted,
  now = Date.now,
  maxBackoffMs = MAX_KEYWORD_WORKER_BACKOFF_MS,
  drainTimeoutMs = DEFAULT_KEYWORD_WORKER_DRAIN_TIMEOUT_MS,
  stageTypes = ["KEYWORD_SUMMARY"],
  onClaim,
}) {
  if (!prisma || typeof prisma.$disconnect !== "function") {
    throw new TypeError("KEYWORD_WORKER_PRISMA_REQUIRED");
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 100) {
    throw new TypeError("KEYWORD_STAGE_POLL_INTERVAL_INVALID");
  }
  if (!Number.isInteger(maxBackoffMs) || maxBackoffMs < 100) {
    throw new TypeError("KEYWORD_WORKER_MAX_BACKOFF_INVALID");
  }
  if (
    !Number.isInteger(drainTimeoutMs) ||
    drainTimeoutMs < 100 ||
    drainTimeoutMs > MAX_KEYWORD_WORKER_DRAIN_TIMEOUT_MS
  ) {
    throw new TypeError("KEYWORD_WORKER_DRAIN_TIMEOUT_INVALID");
  }
  if (typeof recoverExpired !== "function" || typeof processNext !== "function") {
    throw new TypeError("KEYWORD_WORKER_DEPENDENCY_INVALID");
  }
  if (
    !Array.isArray(stageTypes) ||
    stageTypes.length === 0 ||
    stageTypes.some((stageType) => !supportedStageTypes.has(stageType))
  ) {
    throw new TypeError("KEYWORD_WORKER_STAGE_TYPES_INVALID");
  }

  let failureCount = 0;
  let lastHeartbeat = now();
  let fatalError = null;
  structuredLog(logger, "info", "keyword_worker_started", { pollIntervalMs, stageTypes });

  try {
    while (!signal?.aborted) {
      let phase = "recovery";
      try {
        let recoveredCount = 0;
        for (const stageType of stageTypes) {
          const recovery = await recoverExpired(prisma, {
            limit: 50,
            stageType,
          });
          if (!recovery || !Number.isInteger(recovery.recoveredCount) || recovery.recoveredCount < 0) {
            throw new TypeError("KEYWORD_WORKER_RECOVERY_RESULT_INVALID");
          }
          recoveredCount += recovery.recoveredCount;
        }
        if (recoveredCount > 0) {
          structuredLog(logger, "info", "keyword_worker_recovered_stages", {
            count: recoveredCount,
          });
        }

        // Recovery may be in flight when shutdown is requested. Do not claim
        // new work after it returns.
        if (signal?.aborted) break;

        phase = "processing";
        const outcome = await runActivePoll({
          processNext,
          shutdownSignal: signal,
          drainTimeoutMs,
          logger,
          args: {
          prisma,
          requestKeywordSummary,
          onClaim: (claim) => onClaim?.({
            stageId: claim?.stageId,
            retryCycle: claim?.retryCycle,
            attemptNumber: claim?.attemptNumber,
          }),
          },
        });
        if (outcome.kind === "drain_timeout") break;
        if (outcome.kind === "error") throw outcome.error;
        const result = outcome.result;
        validatePollResult(result);
        failureCount = 0;

        if (result.status !== "idle") {
          structuredLog(logger, "info", "keyword_worker_stage_finished", {
            status: result.status,
            errorCategory: result.errorCategory ?? null,
            errorCode: result.errorCode ?? null,
          });
        }
        if (now() - lastHeartbeat >= KEYWORD_WORKER_HEARTBEAT_INTERVAL_MS) {
          structuredLog(logger, "info", "keyword_worker_heartbeat", { state: "polling" });
          lastHeartbeat = now();
        }
        if (result.status === "idle" && !signal?.aborted) {
          await sleepFn(pollIntervalMs, signal);
        }
      } catch (error) {
        const errorCode = error?.code ?? error?.errorCode ?? error?.cause?.code;
        if (typeof errorCode === "string" && expectedFencingRaceCodes.has(errorCode)) {
          structuredLog(logger, "warn", "keyword_worker_claim_lost", safeErrorFields(error));
          if (!signal?.aborted) await sleepFn(pollIntervalMs, signal);
          continue;
        }
        if (!isTransientKeywordWorkerError(error)) {
          structuredLog(logger, "error", "keyword_worker_fatal_poll_error", {
            phase,
            ...safeErrorFields(error),
          });
          fatalError = error;
          break;
        }
        if (signal?.aborted) break;
        failureCount += 1;
        const exponential = pollIntervalMs * (2 ** Math.min(failureCount - 1, 30));
        const retryInMs = Math.min(maxBackoffMs, exponential);
        structuredLog(logger, "warn", "keyword_worker_poll_failed", {
          phase,
          failureCount,
          retryInMs,
          ...safeErrorFields(error),
        });
        await sleepFn(retryInMs, signal);
      }
    }
  } catch (error) {
    fatalError = error;
  } finally {
    structuredLog(logger, "info", "keyword_worker_stopping");
    try {
      await prisma.$disconnect();
    } catch (error) {
      structuredLog(logger, "error", "keyword_worker_disconnect_failed", safeErrorFields(error));
      fatalError ??= error;
    }
    structuredLog(logger, fatalError ? "error" : "info", "keyword_worker_stopped", {
      outcome: fatalError ? "error" : "clean",
    });
  }

  if (fatalError) throw fatalError;
}

// Late-bound defaults keep this module easy to exercise with fakes.
async function recoverExpiredDefault(...args) {
  const { recoverExpiredDatasetProcessingStages } = await import("./dataset-processing-stage-worker.mjs");
  return recoverExpiredDatasetProcessingStages(...args);
}

async function processNextDefault(...args) {
  const { processNextKeywordSummaryStage } = await import("./keyword-summary-stage.mjs");
  return processNextKeywordSummaryStage(...args);
}
