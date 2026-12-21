import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";
import { requestInternalService } from "../lib/internal-api-client.mjs";
import {
  readKeywordWorkerConfiguration,
  runKeywordSummaryWorker,
} from "../lib/keyword-summary-worker-runtime.mjs";
import { processNextKeywordSummaryStage } from "../lib/keyword-summary-stage.mjs";
import {
  processNextForecastStage,
  processNextInsightStage,
} from "../lib/sales-downstream-stage.mjs";

async function main() {
  const {
    aiServiceBaseUrl,
    internalApiSecret,
    pollIntervalMs,
    drainTimeoutMs,
  } = readKeywordWorkerConfiguration();

  const prisma = new PrismaClient();
  const shutdownController = new AbortController();
  const shutdown = () => shutdownController.abort();

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  const requestKeywordSummary = async ({
    stageId,
    retryCycle,
    attemptNumber,
    workerToken,
    inputFingerprint,
    productId,
    signal,
  }) =>
    requestInternalService({
      serviceUrl: aiServiceBaseUrl,
      secret: internalApiSecret,
      path: `/update-keyword-summary/${encodeURIComponent(productId)}`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input_fingerprint: inputFingerprint,
        stage_id: stageId,
        retry_cycle: retryCycle,
        attempt_number: attemptNumber,
        worker_token: workerToken,
      }),
      timeoutMs: 120000,
      signal,
    });

  const requestForecast = async ({
    stageId,
    uploadRunId,
    datasetId,
    ownerUserId,
    productId,
    frequency,
    inputFingerprint,
    retryCycle,
    attemptNumber,
    workerToken,
    signal,
  }) =>
    requestInternalService({
      serviceUrl: aiServiceBaseUrl,
      secret: internalApiSecret,
      path: `/forecast/v2/${encodeURIComponent(productId)}?frequency=${frequency}`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stage_context: {
          stage_id: stageId,
          upload_run_id: uploadRunId,
          dataset_id: datasetId,
          owner_user_id: ownerUserId,
          product_id: productId,
          frequency,
          input_fingerprint: inputFingerprint,
          processor_version: "sales-downstream-v1",
          retry_cycle: retryCycle,
          attempt_number: attemptNumber,
          worker_token: workerToken,
        },
      }),
      timeoutMs: 120000,
      signal,
    });

  const requestInsight = async ({
    productId,
    scope,
    productMappingId,
    signal,
  }) => {
    const payload = { frequency: "D" };
    if (scope === "MAPPED_COMBINED") {
      payload.scope = "MAPPED_COMBINED";
      payload.productMappingId = productMappingId;
    } else if (scope === "SALES_ONLY") {
      payload.scope = "SALES_ONLY";
    }
    return requestInternalService({
      serviceUrl: aiServiceBaseUrl,
      secret: internalApiSecret,
      path: `/generate-insight/${encodeURIComponent(productId)}`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 120000,
      signal,
    });
  };

  try {
    await runKeywordSummaryWorker({
      prisma,
      pollIntervalMs,
      drainTimeoutMs,
      signal: shutdownController.signal,
      stageTypes: ["KEYWORD_SUMMARY", "FORECAST", "INSIGHT"],
      requestKeywordSummary,
      processNext: async (args) => {
        const keyword = await processNextKeywordSummaryStage({
          ...args,
          requestKeywordSummary: args.requestKeywordSummary,
        });
        if (keyword.status !== "idle") return keyword;
        const forecast = await processNextForecastStage({
          ...args,
          requestForecast,
        });
        if (forecast.status !== "idle") return forecast;
        return processNextInsightStage({
          ...args,
          requestInsight,
        });
      },
    });
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
  }
}

const isDirectExecution =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((error) => {
    const code =
      error?.code ??
      error?.errorCode ??
      error?.cause?.code ??
      "KEYWORD_WORKER_START_FAILED";
    console.error(JSON.stringify({
      level: "error",
      event: "keyword_worker_entrypoint_failed",
      errorCode: String(code),
    }));
    process.exitCode = 1;
  });
}