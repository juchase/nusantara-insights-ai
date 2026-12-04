export const UPLOAD_STALE_AFTER_MS = 5 * 60 * 1000;

export function isUploadOutcomeUnknown(dataset, now = Date.now()) {
  if (!dataset || dataset.status !== "PROCESSING") return false;
  const updatedAt = new Date(dataset.updatedAt).getTime();
  return !Number.isFinite(updatedAt) || now - updatedAt >= UPLOAD_STALE_AFTER_MS;
}

export function effectiveUploadStatus(dataset, now = Date.now()) {
  return isUploadOutcomeUnknown(dataset, now) ? "UNKNOWN" : dataset?.status;
}

export function classifyExistingUpload(existing, { type, checksum, now = Date.now() }) {
  if (!existing) return "not_found";
  if (existing.type !== type || existing.checksum !== checksum) return "conflict";
  if (isUploadOutcomeUnknown(existing, now)) return "unknown";
  return existing.status === "PROCESSING" ? "processing" : "existing";
}

/** @returns {{ status: "PROCESSED" | "PARTIAL" | "FAILED", rowsAccepted: number, rowsRejected: number }} */
export function buildUploadFinalization({ accepted, total, failedUnexpectedly = false }) {
  const rowsAccepted = Math.max(0, Math.min(accepted, total));
  const rowsRejected = Math.max(0, total - rowsAccepted);
  const status = failedUnexpectedly
    ? (rowsAccepted > 0 ? "PARTIAL" : "FAILED")
    : (rowsRejected > 0 ? "PARTIAL" : "PROCESSED");
  return { status, rowsAccepted, rowsRejected };
}

export async function runOptionalUploadAction(action) {
  try {
    await action();
    return true;
  } catch {
    return false;
  }
}
