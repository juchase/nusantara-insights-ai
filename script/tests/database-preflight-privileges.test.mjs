import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  EXPECTED_MIGRATOR,
  EXPECTED_DATABASE_PORT,
  EXPECTED_DATABASE_PREFIX,
  LEGACY_DATABASE,
  REQUIRED_UPDATE_COLUMNS,
  RUNTIME_PRIVILEGE_POLICY,
  validateProvisioningRoleSnapshot,
  validateNoRoleMemberships,
  validateDatabaseUrl,
  validateRuntimePrivilegeSnapshot,
} from "../e2e/database-preflight.mjs";

const preflightSource = readFileSync(new URL("../e2e/database-preflight.mjs", import.meta.url), "utf8");
const runnerSource = readFileSync(new URL("../e2e/http-runner.mjs", import.meta.url), "utf8");

test("database identity query normalizes the server address and type privilege scan excludes arrays", () => {
  assert.match(preflightSource, /host\(inet_server_addr\(\)\) AS address/);
  assert.doesNotMatch(preflightSource, /inet_server_addr\(\)::text AS address/);
  assert.match(
    preflightSource,
    /const effectiveTypePrivileges = await prisma\.\$queryRaw`[\s\S]*?FROM pg_type t JOIN pg_namespace n ON n\.oid = t\.typnamespace\s+WHERE n\.nspname = 'public' AND t\.typtype <> 'p' AND t\.typelem = 0\s+AND has_type_privilege\(current_user, t\.oid, 'USAGE'\)/,
  );
});

test("read-only preflight snapshots migrator policy and its transitive membership chain", () => {
  assert.match(preflightSource, /rolconnlimit AS connection_limit/);
  assert.match(preflightSource, /rolvaliduntil AS valid_until/);
  assert.match(preflightSource, /rolconfig AS role_config/);
  assert.match(preflightSource, /const migratorRows = await prisma\.\$queryRaw`[\s\S]*?FROM pg_roles WHERE rolname = \$\{EXPECTED_MIGRATOR\}/);
  assert.match(preflightSource, /const migratorMemberships = await prisma\.\$queryRaw`[\s\S]*?m\.roleid = \(SELECT oid FROM pg_roles WHERE rolname = \$\{EXPECTED_MIGRATOR\}\)/);
  assert.match(preflightSource, /const migratorInheritedRoles = await prisma\.\$queryRaw`\s*WITH RECURSIVE memberships/);
  assert.match(preflightSource, /validateProvisioningRoleSnapshot\(migratorRole, EXPECTED_MIGRATOR\)/);
});

const testColumns = [
  { table_name: "User", column_name: "id" },
  { table_name: "Dataset", column_name: "id" },
  { table_name: "Product", column_name: "id" },
  { table_name: "Product", column_name: "name" },
  { table_name: "Review", column_name: "id" },
  { table_name: "Review", column_name: "reviewText" },
  { table_name: "Sales", column_name: "id" },
  { table_name: "_prisma_migrations", column_name: "migration_name" },
];
for (const [table_name, columns] of Object.entries(REQUIRED_UPDATE_COLUMNS)) {
  for (const column_name of columns) testColumns.push({ table_name, column_name });
}
for (const table_name of ["DatasetUploadRun", "DatasetUploadBatch"]) {
  testColumns.push({ table_name, column_name: "id" });
}

function baseSnapshot(overrides = {}) {
  const effectiveTablePrivileges = Object.entries(RUNTIME_PRIVILEGE_POLICY.table)
    .flatMap(([privilege, tables]) => tables.map((table_name) => ({ table_name, privilege })));
  const effectiveColumnPrivileges = [];
  for (const { table_name, column_name } of testColumns) {
    for (const privilege of ["SELECT", "INSERT"]) {
      if (RUNTIME_PRIVILEGE_POLICY.table[privilege].includes(table_name)) {
        effectiveColumnPrivileges.push({ table_name, column_name, privilege });
      }
    }
  }
  for (const [table_name, columns] of Object.entries(REQUIRED_UPDATE_COLUMNS)) {
    for (const column_name of columns) {
      effectiveColumnPrivileges.push({ table_name, column_name, privilege: "UPDATE" });
    }
  }
  for (const [table_name, column_names] of Object.entries(RUNTIME_PRIVILEGE_POLICY.column.SELECT)) {
    for (const column_name of column_names) {
      effectiveColumnPrivileges.push({ table_name, column_name, privilege: "SELECT" });
    }
  }

  return {
    roleMemberships: [],
    migratorRole: safeRoleSnapshot(EXPECTED_MIGRATOR),
    runtimeRole: safeRoleSnapshot("nusantara_http_e2e"),
    databaseOwner: EXPECTED_MIGRATOR,
    publicObjectOwners: [
      { object_type: "relation", object_name: "Dataset", owner_name: EXPECTED_MIGRATOR },
      { object_type: "function", object_name: "mf02_validate_review()", owner_name: EXPECTED_MIGRATOR },
      { object_type: "type", object_name: "DatasetStatus", owner_name: EXPECTED_MIGRATOR },
    ],
    columns: testColumns,
    effectiveTablePrivileges,
    effectiveColumnPrivileges,
    effectiveSequencePrivileges: [],
    effectiveFunctionPrivileges: [],
    effectiveSchemaPrivileges: [
      { schema_name: "public", privilege: "USAGE" },
      { schema_name: "pg_catalog", privilege: "USAGE" },
      { schema_name: "information_schema", privilege: "USAGE" },
    ],
    effectiveTypePrivileges: [...RUNTIME_PRIVILEGE_POLICY.type.USAGE]
      .map((type_name) => ({ type_name })),
    ...overrides,
  };
}

function safeRoleSnapshot(role_name) {
  return {
    role_name,
    can_login: true,
    is_superuser: false,
    can_create_database: false,
    can_create_role: false,
    can_replicate: false,
    bypasses_rls: false,
    inherits_roles: false,
    connection_limit: -1,
    valid_until: null,
    role_config: null,
    memberships: [],
    inherited_roles: [],
  };
}

const targetUrl = (overrides = {}) => {
  const values = {
    user: "nusantara_http_e2e",
    password: "fixture-only",
    host: "127.0.0.1",
    port: "5433",
    database: `${EXPECTED_DATABASE_PREFIX}run_20261201_a`,
    suffix: "",
    ...overrides,
  };
  return `postgresql://${values.user}:${values.password}@${values.host}:${values.port}/${values.database}${values.suffix}`;
};

test("explicit disposable HTTP E2E database target is accepted", () => {
  const url = targetUrl();
  assert.equal(EXPECTED_DATABASE_PORT, 5433);
  assert.equal(new URL(validateDatabaseUrl(url)).port, "5433");
  assert.equal(new URL(validateDatabaseUrl(url)).pathname.slice(1), `${EXPECTED_DATABASE_PREFIX}run_20261201_a`);
});

test("HTTP E2E target rejects non-loopback host", () => {
  assert.throws(() => validateDatabaseUrl(targetUrl({ host: "localhost" })), /host must be 127\.0\.0\.1/);
});

test("HTTP E2E target rejects PostgreSQL port 5432", () => {
  assert.throws(() => validateDatabaseUrl(targetUrl({ port: "5432" })), /disposable database\/runtime role\/port/);
});

test("HTTP E2E target rejects a non-runtime role", () => {
  assert.throws(() => validateDatabaseUrl(targetUrl({ user: "nusantara_http_e2e_migrator" })), /runtime role/);
});

test("HTTP E2E target rejects database names outside the strict prefix", () => {
  assert.throws(() => validateDatabaseUrl(targetUrl({ database: "nusantarainsight_ai_test" })), /disposable database/);
});

test("HTTP E2E target rejects the existing fixed database instead of falling back to it", () => {
  assert.equal(LEGACY_DATABASE, "nusantarainsight_ai_http_e2e_test");
  assert.throws(() => validateDatabaseUrl(targetUrl({ database: LEGACY_DATABASE })), /disposable database/);
  assert.throws(() => validateDatabaseUrl(undefined), /Set MF02_HTTP_E2E_DATABASE_URL/);
});

test("HTTP E2E target requires a non-empty password", () => {
  assert.throws(() => validateDatabaseUrl(targetUrl({ password: "" })), /runtime role/);
});

test("HTTP E2E target rejects URL query string and fragment", () => {
  assert.throws(() => validateDatabaseUrl(targetUrl({ suffix: "?sslmode=disable" })), /query or fragment/);
  assert.throws(() => validateDatabaseUrl(targetUrl({ suffix: "#fragment" })), /query or fragment/);
});

test("identity preflight compares actual current_database to the explicit URL database", () => {
  assert.match(preflightSource, /const expectedDatabase = decodeURIComponent\(\s*new URL\(validatedDatabaseUrl\)\.pathname\.slice\(1\),?\s*\)/);
  assert.match(preflightSource, /identity\?\.database === expectedDatabase/);
  assert.match(runnerSource, /validateDatabaseUrl\(\s*process\.env\.MF02_HTTP_E2E_DATABASE_URL,?\s*\)/);
  assert.doesNotMatch(runnerSource, /process\.env\.DATABASE_URL/);
});

test("database owner equal to migrator passes", () => {
  assert.equal(validateRuntimePrivilegeSnapshot(baseSnapshot()), true);
});

test("database owned by runtime role fails", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({ databaseOwner: "nusantara_http_e2e" })),
    /database owner must be nusantara_http_e2e_migrator/,
  );
});

test("database owned by another role fails", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({ databaseOwner: "postgres" })),
    /database owner must be nusantara_http_e2e_migrator/,
  );
});

test("valid migrator and runtime role snapshots pass", () => {
  assert.equal(validateProvisioningRoleSnapshot(safeRoleSnapshot(EXPECTED_MIGRATOR), EXPECTED_MIGRATOR), true);
  assert.equal(validateProvisioningRoleSnapshot(safeRoleSnapshot("nusantara_http_e2e"), "nusantara_http_e2e"), true);
  assert.equal(validateRuntimePrivilegeSnapshot(baseSnapshot()), true);
});

for (const [attribute, value, expectedError] of [
  ["is_superuser", true, /migrator role has administrative attributes/],
  ["can_create_database", true, /migrator role has administrative attributes/],
  ["can_create_role", true, /migrator role has administrative attributes/],
]) {
  test(`migrator role with ${attribute} fails`, () => {
    const migratorRole = { ...safeRoleSnapshot(EXPECTED_MIGRATOR), [attribute]: value };
    assert.throws(() => validateProvisioningRoleSnapshot(migratorRole, EXPECTED_MIGRATOR), expectedError);
    assert.throws(
      () => validateRuntimePrivilegeSnapshot(baseSnapshot({ migratorRole })),
      expectedError,
    );
  });
}

test("migrator role with an unexpected direct membership fails", () => {
  const migratorRole = {
    ...safeRoleSnapshot(EXPECTED_MIGRATOR),
    memberships: [{ granted_role: "upload_writer", member_role: EXPECTED_MIGRATOR }],
  };
  assert.throws(() => validateProvisioningRoleSnapshot(migratorRole, EXPECTED_MIGRATOR), /migrator role has unexpected role memberships/);
});

test("migrator role with an indirect inherited privilege fails", () => {
  const migratorRole = {
    ...safeRoleSnapshot(EXPECTED_MIGRATOR),
    inherited_roles: [{ role_name: "pg_read_all_data" }],
  };
  assert.throws(() => validateProvisioningRoleSnapshot(migratorRole, EXPECTED_MIGRATOR), /migrator role inherits unexpected roles/);
});

for (const [attribute, value, expectedError] of [
  ["connection_limit", 5, /unexpected connection\/configuration settings/],
  ["valid_until", new Date("2027-01-01T00:00:00Z"), /unexpected connection\/configuration settings/],
  ["role_config", ["search_path=public"], /unexpected connection\/configuration settings/],
]) {
  test(`migrator role with unexpected ${attribute} fails`, () => {
    assert.throws(
      () => validateProvisioningRoleSnapshot(
        { ...safeRoleSnapshot(EXPECTED_MIGRATOR), [attribute]: value },
        EXPECTED_MIGRATOR,
      ),
      expectedError,
    );
  });
}

test("all public relations, functions, and non-pseudo types owned by migrator pass", () => {
  assert.equal(validateRuntimePrivilegeSnapshot(baseSnapshot()), true);
});

for (const object_type of ["relation", "function", "type"]) {
  test(`${object_type} owned by another role fails`, () => {
    const publicObjectOwners = baseSnapshot().publicObjectOwners.map((item) =>
      item.object_type === object_type ? { ...item, owner_name: "postgres" } : item);
    assert.throws(
      () => validateRuntimePrivilegeSnapshot(baseSnapshot({ publicObjectOwners })),
      new RegExp(`public ${object_type} .* is not owned by ${EXPECTED_MIGRATOR}`),
    );
  });
}

test("authorized table and column UPDATE grants pass", () => {
  assert.equal(validateRuntimePrivilegeSnapshot(baseSnapshot()), true);
});

test("table-wide UPDATE is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveTablePrivileges: [
        ...baseSnapshot().effectiveTablePrivileges,
        { table_name: "Dataset", privilege: "UPDATE" },
      ],
      effectiveColumnPrivileges: [
        ...baseSnapshot().effectiveColumnPrivileges,
        { table_name: "Dataset", column_name: "id", privilege: "UPDATE" },
      ],
    })),
    /unnecessary table privilege on public: Dataset\.UPDATE/,
  );
});

test("a missing required UPDATE column is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveColumnPrivileges: baseSnapshot().effectiveColumnPrivileges.filter((item) =>
        !(item.table_name === "DatasetUploadBatch" && item.column_name === "workerToken" && item.privilege === "UPDATE")),
    })),
    /missing required column privilege on public: DatasetUploadBatch\.workerToken\.UPDATE/,
  );
});

test("UPDATE on any unlisted column is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveColumnPrivileges: [
        ...baseSnapshot().effectiveColumnPrivileges,
        { table_name: "Product", column_name: "category", privilege: "UPDATE" },
      ],
    })),
    /unnecessary column privilege on public: Product\.category\.UPDATE/,
  );
});

test("an effective UPDATE inherited through a role membership is rejected", () => {
  const inherited = baseSnapshot({
    roleMemberships: [{ rolname: "upload_writer" }],
    effectiveColumnPrivileges: [
      ...baseSnapshot().effectiveColumnPrivileges,
      { table_name: "Product", column_name: "category", privilege: "UPDATE" },
    ],
  });
  assert.throws(() => validateNoRoleMemberships(inherited.roleMemberships), /must not inherit privileges/);
  assert.throws(() => validateRuntimePrivilegeSnapshot(inherited), /must not inherit privileges/);
  assert.throws(
    () => validateRuntimePrivilegeSnapshot({
      ...inherited,
      roleMemberships: [],
    }),
    /unnecessary column privilege on public: Product\.category\.UPDATE/,
  );
});

test("Review SELECT(id) is allowed", () => {
  const snapshot = baseSnapshot();
  assert(snapshot.effectiveColumnPrivileges.some((item) =>
    item.table_name === "Review" && item.column_name === "id" && item.privilege === "SELECT"));
  assert.equal(validateRuntimePrivilegeSnapshot(snapshot), true);
});

test("Review SELECT on a column outside the provisioned allowlist is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveColumnPrivileges: [
        ...baseSnapshot().effectiveColumnPrivileges,
        { table_name: "Review", column_name: "rating", privilege: "SELECT" },
      ],
    })),
    /unnecessary column privilege on public: Review\.rating\.SELECT/,
  );
});

test("column INSERT inherited from an allowed table grant passes", () => {
  const snapshot = baseSnapshot();
  assert(snapshot.effectiveColumnPrivileges.some((item) =>
    item.table_name === "Product" && item.column_name === "name" && item.privilege === "INSERT"));
  assert.equal(validateRuntimePrivilegeSnapshot(snapshot), true);
});

test("an extra column REFERENCES privilege is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveColumnPrivileges: [
        ...baseSnapshot().effectiveColumnPrivileges,
        { table_name: "Product", column_name: "id", privilege: "REFERENCES" },
      ],
    })),
    /unnecessary column privilege on public: Product\.id\.REFERENCES/,
  );
});

test("an extra MAINTAIN privilege is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveTablePrivileges: [
        ...baseSnapshot().effectiveTablePrivileges,
        { table_name: "Product", privilege: "MAINTAIN" },
      ],
    })),
    /unnecessary table privilege on public: Product\.MAINTAIN/,
  );
});

test("an extra sequence privilege is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveSequencePrivileges: [{ sequence_name: "Review_id_seq", privilege: "USAGE" }],
    })),
    /unnecessary sequence privilege on public: Review_id_seq\.USAGE/,
  );
});

test("an extra function EXECUTE privilege is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveFunctionPrivileges: [{ function_oid: "mf02_test()" }],
    })),
    /unnecessary function EXECUTE on public: mf02_test\(\)/,
  );
});

test("an extra schema CREATE privilege is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveSchemaPrivileges: [
        ...baseSnapshot().effectiveSchemaPrivileges,
        { schema_name: "public", privilege: "CREATE" },
      ],
    })),
    /unnecessary schema CREATE: public/,
  );
});

test("an extra type USAGE privilege is rejected", () => {
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveTypePrivileges: [
        ...baseSnapshot().effectiveTypePrivileges,
        { type_name: "ProductMappingStatus" },
      ],
    })),
    /unnecessary type USAGE on public: ProductMappingStatus/,
  );
});

test("an excessive effective privilege supplied by PUBLIC is rejected", () => {
  // PostgreSQL has_*_privilege reports the effective result, including PUBLIC.
  assert.throws(
    () => validateRuntimePrivilegeSnapshot(baseSnapshot({
      effectiveTablePrivileges: [
        ...baseSnapshot().effectiveTablePrivileges,
        { table_name: "Product", privilege: "DELETE" },
      ],
    })),
    /unnecessary table privilege on public: Product\.DELETE/,
  );
});
