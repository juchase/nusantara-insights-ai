import { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";
import { createPrismaPreflightAdapter, verifyWorkerDatabasePreflight } from "../../lib/mf02-worker-database-preflight.mjs";
import {
  appendWorkerFixtureCleanupComplete,
  cleanupWorkerFixtureRows,
  readWorkerFixtureManifest,
  getAuthorizedWorkerIntegrationTarget,
} from "./dataset-processing-stage-worker-fixture-manifest.mjs";

function parseAuthorizedDatabaseUrl(value, approvedTarget) {
  if (!value) throw new Error("DATABASE_URL is required; no database was contacted");
  let url;
  try { url = new URL(value); }
  catch { throw new Error("DATABASE_URL is invalid; no database was contacted"); }
  const target = {
    host: url.hostname,
    port: Number(url.port),
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
    role: decodeURIComponent(url.username),
    schema: url.searchParams.get("schema") ?? "public",
  };
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error("DATABASE_URL must use PostgreSQL; no database was contacted");
  }
  if (target.host !== approvedTarget.host
      || target.port !== approvedTarget.port
      || target.database !== approvedTarget.database
      || target.role !== approvedTarget.role
      || target.schema !== approvedTarget.schema) {
    throw new Error("DATABASE_URL does not identify the approved disposable target; no database was contacted");
  }
  return value;
}

async function main() {
  const manifestPath = process.argv[2];
  if (!manifestPath || manifestPath === "--help") {
    console.log([
      "Usage (PowerShell):",
      '  Get-Content -LiteralPath "<manifest-path>"',
      '  node script/tests/cleanup-dataset-processing-stage-worker-fixtures.mjs "<manifest-path>"',
      "",
      "The manifest is JSONL: one run header followed by fixture records containing entity and UUID.",
      "The disposable target is disabled until provisioning review explicitly enables its allowlist.",
      "Cleanup verifies run ownership markers and parent relationships before any fixture-specific DELETE.",
      "The manifest is retained as an audit record; incomplete cleanup must be investigated, not broadened.",
    ].join("\n"));
    if (!manifestPath) process.exitCode = 2;
    return;
  }

  const manifest = readWorkerFixtureManifest(manifestPath);
  if (manifest.cleanupComplete) throw new Error("Manifest is already marked cleanup_complete");
  const target = getAuthorizedWorkerIntegrationTarget();
  const databaseUrl = parseAuthorizedDatabaseUrl(process.env.DATABASE_URL, target);
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    const rows = await prisma.$queryRaw`SELECT current_database() AS "database", current_user AS "role", host(inet_server_addr()) AS "serverAddress", inet_server_port() AS "port", current_schema() AS "schema", current_setting('server_version_num')::integer AS "serverVersionNum"`;
    const identity = rows[0];
    if (rows.length !== 1
        || identity.database !== target.database
        || identity.role !== target.role
        || identity.serverAddress !== target.host
        || identity.port !== target.port
        || identity.schema !== target.schema
        || identity.serverVersionNum !== target.serverVersionNum) {
      throw new Error("Connected PostgreSQL identity does not match the approved disposable target; no fixture cleanup was run");
    }

    const preflight = await verifyWorkerDatabasePreflight(createPrismaPreflightAdapter(prisma), target);
    const result = await cleanupWorkerFixtureRows(prisma, manifest, preflight.cleanupAuthorization);
    if (!result.complete) throw new Error("Fixture cleanup incomplete; manifest retained for investigation");
    appendWorkerFixtureCleanupComplete(manifest.path, manifest.runId);
    console.log(`Fixture cleanup completed for run ${manifest.runId}. Outcomes: ${JSON.stringify(result.fixtures)}`);
  } finally {
    await prisma.$disconnect();
  }
}

const isMainModule = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  main().catch((error) => {
    const safeMessage = typeof error?.message === "string" && !/postgres(?:ql)?:\/\/|password|secret/i.test(error.message)
      ? error.message
      : "Fixture cleanup failed; inspect the manifest and database identity without exposing credentials";
    console.error(safeMessage);
    process.exitCode = 1;
  });
}
