import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  runUploadTestHook,
  UPLOAD_TEST_HOOK_SYMBOL,
} from "../../lib/upload-test-hook.mjs";
import { installMf02HttpE2EFault } from "../../lib/mf02-http-e2e-faults.mjs";

const runtimeFiles = [
  new URL("../../app/api/upload-dataset/route.ts", import.meta.url),
  new URL("../../lib/upload-batch-persistence.mjs", import.meta.url),
];

test("upload runtime does not import the E2E fault helper", () => {
  for (const url of runtimeFiles) {
    const source = readFileSync(fileURLToPath(url), "utf8");
    assert.doesNotMatch(source, /mf02-http-e2e-faults/);
  }
});

test("faults are inert unless a test explicitly installs the hook", async () => {
  await runUploadTestHook("after-batch-claim", "upload-1");

  const previous = Object.getOwnPropertyDescriptor(
    globalThis,
    UPLOAD_TEST_HOOK_SYMBOL,
  );
  const received = [];
  Object.defineProperty(globalThis, UPLOAD_TEST_HOOK_SYMBOL, {
    configurable: true,
    value: async (...args) => received.push(args),
  });

  try {
    await runUploadTestHook("before-batch-commit", "upload-2", 3, {
      batchId: "batch-1",
    });
    assert.deepEqual(received, [[
      "before-batch-commit",
      "upload-2",
      3,
      { batchId: "batch-1" },
    ]]);

    Object.defineProperty(globalThis, UPLOAD_TEST_HOOK_SYMBOL, {
      configurable: true,
      value: async () => {
        throw new Error("explicit test fault");
      },
    });
    await assert.rejects(
      runUploadTestHook("after-finalization-commit-503", "upload-2"),
      /explicit test fault/,
    );
  } finally {
    if (previous) {
      Object.defineProperty(globalThis, UPLOAD_TEST_HOOK_SYMBOL, previous);
    } else {
      delete globalThis[UPLOAD_TEST_HOOK_SYMBOL];
    }
  }
});

test("the E2E installer arms a scoped one-shot fault through the runtime seam", async () => {
  const uploadId = "00000000-0000-4000-8000-000000000001";
  installMf02HttpE2EFault("before-batch-commit", uploadId, 2);

  await runUploadTestHook("before-batch-commit", uploadId, 1);
  await assert.rejects(
    runUploadTestHook("before-batch-commit", uploadId, 2),
    /MF02_HTTP_E2E_FAULT:before-batch-commit/,
  );
  await runUploadTestHook("before-batch-commit", uploadId, 2);
});
