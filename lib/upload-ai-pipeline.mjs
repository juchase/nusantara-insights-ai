/**
 * Summarizes downstream AI jobs separately from persisted Dataset row status.
 * @param {string} datasetPersistence
 * @param {Array<{productId: string, status: "success" | "error" | "queued", category?: string}>} keywordResults
 * @param {Array<{productId: string, productName: string, daily: "success" | "error" | "queued", weekly: "success" | "error" | "queued", insight: "success" | "error" | "skipped" | "queued", dailyFailure?: string, weeklyFailure?: string, insightFailure?: string}>} pipelineResults
 */
export function summarizeUploadAiPipeline(datasetPersistence, keywordResults, pipelineResults) {
  const keywordSuccess = keywordResults.filter((item) => item.status === "success").length;
  const keywordFailed = keywordResults.filter((item) => item.status === "error").length;
  const keywordQueued = keywordResults.filter((item) => item.status === "queued").length;
  const keywordStatus = keywordResults.length === 0
    ? "not_applicable"
    : keywordFailed === 0 && keywordQueued === 0
      ? "success"
      : keywordSuccess === 0 && keywordFailed === 0
        ? "queued"
        : keywordSuccess === 0 && keywordQueued === 0
          ? "failed"
          : "partial";
  const allPipelineSuccess = pipelineResults.length > 0 && pipelineResults.every(
    (item) => item.daily === "success" && item.weekly === "success" && item.insight === "success",
  );
  const anyPipelineSuccess = pipelineResults.some(
    (item) => item.daily === "success" || item.weekly === "success" || item.insight === "success",
  );
  const anyPipelineQueued = pipelineResults.some(
    (item) => item.daily === "queued" || item.weekly === "queued" || item.insight === "queued",
  );
  const pipelineStatus = pipelineResults.length === 0
    ? "not_applicable"
    : allPipelineSuccess
      ? "success"
      : anyPipelineSuccess
        ? "partial"
        : anyPipelineQueued
          ? "queued"
          : "failed";
  return {
    datasetPersistence,
    keywordPipeline: {
      status: keywordStatus,
      total: keywordResults.length,
      success: keywordSuccess,
      failed: keywordFailed,
      queued: keywordQueued,
      results: keywordResults,
    },
    aiPipeline: {
      datasetPersistence,
      status: pipelineStatus,
      total: pipelineResults.length,
      forecastDailySuccess: pipelineResults.filter((item) => item.daily === "success").length,
      forecastWeeklySuccess: pipelineResults.filter((item) => item.weekly === "success").length,
      insightSuccess: pipelineResults.filter((item) => item.insight === "success").length,
      completeSuccess: pipelineResults.filter((item) => item.daily === "success" && item.weekly === "success" && item.insight === "success").length,
      queued: pipelineResults.filter((item) => item.daily === "queued" || item.weekly === "queued" || item.insight === "queued").length,
      results: pipelineResults,
    },
  };
}
