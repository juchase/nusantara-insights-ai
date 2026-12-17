import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const createRoute = readFileSync(new URL("../../app/api/product-mappings/route.ts", import.meta.url), "utf8");
const transitionRoute = readFileSync(new URL("../../app/api/product-mappings/[mappingId]/route.ts", import.meta.url), "utf8");

test("Product Mapping API requires an authenticated tenant for creation and transition", () => {
  assert.match(createRoute, /getServerSession\(authOptions\)/);
  assert.match(createRoute, /if \(!session\?\.user\?\.id\).*401/s);
  assert.match(createRoute, /ownerUserId: session\.user\.id/);
  assert.match(transitionRoute, /getServerSession\(authOptions\)/);
  assert.match(transitionRoute, /if \(!session\?\.user\?\.id\).*401/s);
  assert.match(transitionRoute, /ownerUserId: session\.user\.id/);
});

test("mapping creation validates REVIEW and SALES pair inside one transaction", () => {
  assert.match(createRoute, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(createRoute, /type: "REVIEW"/);
  assert.match(createRoute, /type: "SALES"/);
  assert.match(createRoute, /isEligibleProductMappingPair\(reviewProduct, salesProduct, session\.user\.id\)/);
  assert.match(createRoute, /status: "PENDING"/);
});

test("mapping validation locks mapping and both datasets before rechecking eligibility", () => {
  assert.match(transitionRoute, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(transitionRoute, /FOR UPDATE/);
  assert.match(transitionRoute, /\.sort\(\)/);
  assert.match(transitionRoute, /isEligibleProductMappingPair\(current\.reviewProduct, current\.salesProduct, session\.user\.id\)/);
  assert.match(transitionRoute, /set_config\('app\.user_id'/);
  assert.match(transitionRoute, /set_config\('app\.mapping_reason'/);
});

test("only a validated mapping with a completed SALES upload enqueues downstream stages transactionally", () => {
  assert.match(transitionRoute, /if \(status === "VALIDATED"\)/);
  assert.match(transitionRoute, /uploadRun\?\.status === "COMPLETED"/);
  assert.match(transitionRoute, /enqueueSalesDownstreamStages\(tx/);
  assert.match(transitionRoute, /productIds: \[updatedMapping\.salesProductId\]/);
  assert.match(transitionRoute, /const insightStage = stages\.find\(\(stage\) => stage\.stageType === "INSIGHT"\)/);
});
