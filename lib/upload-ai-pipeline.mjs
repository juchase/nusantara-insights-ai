/**
 * Summarizes downstream AI jobs separately from persisted Dataset row status.
 * @param {string} datasetPersistence
 * @param {Array<{productId: string, status: "success" | "error", category?: string}>} keywordResults
 * @param {Array<{productId: string, productName: string, daily: "success" | "error", weekly: "success" | "error", insight: "success" | "error" | "skipped", dailyFailure?: string, weeklyFailure?: string, insightFailure?: string}>} pipelineResults
 */
export function summarizeUploadAiPipeline(datasetPersistence, keywordResults, pipelineResults) {
  const keywordSuccess = keywordResults.filter((item) => item.status === "success").length;
  const keywordFailed = keywordResults.length - keywordSuccess;
  return {
    datasetPersistence,
    keywordPipeline: {
      status: keywordResults.length === 0 ? "not_applicable" : keywordFailed === 0 ? "success" : keywordSuccess === 0 ? "failed" : "partial",
      total: keywordResults.length,
      success: keywordSuccess,
      failed: keywordFailed,
      results: keywordResults,
    },
    aiPipeline: {
      datasetPersistence,
      status: pipelineResults.length === 0 ? "not_applicable" : pipelineResults.every((item) => item.daily === "success" && item.weekly === "success" && item.insight === "success") ? "success" : pipelineResults.some((item) => item.daily === "success" || item.weekly === "success" || item.insight === "success") ? "partial" : "failed",
      total: pipelineResults.length,
      forecastDailySuccess: pipelineResults.filter((item) => item.daily === "success").length,
      forecastWeeklySuccess: pipelineResults.filter((item) => item.weekly === "success").length,
      insightSuccess: pipelineResults.filter((item) => item.insight === "success").length,
      completeSuccess: pipelineResults.filter((item) => item.daily === "success" && item.weekly === "success" && item.insight === "success").length,
      results: pipelineResults,
    },
  };
}
