import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { uploadTotalsReconcile } from "../../lib/upload-batch-ledger.mjs";

const uploadRouteSource = readFileSync(
  fileURLToPath(
    new URL("../../app/api/upload-dataset/route.ts", import.meta.url),
  ),
  "utf8",
);
const routeAst = ts.createSourceFile(
  "route.ts",
  uploadRouteSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

function findNodes(root, predicate) {
  const matches = [];
  const visit = (node) => {
    if (predicate(node)) matches.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return matches;
}

function findUploadBatchLoop() {
  return findNodes(
    routeAst,
    (node) =>
      ts.isForOfStatement(node) && node.expression.getText(routeAst) === "batchPlan",
  )[0];
}

function findClaimFailureGuard(batchLoop) {
  return findNodes(
    batchLoop.statement,
    (node) =>
      ts.isIfStatement(node) &&
      ts.isPrefixUnaryExpression(node.expression) &&
      node.expression.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isIdentifier(node.expression.operand) &&
      node.expression.operand.text === "claimed",
  )[0];
}

function containsNode(root, predicate) {
  return findNodes(root, predicate).length > 0;
}

test("a successful batch claim continues the ordered batchPlan loop", () => {
  const batchLoop = findUploadBatchLoop();
  assert.ok(batchLoop, "route processes batchPlan in order");

  const loopText = batchLoop.statement.getText(routeAst);
  assert.match(loopText, /claimUploadBatch\(prisma/);
  const failureGuard = findClaimFailureGuard(batchLoop);
  assert.ok(failureGuard, "claim result is checked before processing");
  assert.ok(ts.isBreakStatement(failureGuard.thenStatement));

  const siblingStatements = batchLoop.statement.statements;
  const guardIndex = siblingStatements.indexOf(failureGuard);
  assert.ok(guardIndex >= 0);
  assert.match(siblingStatements[guardIndex + 1].getText(routeAst), /claimedAnyBatch = true/);
  assert.match(loopText, /commitClaimedUploadBatch\(/);
});

test("a failed first claim stops the worker before a later batch claim", () => {
  const batchLoop = findUploadBatchLoop();
  const failureGuard = findClaimFailureGuard(batchLoop);

  assert.ok(failureGuard);
  assert.ok(
    ts.isBreakStatement(failureGuard.thenStatement),
    "failed claim exits the batchPlan loop instead of continuing to batch 1",
  );
  assert.doesNotMatch(failureGuard.thenStatement.getText(routeAst), /continue/);
});

test("an incomplete UploadRun cannot pass reconciliation or reach finalization", () => {
  const run = {
    expectedBatchCount: 2,
    expectedRecordCount: 51,
    preRejectedCount: 0,
  };
  const batches = [
    {
      batchNumber: 0,
      recordCount: 50,
      acceptedCount: 50,
      rejectedCount: 0,
      status: "COMPLETED",
    },
    {
      batchNumber: 1,
      recordCount: 1,
      acceptedCount: 0,
      rejectedCount: 0,
      status: "PENDING",
    },
  ];
  assert.equal(uploadTotalsReconcile(run, batches), false);

  const mismatchGuard = findNodes(
    routeAst,
    (node) =>
      ts.isIfStatement(node) &&
      ts.isPrefixUnaryExpression(node.expression) &&
      node.expression.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isIdentifier(node.expression.operand) &&
      node.expression.operand.text === "totalsMatch",
  ).find((node) => containsNode(node.thenStatement, ts.isReturnStatement));
  const finalizationDeclaration = findNodes(
    routeAst,
    (node) =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "finalizedDataset",
  )[0];

  assert.ok(mismatchGuard, "mismatch returns the incomplete response");
  assert.ok(
    containsNode(mismatchGuard.thenStatement, (node) =>
      ts.isNumericLiteral(node) && node.text === "202",
    ),
  );
  assert.ok(finalizationDeclaration);
  assert.ok(mismatchGuard.end < finalizationDeclaration.pos);
});

test("normal multi-batch processing remains sequential after a successful claim", () => {
  const batchLoop = findUploadBatchLoop();
  const failureGuard = findClaimFailureGuard(batchLoop);
  const loopText = batchLoop.statement.getText(routeAst);

  assert.ok(batchLoop);
  assert.ok(failureGuard);
  assert.match(batchLoop.expression.getText(routeAst), /batchPlan/);
  assert.match(loopText, /if \(!claimed\) break/);
  assert.match(loopText, /commitClaimedUploadBatch\(/);
  assert.match(loopText, /batchFailure = \{/);
});
