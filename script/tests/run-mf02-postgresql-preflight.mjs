import { pathToFileURL } from "node:url";
import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";
import { createPrismaPreflightAdapter, verifyWorkerDatabasePreflight } from "../../lib/mf02-worker-database-preflight.mjs";
import { getAuthorizedWorkerIntegrationTarget } from "./dataset-processing-stage-worker-fixture-manifest.mjs";

// The validation plan requires both Prisma clients used by the integration
// suites to pass the same checks before any fixture DML. Keep this fixed: the
// entrypoint must not offer a way to weaken the gate to a single client.
const PREFLIGHT_CLIENT_COUNT = 2;
const TARGET_OVERRIDE_PARAMETERS = new Set([
  "host", "hostaddr", "port", "dbname", "database", "user", "username", "password",
]);

function noGo(message) {
  const error = new Error(message);
  error.name = "Mf02PreflightNoGo";
  throw error;
}

function validateTarget(target) {
  if (!target || typeof target !== "object") noGo("authorized target is unavailable");
  for (const key of ["host", "database", "role", "schema"]) {
    if (typeof target[key] !== "string" || !target[key]) noGo(`authorized target ${key} is required`);
  }
  if (target.host !== MF02_INTEGRATION_TARGET.host || target.serverAddress !== MF02_INTEGRATION_TARGET.serverAddress
      || target.port !== MF02_INTEGRATION_TARGET.port
      || target.database !== MF02_INTEGRATION_TARGET.database || target.role !== MF02_INTEGRATION_TARGET.role
      || target.schema !== MF02_INTEGRATION_TARGET.schema || target.serverVersionNum !== MF02_INTEGRATION_TARGET.serverVersionNum
      || target.migrationRole !== MF02_INTEGRATION_TARGET.migrationRole
      || target.lockFunctionOwner !== MF02_INTEGRATION_TARGET.lockFunctionOwner
      || target.lockFunction !== MF02_INTEGRATION_TARGET.lockFunction
      || !Array.isArray(target.allowedDatabaseOwners)
      || target.allowedDatabaseOwners.length !== MF02_INTEGRATION_TARGET.allowedDatabaseOwners.length
      || !MF02_INTEGRATION_TARGET.allowedDatabaseOwners.every((owner) => target.allowedDatabaseOwners.includes(owner))
      || !Array.isArray(target.allowedObjectOwners)
      || target.allowedObjectOwners.length !== MF02_INTEGRATION_TARGET.allowedObjectOwners.length
      || !MF02_INTEGRATION_TARGET.allowedObjectOwners.every((owner) => target.allowedObjectOwners.includes(owner))
      || target.allowedDatabaseOwners.includes(target.role)
      || target.allowedDatabaseOwners.includes(target.migrationRole)
      || target.allowedObjectOwners.includes(target.role)
      || target.allowedObjectOwners.includes(target.lockFunctionOwner)
      || !target.allowedObjectOwners.includes(target.migrationRole)) noGo("authorized target contract is invalid");
}

function decodeUrlComponent(value) {
  try { return decodeURIComponent(value); }
  catch { return noGo("DATABASE_URL is invalid"); }
}

function validateDatabaseUrl(value, target) {
  if (typeof value !== "string" || !value) noGo("DATABASE_URL is required after target authorization");
  let url;
  try { url = new URL(value); } catch { noGo("DATABASE_URL is invalid"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) noGo("DATABASE_URL must use PostgreSQL");
  if (url.searchParams.getAll("schema").length > 1) noGo("DATABASE_URL has an ambiguous schema parameter");
  // A query parameter must not silently retarget the connection that the URL
  // authority already validated. No fallback target is permitted.
  for (const parameter of url.searchParams.keys()) {
    if (TARGET_OVERRIDE_PARAMETERS.has(parameter.toLowerCase())) {
      noGo("DATABASE_URL contains a target override parameter");
    }
  }
  if (url.hostname !== target.host
      || Number(url.port || 5432) !== target.port
      || decodeUrlComponent(url.pathname.slice(1)) !== target.database
      || decodeUrlComponent(url.username) !== target.role
      || (url.searchParams.get("schema") || "public") !== target.schema) {
    noGo("DATABASE_URL does not match the authorized target");
  }
}

/**
 * Runs identity/catalog verification only, on both Prisma clients used by the
 * integration suites. The target getter is the same fail-closed allowlist; a
 * caller cannot pass a target directly or fall back to DATABASE_URL without
 * that authorization. No manifest, fixture DML, worker, migration, seed, or
 * cleanup code is reachable from here.
 */
export async function runMf02PostgresqlPreflight({
  getTarget = getAuthorizedWorkerIntegrationTarget,
  databaseUrl,
  createClient,
  verify = verifyWorkerDatabasePreflight,
  write = () => {},
} = {}) {
  const clients = [];
  try {
    const target = getTarget();
    validateTarget(target);
    // Read the environment only after the allowlist has authorized a target.
    const resolvedDatabaseUrl = databaseUrl === undefined ? process.env.DATABASE_URL : databaseUrl;
    validateDatabaseUrl(resolvedDatabaseUrl, target);
    if (typeof createClient !== "function") noGo("Prisma client factory is unavailable");
    for (let index = 0; index < PREFLIGHT_CLIENT_COUNT; index += 1) {
      clients.push(await createClient(resolvedDatabaseUrl));
    }
    const results = [];
    for (const client of clients) {
      const result = await verify(createPrismaPreflightAdapter(client), target);
      if (!result || result.status !== "PASS") noGo("identity/catalog preflight did not report PASS");
      results.push(result);
    }
    write(`PASS: MF-02 PostgreSQL preflight passed for ${results.length} read-only client(s) at ${target.host}:${target.port} (database=${target.database}, role=${target.role}, schema=${target.schema}, server_version_num=${target.serverVersionNum}). No fixtures, worker, migration, or cleanup ran.`);
    return Object.freeze({ exitCode: 0, status: "PASS", results: Object.freeze(results) });
  } catch (error) {
    // Never print raw provider/driver errors: they may embed a connection URL.
    const safeMessage = error?.name === "Mf02PreflightNoGo"
      ? error.message
      : typeof error?.message === "string" && error.message.startsWith("MF02_DATABASE_PREFLIGHT_NO_GO:")
        ? error.message.slice("MF02_DATABASE_PREFLIGHT_NO_GO:".length)
        : "identity/catalog preflight failed";
    write(`NO-GO: ${safeMessage}. No fixture, worker, migration, or cleanup ran.`);
    return Object.freeze({ exitCode: 1, status: "NO-GO" });
  } finally {
    // Disconnect every client opened so far, even if creation or verification
    // failed partway, and never expose driver text from a disconnect failure.
    for (const client of clients) {
      if (client && typeof client.$disconnect === "function") {
        try { await client.$disconnect(); } catch { /* Do not expose driver text. */ }
      }
    }
  }
}

async function cli() {
  const { PrismaClient } = await import("@prisma/client");
  const outcome = await runMf02PostgresqlPreflight({
    createClient: (url) => new PrismaClient({ datasources: { db: { url } } }),
    write: (line) => process.stdout.write(`${line}\n`),
  });
  process.exitCode = outcome.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch(() => {
    process.stderr.write("NO-GO: preflight entrypoint could not initialize; no fixture, worker, migration, or cleanup ran.\n");
    process.exitCode = 1;
  });
}
