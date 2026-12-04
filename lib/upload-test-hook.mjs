export const UPLOAD_TEST_HOOK_SYMBOL = Symbol.for(
  "nusantarainsights.mf02.upload.test-hook",
);

export async function runUploadTestHook(
  point,
  uploadId,
  batchNumber = undefined,
  context = undefined,
) {
  const hook = globalThis[UPLOAD_TEST_HOOK_SYMBOL];

  if (typeof hook === "function") {
    await hook(point, uploadId, batchNumber, context);
  }
}
