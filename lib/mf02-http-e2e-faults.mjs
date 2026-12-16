import { UPLOAD_TEST_HOOK_SYMBOL } from "./upload-test-hook.mjs";

const FAULT_REGISTRY = UPLOAD_TEST_HOOK_SYMBOL;

export const MF02_HTTP_E2E_FAULT_POINTS = Object.freeze([
  "after-batch-claim",
  "before-batch-commit",
  "before-batch-commit-ownership-check",
  "after-finalization-commit-503",
]);

/** @param {string | undefined} configuredPoint @param {string | undefined} targetUploadId @param {number | undefined} targetBatchNumber @param {{onMatch?: (context: any) => Promise<void>} | undefined} options */
export function installMf02HttpE2EFault(
  configuredPoint,
  targetUploadId,
  targetBatchNumber = undefined,
  options = undefined,
) {
  if (!configuredPoint) return;
  if (!MF02_HTTP_E2E_FAULT_POINTS.includes(configuredPoint)) {
    throw new Error("Invalid MF-02 HTTP E2E fault point");
  }
  if (
    typeof targetUploadId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      targetUploadId,
    )
  ) {
    throw new Error(
      "A valid MF02_HTTP_E2E_FAULT_UPLOAD_ID is required for fault injection",
    );
  }
  if (
    targetBatchNumber !== undefined &&
    (!Number.isSafeInteger(targetBatchNumber) || targetBatchNumber < 0)
  ) {
    throw new Error(
      "MF02_HTTP_E2E_FAULT_BATCH_NUMBER must be a non-negative integer",
    );
  }

  let consumed = false;
  Object.defineProperty(globalThis, FAULT_REGISTRY, {
    configurable: false,
    enumerable: false,
    writable: false,
    value: async (point, uploadId, batchNumber, context) => {
      if (
        !consumed &&
        point === configuredPoint &&
        uploadId === targetUploadId &&
        (targetBatchNumber === undefined || batchNumber === targetBatchNumber)
      ) {
        consumed = true;
        if (options?.onMatch) {
          await options.onMatch(context);
          return;
        }
        throw new Error(`MF02_HTTP_E2E_FAULT:${configuredPoint}`);
      }
    },
  });
}
