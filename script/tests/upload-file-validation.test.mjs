import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isUploadedFile } from "../../lib/upload-file-validation.mjs";

const uploadRouteSource = readFileSync(
  fileURLToPath(
    new URL("../../app/api/upload-dataset/route.ts", import.meta.url),
  ),
  "utf8",
);

test("missing FormData file is rejected", () => {
  assert.equal(isUploadedFile(null), false);
});

test("string FormData value is rejected as a file", () => {
  assert.equal(isUploadedFile("not-a-file.csv"), false);
});

test("a runtime File value is accepted", () => {
  const file = new File(["header\nvalue"], "fixture.csv", {
    type: "text/csv",
  });
  assert.equal(isUploadedFile(file), true);
});

test("invalid file values retain the existing 400 API response", () => {
  const validationStart = uploadRouteSource.indexOf(
    "if (!isUploadedFile(fileValue))",
  );
  const validationEnd = uploadRouteSource.indexOf(
    "const file = fileValue;",
    validationStart,
  );
  assert.notEqual(validationStart, -1);
  assert.notEqual(validationEnd, -1);
  const validationBlock = uploadRouteSource.slice(
    validationStart,
    validationEnd,
  );
  assert.match(validationBlock, /error: "No file uploaded"/);
  assert.match(validationBlock, /status: 400/);
});
