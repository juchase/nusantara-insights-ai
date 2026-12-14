import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";
import { requestInternalService } from "../lib/internal-api-client.mjs";
import {
  readKeywordWorkerConfiguration,
  runKeywordSummaryWorker,
} from "../lib/keyword-summary-worker-runtime.mjs";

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

  try {
    await runKeywordSummaryWorker({
      prisma,
      pollIntervalMs,
      drainTimeoutMs,
      signal: shutdownController.signal,
      requestKeywordSummary: async ({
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
        }),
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