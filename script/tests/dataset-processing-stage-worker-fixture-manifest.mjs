import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertWorkerCleanupAuthorization } from "../../lib/mf02-worker-database-preflight.mjs";
import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";

export const WORKER_INTEGRATION_CANDIDATE = MF02_INTEGRATION_TARGET;
export const WORKER_INTEGRATION_TARGET = MF02_INTEGRATION_TARGET;
export function getAuthorizedWorkerIntegrationTarget() {
  return WORKER_INTEGRATION_TARGET;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const entities = new Set(["user", "dataset", "product", "uploadRun", "stage", "attempt", "retryRequest"]);
const deleteOrder = ["retryRequest", "attempt", "stage", "uploadRun", "product", "dataset", "user"];
const verifyOrder = ["user", "dataset", "uploadRun", "product", "stage", "retryRequest", "attempt"];
const delegates = { user: "user", dataset: "dataset", uploadRun: "datasetUploadRun", product: "product", stage: "datasetProcessingStage", attempt: "datasetProcessingStageAttempt", retryRequest: "datasetProcessingStageRetryRequest" };
const selects = {
  user: { id: true, email: true },
  dataset: { id: true, ownerUserId: true, source: true },
  uploadRun: { id: true, uploadAttemptId: true, datasetId: true, ownerUserId: true },
  product: { id: true, name: true, userId: true, datasetId: true },
  stage: { id: true, taskKey: true, ownerUserId: true, triggerDatasetId: true, uploadRunId: true, subjectDatasetId: true, subjectProductId: true },
  attempt: { id: true, stageId: true, requestedByUserId: true, requestedByUserRef: true },
  retryRequest: { id: true, stageId: true, requestedByUserId: true, requestedByUserRef: true },
};
const keyOf = (entity, id) => entity + ":" + id;
const markerFor = (runId) => ({
  userEmail: "mf02-stage-worker-" + runId + "@example.invalid",
  datasetSource: "mf02-stage-worker:" + runId,
  uploadAttemptId: runId,
  productName: "MF02 stage worker fixture " + runId,
  stageTaskKey: (id) => "mf02-stage-worker:" + runId + ":" + id,
});

function appendEvent(manifest, event) {
  const line = JSON.stringify(event) + "\n";
  if (!manifest.closed && Number.isInteger(manifest.fd)) {
    appendFileSync(manifest.fd, line, { encoding: "utf8" });
    fsyncSync(manifest.fd);
    return;
  }
  const fd = openSync(manifest.path, "a");
  try { appendFileSync(fd, line, { encoding: "utf8" }); fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function workerFixtureOwnershipMarkers(manifest) {
  if (!manifest || !UUID_PATTERN.test(manifest.runId)) throw new Error("WORKER_FIXTURE_RUN_ID_INVALID");
  return markerFor(manifest.runId);
}

function emptyIds() { return { user: [], dataset: [], product: [], uploadRun: [], stage: [], attempt: [], retryRequest: [] }; }

export function createWorkerFixtureManifest({ baseDirectory = join(tmpdir(), "nusantara-mf02-worker-fixtures") } = {}) {
  mkdirSync(baseDirectory, { recursive: true });
  const runId = randomUUID();
  const path = join(baseDirectory, "worker-" + runId + ".jsonl");
  const fd = openSync(path, "wx", 0o600);
  const manifest = { runId, path, fd, ids: emptyIds(), fixtures: new Map(), target: WORKER_INTEGRATION_CANDIDATE, closed: false, cleanupComplete: false };
  appendEvent(manifest, { event: "run", version: 2, runId, processId: process.pid, createdAt: new Date().toISOString(), target: WORKER_INTEGRATION_CANDIDATE });
  return manifest;
}

export function registerWorkerFixture(manifest, entity, id) {
  if (!manifest || manifest.closed) throw new Error("WORKER_FIXTURE_MANIFEST_NOT_OPEN");
  if (!entities.has(entity)) throw new Error("WORKER_FIXTURE_ENTITY_INVALID:" + entity);
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) throw new Error("WORKER_FIXTURE_ID_INVALID:" + entity);
  const key = keyOf(entity, id);
  if (manifest.fixtures.has(key)) return manifest.fixtures.get(key);
  appendEvent(manifest, { event: "fixture_state", entity, id, state: "PREPARED" });
  const fixture = { entity, id, state: "PREPARED", cleanupOutcome: null };
  manifest.fixtures.set(key, fixture);
  manifest.ids[entity].push(id);
  return fixture;
}

export function markWorkerFixtureCreated(manifest, entity, id) {
  const fixture = manifest?.fixtures?.get(keyOf(entity, id));
  if (!fixture) throw new Error("WORKER_FIXTURE_MUST_BE_PREPARED_BEFORE_INSERT");
  if (manifest.closed) throw new Error("WORKER_FIXTURE_MANIFEST_NOT_OPEN");
  if (fixture.state === "CREATED") return fixture;
  if (fixture.state !== "PREPARED") throw new Error("WORKER_FIXTURE_STATE_TRANSITION_INVALID");
  appendEvent(manifest, { event: "fixture_state", entity, id, state: "CREATED" });
  fixture.state = "CREATED";
  return fixture;
}

function markFixtureCleaned(manifest, entity, id, outcome) {
  const fixture = manifest.fixtures.get(keyOf(entity, id));
  if (!fixture) throw new Error("WORKER_FIXTURE_STATE_TRANSITION_INVALID");
  if (fixture.state === "CLEANED") return;
  appendEvent(manifest, { event: "fixture_state", entity, id, state: "CLEANED", outcome });
  fixture.state = "CLEANED";
  fixture.cleanupOutcome = outcome;
}

export function markWorkerFixtureManifestCleaned(manifest) {
  if (!manifest || manifest.closed) throw new Error("WORKER_FIXTURE_MANIFEST_NOT_OPEN");
  if ([...manifest.fixtures.values()].some((fixture) => fixture.state !== "CLEANED")) throw new Error("WORKER_FIXTURES_REMAIN_UNVERIFIED_OR_UNCLEANED");
  appendEvent(manifest, { event: "cleanup_complete", runId: manifest.runId, completedAt: new Date().toISOString() });
  manifest.cleanupComplete = true;
}

export function appendWorkerFixtureCleanupComplete(path, runId) {
  const manifest = readWorkerFixtureManifest(path);
  if (manifest.runId !== runId || [...manifest.fixtures.values()].some((fixture) => fixture.state !== "CLEANED")) {
    throw new Error("WORKER_FIXTURE_CLEANUP_INCOMPLETE");
  }
  const fd = openSync(path, "a");
  try { appendFileSync(fd, JSON.stringify({ event: "cleanup_complete", runId, completedAt: new Date().toISOString() }) + "\n", { encoding: "utf8" }); fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function closeWorkerFixtureManifest(manifest) {
  if (!manifest || manifest.closed) return;
  closeSync(manifest.fd);
  manifest.closed = true;
}

export function readWorkerFixtureManifest(path) {
  if (typeof path !== "string" || !path) throw new Error("WORKER_FIXTURE_MANIFEST_PATH_REQUIRED");
  if (!existsSync(path)) throw new Error("WORKER_FIXTURE_MANIFEST_NOT_FOUND");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("WORKER_FIXTURE_MANIFEST_MUST_BE_A_REGULAR_FILE");
  const content = readFileSync(path, "utf8");
  const lines = content.split("\n");
  const events = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i]) continue;
    try { events.push(JSON.parse(lines[i])); }
    catch { if (i === lines.length - 1 && !content.endsWith("\n")) break; throw new Error("WORKER_FIXTURE_MANIFEST_INVALID_JSON"); }
  }
  const [header, ...rest] = events;
  if (header?.event !== "run" || header.version !== 2 || !UUID_PATTERN.test(header.runId)
      || JSON.stringify(header.target) !== JSON.stringify(WORKER_INTEGRATION_CANDIDATE)) throw new Error("WORKER_FIXTURE_MANIFEST_HEADER_INVALID");
  const ids = emptyIds();
  const fixtures = new Map();
  const cleanupResults = [];
  let cleanupComplete = false;
  for (const event of rest) {
    if (event.event === "fixture_state") {
      if (!entities.has(event.entity) || !UUID_PATTERN.test(event.id)) throw new Error("WORKER_FIXTURE_MANIFEST_ENTRY_INVALID");
      const key = keyOf(event.entity, event.id);
      const current = fixtures.get(key);
      if (event.state === "PREPARED") {
        if (current) throw new Error("WORKER_FIXTURE_MANIFEST_STATE_TRANSITION_INVALID");
        fixtures.set(key, { entity: event.entity, id: event.id, state: "PREPARED", cleanupOutcome: null });
        ids[event.entity].push(event.id);
      } else if (event.state === "CREATED") {
        if (!current || current.state !== "PREPARED") throw new Error("WORKER_FIXTURE_MANIFEST_STATE_TRANSITION_INVALID");
        current.state = "CREATED";
      } else if (event.state === "CLEANED") {
        if (!current || !["PREPARED", "CREATED"].includes(current.state) || !["deleted", "already_absent"].includes(event.outcome)) throw new Error("WORKER_FIXTURE_MANIFEST_STATE_TRANSITION_INVALID");
        current.state = "CLEANED";
        current.cleanupOutcome = event.outcome;
      } else throw new Error("WORKER_FIXTURE_MANIFEST_STATE_INVALID");
    } else if (event.event === "cleanup_result") {
      if (!entities.has(event.entity) || !UUID_PATTERN.test(event.id) || !fixtures.has(keyOf(event.entity, event.id))
          || !["deleted", "already_absent", "ownership_mismatch", "error"].includes(event.outcome)) throw new Error("WORKER_FIXTURE_CLEANUP_RESULT_INVALID");
      cleanupResults.push(event);
    } else if (event.event === "cleanup_complete" && event.runId === header.runId) {
      if ([...fixtures.values()].some((fixture) => fixture.state !== "CLEANED")) throw new Error("WORKER_FIXTURE_CLEANUP_COMPLETE_WITH_REMAINDERS");
      cleanupComplete = true;
    } else throw new Error("WORKER_FIXTURE_MANIFEST_ENTRY_INVALID");
  }
  return { runId: header.runId, path, fd: null, closed: true, ids, fixtures, cleanupResults, cleanupComplete, target: header.target };
}

function fixtureRoots(manifest) {
  const ids = manifest.ids;
  if (ids.user.length !== 1 || ids.dataset.length !== 1 || ids.product.length !== 1 || ids.uploadRun.length !== 1) throw new Error("WORKER_FIXTURE_ROOT_CARDINALITY_INVALID");
  return { userId: ids.user[0], datasetId: ids.dataset[0], productId: ids.product[0], uploadRunId: ids.uploadRun[0] };
}

function ownsRow(entity, row, id, roots, markers, ownedStageIds) {
  if (!row) return false;
  if (entity === "user") return row.email === markers.userEmail;
  if (entity === "dataset") return row.ownerUserId === roots.userId && row.source === markers.datasetSource;
  if (entity === "uploadRun") return row.ownerUserId === roots.userId && row.datasetId === roots.datasetId && row.uploadAttemptId === markers.uploadAttemptId;
  if (entity === "product") return row.userId === roots.userId && row.datasetId === roots.datasetId && row.name === markers.productName;
  if (entity === "stage") return row.taskKey === markers.stageTaskKey(id) && row.ownerUserId === roots.userId
    && row.triggerDatasetId === roots.datasetId && row.uploadRunId === roots.uploadRunId
    && row.subjectDatasetId === roots.datasetId && row.subjectProductId === roots.productId;
  if (entity === "retryRequest") return ownedStageIds.has(row.stageId) && row.requestedByUserId === roots.userId
    && (row.requestedByUserRef === null || row.requestedByUserRef === roots.userId);
  if (entity === "attempt") return ownedStageIds.has(row.stageId)
    && (row.requestedByUserId === null || row.requestedByUserId === roots.userId)
    && (row.requestedByUserRef === null || row.requestedByUserRef === roots.userId);
  return false;
}

function whereFor(entity, row, id, roots, markers) {
  if (entity === "user") return { id, email: markers.userEmail };
  if (entity === "dataset") return { id, ownerUserId: roots.userId, source: markers.datasetSource };
  if (entity === "uploadRun") return { id, ownerUserId: roots.userId, datasetId: roots.datasetId, uploadAttemptId: markers.uploadAttemptId };
  if (entity === "product") return { id, userId: roots.userId, datasetId: roots.datasetId, name: markers.productName };
  if (entity === "stage") return { id, taskKey: markers.stageTaskKey(id), ownerUserId: roots.userId, triggerDatasetId: roots.datasetId, uploadRunId: roots.uploadRunId, subjectDatasetId: roots.datasetId, subjectProductId: roots.productId };
  if (entity === "attempt") return { id, stageId: row.stageId, requestedByUserId: row.requestedByUserId, requestedByUserRef: row.requestedByUserRef };
  if (entity === "retryRequest") return { id, stageId: row.stageId, requestedByUserId: roots.userId, requestedByUserRef: row.requestedByUserRef };
  throw new Error("WORKER_FIXTURE_ENTITY_INVALID");
}

function cleanupIssue(manifest, entity, id, outcome, code) {
  appendEvent(manifest, { event: "cleanup_result", entity, id, outcome, code });
}

export async function cleanupWorkerFixtureRows(prisma, manifest, cleanupAuthorization) {
  assertWorkerCleanupAuthorization(cleanupAuthorization, prisma, manifest?.target);
  const authorizedTarget = getAuthorizedWorkerIntegrationTarget();
  if (!manifest?.runId || !(manifest.fixtures instanceof Map)) throw new Error("WORKER_FIXTURE_MANIFEST_REQUIRED");
  if (JSON.stringify(manifest.target) !== JSON.stringify(authorizedTarget)) throw new Error("WORKER_FIXTURE_TARGET_MISMATCH");
  if (manifest.cleanupComplete) throw new Error("WORKER_FIXTURE_MANIFEST_ALREADY_CLEANED");
  const roots = fixtureRoots(manifest);
  const markers = markerFor(manifest.runId);
  const fixtures = deleteOrder.flatMap((entity) => manifest.ids[entity].map((id) => manifest.fixtures.get(keyOf(entity, id))));
  if (fixtures.some((fixture) => !fixture)) throw new Error("WORKER_FIXTURE_MANIFEST_STATE_MISSING");
  const alreadyCleaned = new Set(fixtures.filter((fixture) => fixture.state === "CLEANED").map((fixture) => keyOf(fixture.entity, fixture.id)));
  const pending = fixtures.filter((fixture) => !alreadyCleaned.has(keyOf(fixture.entity, fixture.id)));
  const statuses = new Map();
  const ownedStageIds = new Set();
  const rows = new Map();
  let mismatchKeys = new Set();

  try {
    await prisma.$transaction(async (tx) => {
      // Verify all fixture rows before the first DELETE. PREPARED is never deletion authority.
      for (const entity of verifyOrder) {
        for (const id of manifest.ids[entity]) {
          const fixture = manifest.fixtures.get(keyOf(entity, id));
          const row = await tx[delegates[entity]].findUnique({ where: { id }, select: selects[entity] });
          if (!row) { statuses.set(keyOf(entity, id), "already_absent"); continue; }
          if (fixture.state === "CLEANED") {
            mismatchKeys.add(keyOf(entity, id));
            statuses.set(keyOf(entity, id), "ownership_mismatch");
            continue;
          }
          if (!ownsRow(entity, row, id, roots, markers, ownedStageIds)) {
            mismatchKeys.add(keyOf(entity, id));
            statuses.set(keyOf(entity, id), "ownership_mismatch");
            continue;
          }
          if (entity === "stage") ownedStageIds.add(id);
          rows.set(keyOf(entity, id), row);
        }
      }
      if (mismatchKeys.size) {
        const error = new Error("WORKER_FIXTURE_OWNERSHIP_MISMATCH");
        error.fixtureMismatches = [...mismatchKeys];
        throw error;
      }

      // Child-before-parent deletes share one transaction; rollback prevents partial DB cleanup.
      for (const fixture of pending) {
        const key = keyOf(fixture.entity, fixture.id);
        if (statuses.get(key) === "already_absent") continue;
        const row = rows.get(key);
        const deleted = await tx[delegates[fixture.entity]].deleteMany({ where: whereFor(fixture.entity, row, fixture.id, roots, markers) });
        if (deleted.count === 1) { statuses.set(key, "deleted"); continue; }
        if (deleted.count !== 0) throw new Error("WORKER_FIXTURE_DELETE_COUNT_INVALID");
        const after = await tx[delegates[fixture.entity]].findUnique({ where: { id: fixture.id }, select: selects[fixture.entity] });
        if (!after) { statuses.set(key, "already_absent"); continue; }
        if (!ownsRow(fixture.entity, after, fixture.id, roots, markers, ownedStageIds)) {
          mismatchKeys.add(key);
          const error = new Error("WORKER_FIXTURE_OWNERSHIP_MISMATCH_DURING_DELETE");
          error.fixtureMismatches = [...mismatchKeys];
          throw error;
        }
        throw new Error("WORKER_FIXTURE_DELETE_NOT_CONFIRMED");
      }
    });
  } catch (error) {
    mismatchKeys = new Set(error.fixtureMismatches ?? mismatchKeys);
    const fixturesResult = fixtures.map((fixture) => {
      const key = keyOf(fixture.entity, fixture.id);
      if (mismatchKeys.has(key)) return { entity: fixture.entity, id: fixture.id, status: "ownership_mismatch", code: "OWNERSHIP_MISMATCH" };
      if (alreadyCleaned.has(key) || statuses.get(key) === "already_absent") return { entity: fixture.entity, id: fixture.id, status: "already_absent" };
      return { entity: fixture.entity, id: fixture.id, status: "error", code: "TRANSACTION_ROLLED_BACK" };
    });
    for (const result of fixturesResult) cleanupIssue(manifest, result.entity, result.id, result.status, result.code ?? null);
    return { complete: false, fixtures: fixturesResult };
  }

  const fixturesResult = [];
  for (const fixture of fixtures) {
    const key = keyOf(fixture.entity, fixture.id);
    if (alreadyCleaned.has(key)) {
      fixturesResult.push({ entity: fixture.entity, id: fixture.id, status: "already_absent" });
      continue;
    }
    const status = statuses.get(key) ?? "error";
    if (status !== "deleted" && status !== "already_absent") throw new Error("WORKER_FIXTURE_CLEANUP_STATUS_UNCONFIRMED");
    markFixtureCleaned(manifest, fixture.entity, fixture.id, status);
    fixturesResult.push({ entity: fixture.entity, id: fixture.id, status });
  }
  return { complete: true, fixtures: fixturesResult };
}
