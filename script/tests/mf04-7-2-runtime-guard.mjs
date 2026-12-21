#!/usr/bin/env node
/**
 * Read-only environment/target guard for MF04.7.2 isolated runtime preparation.
 * Never reads project .env files and never prints credentials or connection URLs.
 */
import { fileURLToPath } from "node:url";

export const EXPECTED_DATABASE = Object.freeze({
  host: "127.0.0.1",
  port: 5433,
  database: "nusantarainsight_ai_mf04_pgtest_01",
  role: "nusantara_mf04_pgtest",
});

export const RUNTIME_PORTS = Object.freeze({
  next: 3100,
  fastapi: 8100,
  postgres: 5433,
});

export const REQUIRED_OPERATOR_ENV_NAMES = Object.freeze([
  "MF04_TEST_DATABASE_URL",
  "INTERNAL_API_SECRET",
  "NEXTAUTH_SECRET",
]);

const OS_ENV_ALLOWLIST = Object.freeze([
  "PATH",
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramData",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
]);

export const FASTAPI_ENV_VARIABLE_NAMES = Object.freeze([
  ...OS_ENV_ALLOWLIST,
  "AI_DATABASE_URL",
  "DATABASE_URL",
  "INTERNAL_API_SECRET",
  "PYTHONDONTWRITEBYTECODE",
]);

export const NEXT_ENV_VARIABLE_NAMES = Object.freeze([
  ...OS_ENV_ALLOWLIST,
  "DATABASE_URL",
  "AI_SERVICE_URL",
  "INTERNAL_API_SECRET",
  "NEXTAUTH_SECRET",
  "NEXTAUTH_URL",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
]);

export class RuntimeValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RuntimeValidationError";
    this.code = code;
  }
}

function reject(code, message) {
  throw new RuntimeValidationError(code, message);
}

function decodeUrlPart(value, code) {
  try {
    return decodeURIComponent(value);
  } catch {
    reject(code, "Database URL contains an invalid encoded component.");
  }
}

/**
 * Validate exact MF04 target; returns only non-secret target metadata.
 * The raw URL and password are intentionally never returned or included in errors.
 */
export function validateMf04DatabaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    reject("MF04_TEST_DATABASE_URL_MISSING", "MF04_TEST_DATABASE_URL is required.");
  }
  const value = rawUrl.trim();
  if (value.includes("?") || value.includes("#")) {
    reject("MF04_DATABASE_URL_QUERY_OR_FRAGMENT_FORBIDDEN", "MF04_TEST_DATABASE_URL must not contain query or fragment parameters.");
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    reject("MF04_DATABASE_URL_INVALID", "MF04_TEST_DATABASE_URL is not a valid database URL.");
  }

  const protocol = url.protocol.toLowerCase();
  if (protocol !== "postgresql:" && protocol !== "postgresql+psycopg2:") {
    reject("MF04_DATABASE_PROTOCOL_INVALID", "MF04_TEST_DATABASE_URL must use PostgreSQL.");
  }
  if (url.hostname !== EXPECTED_DATABASE.host) {
    reject("MF04_DATABASE_HOST_INVALID", "MF04_TEST_DATABASE_URL host must be 127.0.0.1.");
  }
  if (url.port !== String(EXPECTED_DATABASE.port)) {
    reject("MF04_DATABASE_PORT_INVALID", "MF04_TEST_DATABASE_URL port must be 5433.");
  }

  const username = decodeUrlPart(url.username, "MF04_DATABASE_ROLE_INVALID");
  if (username !== EXPECTED_DATABASE.role) {
    reject("MF04_DATABASE_ROLE_INVALID", "MF04_TEST_DATABASE_URL role must be nusantara_mf04_pgtest.");
  }
  const password = decodeUrlPart(url.password, "MF04_DATABASE_PASSWORD_INVALID");
  if (!password) {
    reject("MF04_DATABASE_PASSWORD_MISSING", "MF04_TEST_DATABASE_URL must include a password.");
  }
  const database = decodeUrlPart(url.pathname.replace(/^\//, ""), "MF04_DATABASE_NAME_INVALID");
  if (database !== EXPECTED_DATABASE.database) {
    reject("MF04_DATABASE_NAME_INVALID", "MF04_TEST_DATABASE_URL database must be nusantarainsight_ai_mf04_pgtest_01.");
  }

  return {
    host: EXPECTED_DATABASE.host,
    port: EXPECTED_DATABASE.port,
    database: EXPECTED_DATABASE.database,
    role: EXPECTED_DATABASE.role,
  };
}

export function normalizeRuntimeDatabaseUrl(rawUrl) {
  validateMf04DatabaseUrl(rawUrl);
  return rawUrl.trim().replace(/^postgresql\+psycopg2:/i, "postgresql:");
}

export function validateOperatorEnvironment(env) {
  const missing = [];
  for (const name of REQUIRED_OPERATOR_ENV_NAMES) {
    const value = env?.[name];
    if (typeof value !== "string" || value.trim() === "") {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    reject("MISSING_REQUIRED_ENV", `Missing or empty required environment variables: ${missing.join(", ")}.`);
  }

  const target = validateMf04DatabaseUrl(env.MF04_TEST_DATABASE_URL);
  return {
    ok: true,
    target,
    runtime: {
      nextPort: RUNTIME_PORTS.next,
      fastapiPort: RUNTIME_PORTS.fastapi,
      nextUrl: `http://${EXPECTED_DATABASE.host}:${RUNTIME_PORTS.next}`,
      fastApiUrl: `http://${EXPECTED_DATABASE.host}:${RUNTIME_PORTS.fastapi}`,
    },
    requiredEnvironmentVariables: [...REQUIRED_OPERATOR_ENV_NAMES],
    childEnvironmentNames: {
      fastapi: [...FASTAPI_ENV_VARIABLE_NAMES],
      next: [...NEXT_ENV_VARIABLE_NAMES],
    },
  };
}

function operatingSystemEnvironment(baseEnv) {
  const result = {};
  for (const name of OS_ENV_ALLOWLIST) {
    const value = baseEnv?.[name];
    if (typeof value === "string" && value.length > 0) {
      result[name] = value;
    }
  }
  return result;
}

/**
 * Build minimal explicit environments for the two services.
 * Inherited DATABASE_URL / AI_DATABASE_URL / NOTIFICATION secrets from the
 * development environment are never copied; only allowlisted OS variables and
 * explicit isolated MF04 values are included.
 */
export function buildIsolatedServiceEnvironments(sourceEnv, baseEnv = process.env) {
  validateOperatorEnvironment(sourceEnv);
  const databaseUrl = normalizeRuntimeDatabaseUrl(sourceEnv.MF04_TEST_DATABASE_URL);
  const sharedOs = operatingSystemEnvironment(baseEnv);

  const fastapi = {
    ...sharedOs,
    AI_DATABASE_URL: databaseUrl,
    DATABASE_URL: databaseUrl,
    INTERNAL_API_SECRET: sourceEnv.INTERNAL_API_SECRET,
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const next = {
    ...sharedOs,
    DATABASE_URL: databaseUrl,
    AI_SERVICE_URL: `http://${EXPECTED_DATABASE.host}:${RUNTIME_PORTS.fastapi}`,
    INTERNAL_API_SECRET: sourceEnv.INTERNAL_API_SECRET,
    NEXTAUTH_SECRET: sourceEnv.NEXTAUTH_SECRET,
    NEXTAUTH_URL: `http://${EXPECTED_DATABASE.host}:${RUNTIME_PORTS.next}`,
    GOOGLE_CLIENT_ID: "mf04-e2e-unused-google-client-id",
    GOOGLE_CLIENT_SECRET: "mf04-e2e-unused-google-client-secret",
  };
  return { fastapi, next };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function runCli(argv) {
  const command = argv[2];
  if (command !== "validate") {
    printJson({
      ok: false,
      error: {
        code: "INVALID_COMMAND",
        message: "Expected command: validate",
      },
    });
    return 1;
  }
  try {
    const summary = validateOperatorEnvironment(process.env);
    printJson(summary);
    return 0;
  } catch (error) {
    if (error instanceof RuntimeValidationError) {
      printJson({
        ok: false,
        error: { code: error.code, message: error.message },
      });
    } else {
      printJson({
        ok: false,
        error: {
          code: "ENVIRONMENT_VALIDATION_FAILED",
          message: "Environment validation failed.",
        },
      });
    }
    return 1;
  }
}

const isDirectExecution =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
  process.exitCode = runCli(process.argv);
}
