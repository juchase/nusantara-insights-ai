import assert from "node:assert/strict";
import test from "node:test";
import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";
import {
  assertWorkerCleanupAuthorization,
  createPrismaPreflightAdapter,
  verifyWorkerClientPreflights,
  verifyWorkerDatabasePreflight,
} from "../../lib/mf02-worker-database-preflight.mjs";

const target = MF02_INTEGRATION_TARGET;

const tables = [
  "User",
  "Dataset",
  "Product",
  "DatasetUploadRun",
  "Review",
  "KeywordSummary",
  "DatasetProcessingStage",
  "DatasetProcessingStageAttempt",
  "DatasetProcessingStageRetryRequest",
  "Insight",
  "NotificationOutbox",
  "NotificationOutboxAttempt",
  "Notification",
  "_prisma_migrations",
];
const types = [
  "DatasetType",
  "DatasetStatus",
  "DatasetUploadRunStatus",
  "DatasetProcessingStageType",
  "DatasetProcessingStageStatus",
  "DownstreamAttemptKind",
  "DownstreamAttemptStatus",
  "InsightScope",
  "ProductMappingStatus",
  "MappingActorType",
  "NotificationOutboxEventType",
  "NotificationOutboxStatus",
  "ForecastFrequency",
];
const publicTypes = [...types];
const updateColumns = {
  DatasetProcessingStage: [
    "status",
    "attemptCount",
    "retryCycle",
    "workerToken",
    "leaseExpiresAt",
    "heartbeatAt",
    "startedAt",
    "completedAt",
    "nextAttemptAt",
    "errorCategory",
    "updatedAt",
  ],
  DatasetProcessingStageAttempt: [
    "status",
    "terminal",
    "finishedAt",
    "errorCategory",
  ],
  NotificationOutbox: [
    "status",
    "attemptCount",
    "nextAttemptAt",
    "workerToken",
    "leaseExpiresAt",
    "heartbeatAt",
    "startedAt",
    "deliveredAt",
    "errorCategory",
    "updatedAt",
  ],
  NotificationOutboxAttempt: [
    "status",
    "terminal",
    "finishedAt",
    "errorCategory",
  ],
};
const tablePrivileges = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
  "MAINTAIN",
];
const columnPrivileges = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];

const lockSelectColumns = {
  Product: ["id", "name", "userId", "datasetId"],
  Dataset: ["id", "ownerUserId", "type", "status"],
  ProductMapping: [
    "id",
    "ownerUserId",
    "reviewProductId",
    "salesProductId",
    "reviewDatasetId",
    "salesDatasetId",
    "version",
    "lastValidatedAt",
    "status",
    "lastValidatedByUserId",
    "createdByUserId",
    "createdAt",
    "updatedAt",
  ],
  Sales: ["id", "productId"],
  Prediction: ["id", "productId", "freq"],
  ForecastModelSelection: ["id", "productId", "frequency"],
  Review: ["id", "productId"],
  KeywordSummary: ["id", "productId"],
  Insight: [
    "id",
    "generationKey",
    "productId",
    "ownerUserId",
    "scope",
    "productMappingId",
    "mappingVersion",
    "mappingValidatedAt",
    "mappingReviewProductId",
    "mappingSalesProductId",
    "freq",
    "isActive",
    "isStale",
    "summary",
    "executiveSummary",
    "insights",
    "recommendations",
    "sentimentScore",
    "sentimentAvailable",
    "dominantIssue",
    "demandTrend",
    "demandGrowthPct",
    "riskLevel",
    "healthScore",
    "llmUsed",
    "llmModel",
    "confidence",
    "confidenceLabel",
    "confidenceMessage",
    "confidenceColor",
    "modelVersion",
    "staleAt",
    "staleReason",
    "createdAt",
    "updatedAt",
  ],
};

const lockInsertColumns = {
  Insight: [
    "id",
    "generationKey",
    "productId",
    "scope",
    "productMappingId",
    "mappingVersion",
    "mappingValidatedAt",
    "mappingReviewProductId",
    "mappingSalesProductId",
    "freq",
    "isActive",
    "isStale",
    "summary",
    "executiveSummary",
    "insights",
    "recommendations",
    "sentimentScore",
    "sentimentAvailable",
    "dominantIssue",
    "demandTrend",
    "demandGrowthPct",
    "riskLevel",
    "healthScore",
    "llmUsed",
    "llmModel",
    "confidence",
    "confidenceLabel",
    "confidenceMessage",
    "confidenceColor",
    "modelVersion",
    "createdAt",
    "updatedAt",
  ],
};

const lockUpdateColumns = {
  Product: ["id"],
  Dataset: ["id"],
  ProductMapping: ["id"],
  Sales: ["id"],
  Prediction: ["id"],
  ForecastModelSelection: ["id"],
  Review: ["id"],
  KeywordSummary: ["id"],
  Insight: ["id", "isActive", "isStale", "staleAt", "staleReason", "updatedAt"],
};

function makeSnapshot() {
  const snapshot = {
    catalogComplete: true,
    identity: [
      {
        database_name: target.database,
        role_name: target.role,
        session_role_name: target.role,
        server_address: target.host,
        server_port: target.port,
        schema_name: target.schema,
        server_version_num: target.serverVersionNum,
      },
    ],
    databases: [
      {
        database_name: target.database,
        owner_name: "juchase",
        allow_connections: true,
        can_connect: true,
        can_create: false,
        can_create_temp: false,
      },
    ],
    schemas: [
      {
        schema_name: "public",
        owner_name: "postgres",
        can_use: true,
        can_create: false,
        lock_owner_can_use: true,
        lock_owner_can_create: false,
      },
      {
        schema_name: "pg_catalog",
        owner_name: "postgres",
        can_use: true,
        can_create: false,
        lock_owner_can_use: true,
        lock_owner_can_create: false,
      },
      {
        schema_name: "information_schema",
        owner_name: "postgres",
        can_use: true,
        can_create: false,
        lock_owner_can_use: true,
        lock_owner_can_create: false,
      },
    ],
    relations: [],
    columns: [],
    types: publicTypes.map((type_name) => ({
      type_name,
      owner_name: "juchase",
      type_kind: "e",
      can_use: types.includes(type_name),
    })),
    sequences: [],
    functions: [
      target.lockFunction,
      "public.mf02_lock_insight_generation(text)",
      "public.mf02_apply_insight_lifecycle(text,jsonb)",
    ].map((function_name) => ({
      function_name,
      owner_name: target.lockFunctionOwner,
      security_definer: true,
      function_settings: ["search_path=pg_catalog"],
      language_name: "plpgsql",
      can_execute: true,
      lock_owner_can_execute: true,
      public_execute: false,
      runtime_direct_execute: true,
      runtime_execute_grantable: false,
      runtime_execute_grantor: target.lockFunctionOwner,
    })),
    lockOwnerPrivileges: [],
    lockOwnerRelations: [],
    lockOwnerTypes: publicTypes.map((type_name) => ({
      type_name,
      can_use: [
        "ForecastFrequency",
        "InsightScope",
        "ProductMappingStatus",
      ].includes(type_name),
    })),
    lockOwnerOwnedObjects: [
      { class_name: "pg_proc", is_approved_function: true },
      { class_name: "pg_proc", is_approved_function: true },
      { class_name: "pg_proc", is_approved_function: true },
    ],
    roles: [target.role, target.migrationRole, target.lockFunctionOwner].map(
      (role_name) => ({
        role_name,
        can_login: true,
        is_superuser: false,
        can_create_database: false,
        can_create_role: false,
        can_replicate: false,
        bypasses_rls: false,
        inherits_roles: false,
        role_settings: null,
      }),
    ),
    memberships: [],
    migrationFunctionDefaults: [
      {
        migration_role_name: target.migrationRole,
        has_global_entry: true,
        has_acl: true,
        public_execute: false,
        runtime_execute: false,
        non_owner_execute: false,
      },
    ],
    policies: [],
    acls: [],
    catalogAccess: [
      "pg_database",
      "pg_namespace",
      "pg_class",
      "pg_attribute",
      "pg_type",
      "pg_proc",
      "pg_roles",
      "pg_auth_members",
      "pg_policy",
      "pg_policies",
      "pg_trigger",
      "pg_default_acl",
      "pg_shdepend",
    ].map((catalog_name) => ({ catalog_name, can_read: true })),
    triggers: [],
  };
  for (const table_name of tables) {
    for (const privilege_name of tablePrivileges) {
      snapshot.relations.push({
        table_name,
        relation_kind: "r",
        owner_name:
          table_name === "NotificationOutbox" ? "postgres" : "juchase",
        row_security_enabled: false,
        row_security_forced: false,
        privilege_name,
        allowed:
          table_name === "Insight"
            ? privilege_name === "SELECT"
            : ["SELECT", "INSERT", "DELETE"].includes(privilege_name) &&
              table_name !== "_prisma_migrations",
      });
    }
    const names = new Set(["id", ...(updateColumns[table_name] ?? [])]);
    for (const column_name of names) {
      for (const privilege_name of columnPrivileges) {
        snapshot.columns.push({
          table_name,
          column_name,
          privilege_name,
          allowed:
            table_name === "Insight"
              ? privilege_name === "SELECT"
              : table_name !== "_prisma_migrations" &&
                (["SELECT", "INSERT"].includes(privilege_name) ||
                  (privilege_name === "UPDATE" &&
                    updateColumns[table_name]?.includes(column_name))),
        });
      }
    }
  }
  snapshot.roles.find(
    (role) => role.role_name === target.lockFunctionOwner,
  ).can_login = false;

  for (const table_name of Object.keys(lockSelectColumns)) {
    for (const privilege_name of tablePrivileges) {
      snapshot.lockOwnerRelations.push({
        table_name,
        privilege_name,
        allowed: false,
      });
    }
  }

  for (const [table_name, selected] of Object.entries(lockSelectColumns)) {
    const insert = lockInsertColumns[table_name] ?? [];
    const update = lockUpdateColumns[table_name] ?? [];

    const columns = new Set([
      ...selected,
      ...insert,
      ...update,
      "unneededColumn",
    ]);

    for (const column_name of columns) {
      for (const privilege_name of columnPrivileges) {
        const allowed =
          (privilege_name === "SELECT" && selected.includes(column_name)) ||
          (privilege_name === "INSERT" && insert.includes(column_name)) ||
          (privilege_name === "UPDATE" && update.includes(column_name));

        snapshot.lockOwnerPrivileges.push({
          table_name,
          column_name,
          privilege_name,
          allowed,
        });
      }

      if (column_name !== "unneededColumn") {
        if (selected.includes(column_name)) {
          snapshot.acls.push({
            object_type: "column",
            object_name: `${table_name}.${column_name}`,
            owner_name: "juchase",
            grantee_name: target.lockFunctionOwner,
            grantor_name: "postgres",
            privilege_type: "SELECT",
            is_grantable: false,
          });
        }

        if (insert.includes(column_name)) {
          snapshot.acls.push({
            object_type: "column",
            object_name: `${table_name}.${column_name}`,
            owner_name: "juchase",
            grantee_name: target.lockFunctionOwner,
            grantor_name: "postgres",
            privilege_type: "INSERT",
            is_grantable: false,
          });
        }

        if (update.includes(column_name)) {
          snapshot.acls.push({
            object_type: "column",
            object_name: `${table_name}.${column_name}`,
            owner_name: "juchase",
            grantee_name: target.lockFunctionOwner,
            grantor_name: "postgres",
            privilege_type: "UPDATE",
            is_grantable: false,
          });
        }
      }
    }
  }

  snapshot.acls.push(
    ...["ForecastFrequency", "InsightScope", "ProductMappingStatus"].map(
      (object_name) => ({
        object_type: "type",
        object_name,
        owner_name: "juchase",
        grantee_name: target.lockFunctionOwner,
        grantor_name: "postgres",
        privilege_type: "USAGE",
        is_grantable: false,
      }),
    ),
    {
      object_type: "type",
      object_name: "ProductMappingStatus",
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "USAGE",
      is_grantable: false,
    },
    ...[
      target.lockFunction,
      "public.mf02_lock_insight_generation(text)",
      "public.mf02_apply_insight_lifecycle(text,jsonb)",
    ].flatMap((object_name) => [
      {
        object_type: "function",
        object_name,
        owner_name: target.lockFunctionOwner,
        grantee_name: target.lockFunctionOwner,
        grantor_name: target.lockFunctionOwner,
        privilege_type: "EXECUTE",
        is_grantable: false,
      },
      {
        object_type: "function",
        object_name,
        owner_name: target.lockFunctionOwner,
        grantee_name: target.role,
        grantor_name: target.lockFunctionOwner,
        privilege_type: "EXECUTE",
        is_grantable: false,
      },
    ]),
  );
  return snapshot;
}

const queryNames = [
  "identity",
  "databases",
  "schemas",
  "relations",
  "columns",
  "types",
  "sequences",
  "functions",
  "lockOwnerPrivileges",
  "lockOwnerRelations",
  "lockOwnerTypes",
  "lockOwnerOwnedObjects",
  "roles",
  "memberships",
  "migrationFunctionDefaults",
  "acls",
  "catalogAccess",
  "policies",
  "triggers",
];

function fakeAdapter(snapshot = makeSnapshot(), overrides = {}) {
  return {
    async query(name) {
      if (overrides.throwOn === name)
        throw new Error("synthetic catalog query failure");
      const rows = snapshot[name];
      if (!Array.isArray(rows))
        throw new Error(`missing fake catalog section: ${name}`);
      if (overrides.malformedOn === name)
        return [{ row_count: rows.length, rows: "truncated" }];
      return [
        {
          row_count:
            overrides.truncateOn === name ? rows.length + 1 : rows.length,
          rows,
        },
      ];
    },
  };
}

function rejected(snapshot, pattern) {
  return assert.rejects(
    verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target),
    pattern,
  );
}

test("complete worker target privilege snapshot passes through catalog adapter", async () => {
  const seen = [];
  const result = await verifyWorkerDatabasePreflight(
    {
      async query(name, sql, parameters) {
        seen.push({ name, sql, parameters });
        const rows = makeSnapshot()[name];
        return [{ row_count: rows.length, rows }];
      },
    },
    target,
  );
  assert.equal(result.status, "PASS");
  assert.deepEqual(
    seen.map(({ name }) => name),
    queryNames,
  );
  assert.ok(seen.every(({ sql }) => /^SELECT/.test(sql.trim())));
  assert.deepEqual(seen.find(({ name }) => name === "roles").parameters, [
    target.role,
    target.migrationRole,
    target.lockFunctionOwner,
  ]);
  assert.deepEqual(
    seen.find(({ name }) => name === "migrationFunctionDefaults").parameters,
    [target.role, target.migrationRole],
  );
  assert.match(
    seen.find(({ name }) => name === "migrationFunctionDefaults").sql,
    /defaclnamespace\s*=\s*0/,
  );
  assert.match(
    seen.find(({ name }) => name === "types").sql,
    /t\.typelem\s*=\s*0/,
    "the privilege inventory checks element types, not generated array types",
  );
  const canonicalFunctionQueries = [
    seen.find(({ name }) => name === "functions").sql,
    seen.find(({ name }) => name === "acls").sql,
  ];
  for (const signature of [
    "public.mf02_lock_insight_inputs(jsonb)",
    "public.mf02_lock_insight_generation(text)",
    "public.mf02_apply_insight_lifecycle(text,jsonb)",
  ]) {
    for (const sql of canonicalFunctionQueries) {
      assert.ok(
        sql.includes(`to_regprocedure('${signature}')`),
        `catalog query resolves exact OID for ${signature}`,
      );
      assert.ok(
        sql.includes(`THEN '${signature}'`),
        `catalog query emits canonical signature for ${signature}`,
      );
    }
  }
  assert.match(
    seen.find(({ name }) => name === "acls").sql,
    /acldefault\(CASE WHEN c\.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c\.relowner\)/,
    "ACL inventory casts relation default ACL kind to PostgreSQL internal char",
  );
  assert.match(
    seen.find(({ name }) => name === "acls").sql,
    /t\.typelem\s*=\s*0/,
    "ACL inventory excludes array types whose ACLs are controlled by the element",
  );
  assert.match(
    seen.find(({ name }) => name === "migrationFunctionDefaults").sql,
    /defaclobjtype\s*=\s*'f'/,
  );
  assert.match(
    seen.find(({ name }) => name === "functions").sql,
    /x\.grantee\s*=\s*0[\s\S]*?PUBLIC|public_execute/,
  );
});

test("runtime Forecasting V2 privileges are exact least-privilege writes and ForecastFrequency USAGE", async (t) => {
  const approvedTablePrivileges = {
    Prediction: new Set(["SELECT", "INSERT", "DELETE"]),
    ForecastModelSelection: new Set(["SELECT", "INSERT", "UPDATE"]),
  };
  const approvedColumnPrivileges = {
    Prediction: new Set(["SELECT", "INSERT"]),
    ForecastModelSelection: new Set(["SELECT", "INSERT", "UPDATE"]),
  };
  function addForecastPrivileges(snapshot) {
    for (const [table_name, allowedTable] of Object.entries(
      approvedTablePrivileges,
    )) {
      for (const privilege_name of tablePrivileges) {
        snapshot.relations.push({
          table_name,
          relation_kind: "r",
          owner_name: "juchase",
          row_security_enabled: false,
          row_security_forced: false,
          privilege_name,
          allowed: allowedTable.has(privilege_name),
        });
      }
      for (const privilege_name of columnPrivileges) {
        snapshot.columns.push({
          table_name,
          column_name: "id",
          privilege_name,
          allowed: approvedColumnPrivileges[table_name].has(privilege_name),
        });
      }
    }
    return snapshot;
  }

  await t.test(
    "approved Prediction and ForecastModelSelection privileges pass",
    async () => {
      const snapshot = addForecastPrivileges(makeSnapshot());
      assert.equal(
        (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
          .status,
        "PASS",
      );
    },
  );

  await t.test("UPDATE on Prediction is rejected", () => {
    const snapshot = addForecastPrivileges(makeSnapshot());
    snapshot.relations.find(
      (row) =>
        row.table_name === "Prediction" && row.privilege_name === "UPDATE",
    ).allowed = true;
    return rejected(
      snapshot,
      /unexpected effective table privilege: Prediction\.UPDATE/,
    );
  });

  await t.test("DELETE on ForecastModelSelection is rejected", () => {
    const snapshot = addForecastPrivileges(makeSnapshot());
    snapshot.relations.find(
      (row) =>
        row.table_name === "ForecastModelSelection" &&
        row.privilege_name === "DELETE",
    ).allowed = true;
    return rejected(
      snapshot,
      /unexpected effective table privilege: ForecastModelSelection\.DELETE/,
    );
  });

  await t.test("TRUNCATE on Prediction is rejected", () => {
    const snapshot = addForecastPrivileges(makeSnapshot());
    snapshot.relations.find(
      (row) =>
        row.table_name === "Prediction" && row.privilege_name === "TRUNCATE",
    ).allowed = true;
    return rejected(
      snapshot,
      /unexpected effective table privilege: Prediction\.TRUNCATE/,
    );
  });

  await t.test("missing ForecastFrequency USAGE fails closed", () => {
    const snapshot = addForecastPrivileges(makeSnapshot());
    snapshot.types.find(
      (row) => row.type_name === "ForecastFrequency",
    ).can_use = false;
    return rejected(
      snapshot,
      /required enum\/type USAGE is missing: ForecastFrequency/,
    );
  });
});

test("runtime ProductMappingStatus USAGE is explicitly allowed", async (t) => {
  const clean = makeSnapshot();
  assert.equal(
    (await verifyWorkerDatabasePreflight(fakeAdapter(clean), target)).status,
    "PASS",
  );

  await t.test("missing effective runtime USAGE fails closed", () => {
    const snapshot = makeSnapshot();
    snapshot.types.find(
      (row) => row.type_name === "ProductMappingStatus",
    ).can_use = false;
    return rejected(
      snapshot,
      /required enum\/type USAGE is missing: ProductMappingStatus/,
    );
  });

  await t.test(
    "unapproved effective runtime type USAGE remains rejected",
    () => {
      const snapshot = makeSnapshot();
      snapshot.types.push({
        type_name: "UnreviewedEnum",
        owner_name: "juchase",
        type_kind: "e",
        can_use: true,
      });
      return rejected(
        snapshot,
        /unexpected effective type USAGE: UnreviewedEnum/,
      );
    },
  );
});

test("runtime Insight privilege contract is read-only", async (t) => {
  await t.test("Insight SELECT remains allowed", async () => {
    const snapshot = makeSnapshot();
    assert.equal(
      (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
        .status,
      "PASS",
    );
  });
  await t.test("effective table INSERT is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.relations.find(
      (row) => row.table_name === "Insight" && row.privilege_name === "INSERT",
    ).allowed = true;
    return rejected(
      snapshot,
      /unexpected effective table privilege: Insight\.INSERT/,
    );
  });
  await t.test("effective table DELETE is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.relations.find(
      (row) => row.table_name === "Insight" && row.privilege_name === "DELETE",
    ).allowed = true;
    return rejected(
      snapshot,
      /unexpected effective table privilege: Insight\.DELETE/,
    );
  });
  await t.test("effective column INSERT is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.columns.find(
      (row) => row.table_name === "Insight" && row.privilege_name === "INSERT",
    ).allowed = true;
    return rejected(
      snapshot,
      /unexpected effective column privilege: Insight\.id\.INSERT/,
    );
  });
  await t.test("direct runtime INSERT ACL is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.acls.push({
      object_type: "relation",
      object_name: "Insight",
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "INSERT",
      is_grantable: false,
    });
    return rejected(
      snapshot,
      /unapproved runtime ACL: relation Insight INSERT/,
    );
  });
});

test("lock owner Insight persistence privileges are explicitly allowlisted", async (t) => {
  await t.test(
    "approved Insight INSERT and lifecycle UPDATE pass",
    async () => {
      const snapshot = makeSnapshot();

      assert.equal(
        (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
          .status,
        "PASS",
      );
    },
  );

  await t.test("unapproved Insight INSERT column is rejected", () => {
    const snapshot = makeSnapshot();

    snapshot.acls.push({
      object_type: "column",
      object_name: "Insight.unapprovedColumn",
      owner_name: "juchase",
      grantee_name: target.lockFunctionOwner,
      grantor_name: "postgres",
      privilege_type: "INSERT",
      is_grantable: false,
    });

    return rejected(
      snapshot,
      /unapproved lock-owner ACL: column Insight\.unapprovedColumn INSERT/,
    );
  });

  await t.test("unapproved Insight UPDATE column is rejected", () => {
    const snapshot = makeSnapshot();

    snapshot.acls.push({
      object_type: "column",
      object_name: "Insight.summary",
      owner_name: "juchase",
      grantee_name: target.lockFunctionOwner,
      grantor_name: "postgres",
      privilege_type: "UPDATE",
      is_grantable: false,
    });

    return rejected(
      snapshot,
      /unapproved lock-owner ACL: column Insight\.summary UPDATE/,
    );
  });

  await t.test("table-level Insight INSERT is rejected", () => {
    const snapshot = makeSnapshot();

    snapshot.lockOwnerRelations.find(
      (row) => row.table_name === "Insight" && row.privilege_name === "INSERT",
    ).allowed = true;

    return rejected(
      snapshot,
      /lock function owner has table-level privilege: Insight\.INSERT/,
    );
  });

  await t.test("missing required Insight INSERT privilege is rejected", () => {
    const snapshot = makeSnapshot();

    snapshot.lockOwnerPrivileges.find(
      (row) =>
        row.table_name === "Insight" &&
        row.column_name === "id" &&
        row.privilege_name === "INSERT",
    ).allowed = false;

    return rejected(
      snapshot,
      /unexpected effective lock-owner privilege: Insight\.id\.INSERT/,
    );
  });
});

test("runtime ProductMapping access is limited to the approved column-scoped API contract", async (t) => {
  await t.test("approved ProductMapping column SELECT passes", async () => {
    const snapshot = makeSnapshot();
    snapshot.columns.push({
      table_name: "ProductMapping",
      column_name: "id",
      privilege_name: "SELECT",
      allowed: true,
    });
    snapshot.acls.push({
      object_type: "column",
      object_name: "ProductMapping.id",
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "SELECT",
      is_grantable: false,
    });
    assert.equal(
      (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
        .status,
      "PASS",
    );
  });
  await t.test("unapproved ProductMapping column SELECT is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.columns.push({
      table_name: "ProductMapping",
      column_name: "internalNote",
      privilege_name: "SELECT",
      allowed: true,
    });
    return rejected(
      snapshot,
      /unexpected effective column privilege: ProductMapping\.internalNote\.SELECT/,
    );
  });
  await t.test("approved ProductMapping INSERT and UPDATE columns pass", async () => {
    const snapshot = makeSnapshot();
    snapshot.columns.push(
      { table_name: "ProductMapping", column_name: "id", privilege_name: "INSERT", allowed: true },
      { table_name: "ProductMapping", column_name: "createdAt", privilege_name: "INSERT", allowed: true },
      { table_name: "ProductMapping", column_name: "status", privilege_name: "UPDATE", allowed: true },
    );
    snapshot.acls.push(
      { object_type: "column", object_name: "ProductMapping.id", owner_name: "postgres", grantee_name: target.role, grantor_name: "postgres", privilege_type: "INSERT", is_grantable: false },
      { object_type: "column", object_name: "ProductMapping.createdAt", owner_name: "postgres", grantee_name: target.role, grantor_name: "postgres", privilege_type: "INSERT", is_grantable: false },
      { object_type: "column", object_name: "ProductMapping.status", owner_name: "postgres", grantee_name: target.role, grantor_name: "postgres", privilege_type: "UPDATE", is_grantable: false },
    );
    assert.equal(
      (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target)).status,
      "PASS",
    );
  });
  await t.test("approved ProductMappingStatusEvent INSERT columns pass", async () => {
    const snapshot = makeSnapshot();
    snapshot.columns.push({
      table_name: "ProductMappingStatusEvent",
      column_name: "id",
      privilege_name: "INSERT",
      allowed: true,
    });
    snapshot.acls.push({
      object_type: "column",
      object_name: "ProductMappingStatusEvent.id",
      owner_name: "postgres",
      grantee_name: target.role,
      grantor_name: "postgres",
      privilege_type: "INSERT",
      is_grantable: false,
    });
    assert.equal(
      (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target)).status,
      "PASS",
    );
  });
  await t.test("unapproved ProductMappingStatusEvent INSERT column is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.columns.push({
      table_name: "ProductMappingStatusEvent",
      column_name: "internalNote",
      privilege_name: "INSERT",
      allowed: true,
    });
    return rejected(
      snapshot,
      /unexpected effective column privilege: ProductMappingStatusEvent\.internalNote\.INSERT/,
    );
  });
  await t.test("ProductMapping table-level SELECT remains rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.relations.push({
      table_name: "ProductMapping",
      relation_kind: "r",
      owner_name: "juchase",
      row_security_enabled: false,
      row_security_forced: false,
      privilege_name: "SELECT",
      allowed: true,
    });
    return rejected(
      snapshot,
      /unexpected effective table privilege: ProductMapping\.SELECT/,
    );
  });
  await t.test(
    "unapproved direct ProductMapping column ACL is rejected",
    () => {
      const snapshot = makeSnapshot();
      snapshot.acls.push({
        object_type: "column",
        object_name: "ProductMapping.internalNote",
        owner_name: "juchase",
        grantee_name: target.role,
        grantor_name: "juchase",
        privilege_type: "SELECT",
        is_grantable: false,
      });
      return rejected(
        snapshot,
        /unapproved runtime ACL: column ProductMapping\.internalNote SELECT/,
      );
    },
  );
});

test("database-owner and object-owner allowlists stay separate", async (t) => {
  await t.test("migration role is rejected as database owner", () => {
    const snapshot = makeSnapshot();
    snapshot.databases[0].owner_name = target.migrationRole;
    return rejected(
      snapshot,
      /database owner or effective CONNECT\/CREATE\/TEMP privilege is unsafe/,
    );
  });
  await t.test(
    "migration role is accepted as public object owner",
    async () => {
      const snapshot = makeSnapshot();
      for (const relation of snapshot.relations)
        relation.owner_name = target.migrationRole;
      for (const type of snapshot.types) type.owner_name = target.migrationRole;
      assert.equal(
        (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
          .status,
        "PASS",
      );
    },
  );
  await t.test(
    "migration role object ownership requires a non-admin migration role",
    () => {
      const snapshot = makeSnapshot();
      snapshot.relations[0].owner_name = target.migrationRole;
      snapshot.roles.find(
        (role) => role.role_name === target.migrationRole,
      ).is_superuser = true;
      return rejected(
        snapshot,
        /migration role has forbidden administrative attribute/,
      );
    },
  );
  await t.test("unknown object owner is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.relations[0].owner_name = "unknown_owner";
    return rejected(snapshot, /owner is outside the explicit allowlist/);
  });
  await t.test("runtime role cannot own a public object", () => {
    const snapshot = makeSnapshot();
    snapshot.relations[0].owner_name = target.role;
    return rejected(snapshot, /owner is outside the explicit allowlist/);
  });
});

test("global migration function defaults and post-migration function ACLs are distinct gates", async (t) => {
  await t.test("unsafe global default ACL for PUBLIC is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.migrationFunctionDefaults[0].public_execute = true;
    return rejected(
      snapshot,
      /migration role global function default ACL is unsafe/,
    );
  });
  await t.test("missing global default ACL entry is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.migrationFunctionDefaults[0].has_global_entry = false;
    return rejected(
      snapshot,
      /migration role global function default ACL is unsafe/,
    );
  });
  await t.test("empty or absent global default ACL is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.migrationFunctionDefaults[0].has_acl = false;
    return rejected(
      snapshot,
      /migration role global function default ACL is unsafe/,
    );
  });
  await t.test(
    "PUBLIC EXECUTE on a migrated public function is rejected",
    () => {
      const snapshot = makeSnapshot();
      snapshot.functions.push({
        function_name: "mf02_guard()",
        owner_name: target.migrationRole,
        can_execute: true,
        public_execute: true,
        runtime_direct_execute: false,
      });
      return rejected(snapshot, /PUBLIC function EXECUTE/);
    },
  );
  await t.test("direct runtime EXECUTE grant is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.functions.push({
      function_name: "mf02_guard()",
      owner_name: target.migrationRole,
      can_execute: true,
      public_execute: false,
      runtime_direct_execute: true,
    });
    return rejected(snapshot, /unexpected effective function EXECUTE/);
  });
  await t.test(
    "function without PUBLIC or runtime EXECUTE passes",
    async () => {
      const snapshot = makeSnapshot();
      snapshot.functions.push({
        function_name: "mf02_guard()",
        owner_name: target.migrationRole,
        can_execute: false,
        public_execute: false,
        runtime_direct_execute: false,
      });
      assert.equal(
        (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
          .status,
        "PASS",
      );
    },
  );
  await t.test("all three reviewed lock helpers are required", () => {
    const snapshot = makeSnapshot();
    snapshot.functions = snapshot.functions.filter(
      (fn) => fn.function_name !== "public.mf02_lock_insight_generation(text)",
    );
    return rejected(
      snapshot,
      /approved lock function signatures are missing or ambiguous/,
    );
  });
  await t.test(
    "only the three exact reviewed lock helpers may be executable by runtime",
    () => {
      const snapshot = makeSnapshot();
      snapshot.functions.push({
        function_name: "public.mf02_lock_insight_inputs(text)",
        owner_name: target.lockFunctionOwner,
        can_execute: true,
        public_execute: false,
        runtime_direct_execute: true,
        runtime_execute_grantable: false,
        runtime_execute_grantor: "postgres",
      });
      return rejected(snapshot, /unapproved lock function overload/);
    },
  );
  await t.test(
    "lock-function owner is not authorized to own any other function",
    () => {
      const snapshot = makeSnapshot();
      snapshot.functions.push({
        function_name: "public.unapproved_helper()",
        owner_name: target.lockFunctionOwner,
        can_execute: false,
        lock_owner_can_execute: false,
        public_execute: false,
        runtime_direct_execute: false,
      });
      return rejected(snapshot, /public function owner is outside/);
    },
  );
  await t.test(
    "approved function owner, grantor, and grant option are exact",
    async (t) => {
      await t.test("wrong owner rejected", () => {
        const snapshot = makeSnapshot();
        snapshot.functions[0].owner_name = target.migrationRole;
        return rejected(snapshot, /function owner is outside/);
      });
      await t.test(
        "approved signature ACL owner must also match the exact function owner",
        () => {
          const snapshot = makeSnapshot();
          snapshot.acls.find(
            (acl) =>
              acl.object_type === "function" &&
              acl.grantee_name === target.role,
          ).owner_name = target.migrationRole;
          return rejected(
            snapshot,
            /approved lock function ACL owner or grantor/,
          );
        },
      );
      await t.test("wrong grantor rejected", () => {
        const snapshot = makeSnapshot();
        snapshot.functions[0].runtime_execute_grantor = "unknown_grantor";
        return rejected(snapshot, /approved lock function EXECUTE contract/);
      });
      await t.test(
        "superuser grant command is attributed to the exact function owner",
        () => {
          const snapshot = makeSnapshot();
          snapshot.functions[0].runtime_execute_grantor = "postgres";
          snapshot.acls.find(
            (acl) =>
              acl.object_type === "function" &&
              acl.grantee_name === target.role,
          ).grantor_name = "postgres";
          return rejected(
            snapshot,
            /approved lock function EXECUTE contract|runtime ACL grantor/,
          );
        },
      );
      await t.test(
        "every direct runtime function ACL entry must use the exact owner grantor",
        () => {
          const snapshot = makeSnapshot();
          snapshot.acls.push({
            object_type: "function",
            object_name: target.lockFunction,
            owner_name: target.lockFunctionOwner,
            grantee_name: target.role,
            grantor_name: "postgres",
            privilege_type: "EXECUTE",
            is_grantable: false,
          });
          return rejected(
            snapshot,
            /approved lock function ACL owner or grantor/,
          );
        },
      );
      await t.test("grant option rejected", () => {
        const snapshot = makeSnapshot();
        snapshot.functions[0].runtime_execute_grantable = true;
        return rejected(snapshot, /approved lock function EXECUTE contract/);
      });
      await t.test("unsafe function configuration rejected", () => {
        const snapshot = makeSnapshot();
        snapshot.functions[0].function_settings = ["search_path=public"];
        return rejected(snapshot, /approved lock function EXECUTE contract/);
      });
    },
  );
  await t.test(
    "lock owner cannot receive source privileges outside its exact column list",
    () => {
      const snapshot = makeSnapshot();
      snapshot.lockOwnerPrivileges.find(
        (row) =>
          row.table_name === "Product" &&
          row.column_name === "unneededColumn" &&
          row.privilege_name === "UPDATE",
      ).allowed = true;
      return rejected(snapshot, /effective lock-owner privilege/);
    },
  );
  await t.test(
    "lock owner cannot receive table-level or extra type privileges",
    async (t) => {
      await t.test("table-level UPDATE rejected", () => {
        const snapshot = makeSnapshot();
        snapshot.lockOwnerRelations[0].allowed = true;
        return rejected(
          snapshot,
          /lock function owner has table-level privilege/,
        );
      });
      await t.test("non-required enum USAGE rejected", () => {
        const snapshot = makeSnapshot();
        snapshot.lockOwnerTypes.find(
          (row) => row.type_name === "DatasetType",
        ).can_use = true;
        return rejected(snapshot, /effective lock-owner type privilege/);
      });
    },
  );
  await t.test(
    "lock owner must own exactly the three reviewed functions",
    () => {
      const snapshot = makeSnapshot();
      snapshot.lockOwnerOwnedObjects.push({
        class_name: "pg_class",
        is_approved_function: false,
      });
      return rejected(snapshot, /must own only the exact approved functions/);
    },
  );
  await t.test("lock owner role membership is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.memberships.push({
      root_role: target.lockFunctionOwner,
      member_role: target.lockFunctionOwner,
      granted_role: "unexpected_role",
      inherit_option: false,
      set_option: false,
      admin_option: false,
    });
    return rejected(snapshot, /lock-owner role has direct\/reverse membership/);
  });
});

test("explicit direct ACL grants from allowlisted owners pass without grant options", async () => {
  const snapshot = makeSnapshot();
  snapshot.acls.push(
    {
      object_type: "database",
      object_name: target.database,
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "postgres",
      privilege_type: "CONNECT",
      is_grantable: false,
    },
    {
      object_type: "schema",
      object_name: "public",
      owner_name: "postgres",
      grantee_name: target.role,
      grantor_name: "postgres",
      privilege_type: "USAGE",
      is_grantable: false,
    },
    {
      object_type: "relation",
      object_name: "Dataset",
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "SELECT",
      is_grantable: false,
    },
    {
      object_type: "column",
      object_name: "DatasetProcessingStage.heartbeatAt",
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "postgres",
      privilege_type: "UPDATE",
      is_grantable: false,
    },
    {
      object_type: "type",
      object_name: "DatasetType",
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "USAGE",
      is_grantable: false,
    },
  );
  assert.equal(
    (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target)).status,
    "PASS",
  );
});

test("successful preflight authorization is bound to the exact Prisma client and target", async () => {
  const sections = queryNames.map((name) => makeSnapshot()[name]);
  let index = 0;
  const client = {
    async $queryRawUnsafe() {
      const rows = sections[index++];
      return [{ row_count: rows.length, rows }];
    },
  };
  const result = await verifyWorkerDatabasePreflight(
    createPrismaPreflightAdapter(client),
    target,
  );
  assert.equal(result.status, "PASS");
  assert.doesNotThrow(() =>
    assertWorkerCleanupAuthorization(
      result.cleanupAuthorization,
      client,
      target,
    ),
  );
  assert.throws(
    () =>
      assertWorkerCleanupAuthorization(result.cleanupAuthorization, {}, target),
    /exact client/,
  );
  assert.throws(
    () =>
      assertWorkerCleanupAuthorization(result.cleanupAuthorization, client, {
        ...target,
        database: "another_db",
      }),
    /authorized target/,
  );
});

test("two-client gate passes valid snapshots and prevents following DML after either preflight fails", async () => {
  const makeClient = (snapshot) => {
    const sections = queryNames.map((name) => snapshot[name]);
    let index = 0;
    return {
      async $queryRawUnsafe() {
        const rows = sections[index++];
        return [{ row_count: rows.length, rows }];
      },
    };
  };
  const valid = await verifyWorkerClientPreflights(
    [makeClient(makeSnapshot()), makeClient(makeSnapshot())],
    target,
  );
  assert.equal(valid.length, 2);
  assert.ok(valid.every((result) => result.status === "PASS"));

  const invalidSnapshot = makeSnapshot();
  invalidSnapshot.databases[0].can_create = true;
  let dmlCalls = 0;
  await assert.rejects(
    (async () => {
      await verifyWorkerClientPreflights(
        [makeClient(makeSnapshot()), makeClient(invalidSnapshot)],
        target,
      );
      dmlCalls += 1;
    })(),
    /CREATE\/TEMP privilege/,
  );
  assert.equal(
    dmlCalls,
    0,
    "a rejected second-client preflight prevents the subsequent fixture DML section",
  );
});

test("wrong database, role, address, port, schema, or PostgreSQL version fails closed", async (t) => {
  for (const [field, value] of Object.entries({
    database_name: "wrong_db",
    role_name: "wrong_role",
    server_address: "10.0.0.1",
    server_port: 5433,
    schema_name: "other",
    server_version_num: 170000,
  })) {
    await t.test(field, () => {
      const snapshot = makeSnapshot();
      snapshot.identity[0][field] = value;
      return rejected(snapshot, /connected server identity does not match/);
    });
  }
});

test("PUBLIC or another grant source cannot add an effective table privilege", () => {
  const snapshot = makeSnapshot();
  snapshot.relations.find(
    (row) => row.table_name === "Product" && row.privilege_name === "TRUNCATE",
  ).allowed = true;
  return rejected(
    snapshot,
    /unexpected effective table privilege: Product\.TRUNCATE/,
  );
});

test("composite _prisma_migrations element type PUBLIC USAGE is removed without enabling table access", async (t) => {
  await t.test("pre-cleanup effective PUBLIC USAGE is rejected", async () => {
    const snapshot = makeSnapshot();
    snapshot.types.push({
      type_name: "_prisma_migrations",
      owner_name: target.migrationRole,
      type_kind: "c",
      typelem: 0,
      can_use: true,
    });
    snapshot.acls.push({
      object_type: "type",
      object_name: "_prisma_migrations",
      owner_name: target.migrationRole,
      grantee_name: "PUBLIC",
      grantor_name: target.migrationRole,
      privilege_type: "USAGE",
      is_grantable: false,
    });
    await rejected(
      snapshot,
      /unexpected effective type USAGE: _prisma_migrations/,
    );
  });

  await t.test(
    "post-cleanup row type remains inaccessible and all migration-table DML remains denied",
    async () => {
      const snapshot = makeSnapshot();
      snapshot.types.push({
        type_name: "_prisma_migrations",
        owner_name: target.migrationRole,
        type_kind: "c",
        typelem: 0,
        can_use: false,
      });
      assert.ok(
        snapshot.relations
          .filter((row) => row.table_name === "_prisma_migrations")
          .every((row) => row.allowed === false),
      );
      assert.ok(
        snapshot.columns
          .filter((row) => row.table_name === "_prisma_migrations")
          .every((row) => row.allowed === false),
      );
      assert.equal(
        (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
          .status,
        "PASS",
      );
    },
  );
});

test("runtime role has no effective or direct access to Prisma migration history", async (t) => {
  const clean = makeSnapshot();
  assert.equal(
    (await verifyWorkerDatabasePreflight(fakeAdapter(clean), target)).status,
    "PASS",
  );
  assert.equal(
    clean.acls.some(
      (acl) =>
        acl.object_name === "_prisma_migrations" &&
        acl.grantee_name === target.role,
    ),
    false,
  );
  for (const privilege_name of tablePrivileges) {
    await t.test(`effective ${privilege_name}`, () => {
      const snapshot = makeSnapshot();
      snapshot.relations.find(
        (row) =>
          row.table_name === "_prisma_migrations" &&
          row.privilege_name === privilege_name,
      ).allowed = true;
      return rejected(
        snapshot,
        new RegExp(
          `unexpected effective table privilege: _prisma_migrations\\.${privilege_name}`,
        ),
      );
    });
  }
  await t.test("direct runtime ACL", () => {
    const snapshot = makeSnapshot();
    snapshot.acls.push({
      object_type: "relation",
      object_name: "_prisma_migrations",
      owner_name: target.migrationRole,
      grantee_name: target.role,
      grantor_name: target.migrationRole,
      privilege_type: "SELECT",
      is_grantable: false,
    });
    return rejected(
      snapshot,
      /unapproved runtime ACL: relation _prisma_migrations SELECT/,
    );
  });
  await t.test("effective runtime column ACL", () => {
    const snapshot = makeSnapshot();
    const column = snapshot.columns.find(
      (row) =>
        row.table_name === "_prisma_migrations" &&
        row.privilege_name === "SELECT",
    );
    column.allowed = true;
    return rejected(
      snapshot,
      /unexpected effective column privilege: _prisma_migrations\.id\.SELECT/,
    );
  });
});

test("mixed object ownership from the explicit allowlist is accepted", async () => {
  const snapshot = makeSnapshot();
  assert.equal(
    new Set([
      snapshot.databases[0].owner_name,
      snapshot.schemas[0].owner_name,
      ...snapshot.relations.map(({ owner_name }) => owner_name),
      ...snapshot.types.map(({ owner_name }) => owner_name),
    ]).size,
    2,
  );
  assert.equal(
    (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target)).status,
    "PASS",
  );
});

test("all administrative runtime role attributes are rejected", async (t) => {
  for (const attribute of [
    "is_superuser",
    "can_create_database",
    "can_create_role",
    "can_replicate",
    "bypasses_rls",
  ]) {
    await t.test(attribute, () => {
      const snapshot = makeSnapshot();
      snapshot.roles[0][attribute] = true;
      return rejected(snapshot, /forbidden administrative attribute/);
    });
  }
});

test("unreviewed role-level settings are rejected", () => {
  const snapshot = makeSnapshot();
  snapshot.roles[0].role_settings = ["search_path=public,other_schema"];
  return rejected(snapshot, /unreviewed role-level settings/);
});

test("direct and transitive membership and SET ROLE paths are rejected", async (t) => {
  for (const set_option of [false, true]) {
    await t.test(`set_option=${set_option}`, () => {
      const snapshot = makeSnapshot();
      snapshot.memberships.push({
        root_role: target.role,
        member_role: target.role,
        granted_role: "writer",
        depth: 1,
        inherit_option: false,
        set_option,
        admin_option: false,
      });
      return rejected(snapshot, /membership.*SET ROLE/);
    });
  }
  const transitive = makeSnapshot();
  transitive.memberships.push({
    root_role: target.role,
    member_role: "writer",
    granted_role: "adminish",
    depth: 2,
    inherit_option: true,
    set_option: true,
    admin_option: false,
  });
  await rejected(transitive, /membership.*SET ROLE/);
  const runtimeToMigrator = makeSnapshot();
  runtimeToMigrator.memberships.push({
    root_role: target.role,
    member_role: target.role,
    granted_role: target.migrationRole,
    depth: 1,
    inherit_option: true,
    set_option: true,
    admin_option: false,
  });
  await rejected(runtimeToMigrator, /membership.*SET ROLE/);
  const migratorToAdmin = makeSnapshot();
  migratorToAdmin.memberships.push({
    root_role: target.migrationRole,
    member_role: target.migrationRole,
    granted_role: "postgres",
    depth: 1,
    inherit_option: false,
    set_option: false,
    admin_option: false,
  });
  await rejected(migratorToAdmin, /membership.*SET ROLE/);
});

test("direct CONNECT to any database except the target is rejected", () => {
  const snapshot = makeSnapshot();

  snapshot.databases.push({
    database_name: "another_db",
    owner_name: "postgres",
    allow_connections: true,
    can_connect: true,
    runtime_direct_connect: true,
    lock_owner_direct_connect: false,
    can_create: false,
    can_create_temp: false,
    lock_owner_can_create: false,
    lock_owner_can_create_temp: false,
  });

  return rejected(
    snapshot,
    /runtime role has direct CONNECT grant to another database/,
  );
});

test("owner of an unrelated database is outside the object-owner target check", async () => {
  const snapshot = makeSnapshot();
  snapshot.databases.push({
    database_name: "unrelated",
    owner_name: "unrelated_owner",
    allow_connections: true,
    can_connect: false,
    can_create: false,
    can_create_temp: false,
  });
  snapshot.acls.push({
    object_type: "database",
    object_name: "unrelated",
    owner_name: "unrelated_owner",
    grantee_name: "someone_else",
    grantor_name: "unrelated_owner",
    privilege_type: "CONNECT",
    is_grantable: false,
  });
  assert.equal(
    (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target)).status,
    "PASS",
  );
});

test("TEMP privilege on the target or another database is rejected", () => {
  const snapshot = makeSnapshot();
  snapshot.databases[0].can_create_temp = true;
  return rejected(snapshot, /TEMP privilege/);
});

test("effective TEMPORARY on a non-target database is rejected while an all-clear catalog passes", async (t) => {
  await t.test(
    "all databases have no effective TEMPORARY privilege",
    async () => {
      const snapshot = makeSnapshot();
      assert.equal(
        snapshot.databases[0].can_create_temp,
        false,
        "target database remains clear",
      );
      snapshot.databases.push({
        database_name: "mf02_unrelated_db",
        owner_name: "postgres",
        allow_connections: true,
        can_connect: false,
        can_create: false,
        can_create_temp: false,
      });

      const result = await verifyWorkerDatabasePreflight(
        fakeAdapter(snapshot),
        target,
      );
      assert.equal(result.status, "PASS");
    },
  );

  await t.test(
    "PUBLIC TEMPORARY on a non-target database is allowed",
    async () => {
      const snapshot = makeSnapshot();

      snapshot.databases.push({
        database_name: "mf02_unrelated_db",
        owner_name: "postgres",
        allow_connections: true,
        can_connect: true,
        can_create: false,
        can_create_temp: true,
        runtime_direct_temp: false,
      });

      const result = await verifyWorkerDatabasePreflight(
        fakeAdapter(snapshot),
        target,
      );

      assert.equal(result.status, "PASS");
    },
  );
});

test("effective CREATE on a non-target database is rejected", () => {
  const snapshot = makeSnapshot();
  snapshot.databases.push({
    database_name: "mf02_unrelated_db",
    owner_name: "postgres",
    allow_connections: true,
    can_connect: false,
    can_create: true,
    can_create_temp: false,
  });
  return rejected(
    snapshot,
    /runtime role has CREATE privilege on database: mf02_unrelated_db/,
  );
});

test("database CREATE privilege is rejected", () => {
  const snapshot = makeSnapshot();
  snapshot.databases[0].can_create = true;
  return rejected(snapshot, /CREATE\/TEMP privilege/);
});

test("effective out-of-allowlist privileges and runtime grant options are rejected", async (t) => {
  await t.test(
    "PUBLIC CONNECT does not count as a direct runtime grant",
    async () => {
      const snapshot = makeSnapshot();

      snapshot.databases.push({
        database_name: "another_db",
        owner_name: "postgres",
        allow_connections: true,
        can_connect: true,
        runtime_direct_connect: false,
        lock_owner_direct_connect: false,
        can_create: false,
        can_create_temp: false,
        lock_owner_can_create: false,
        lock_owner_can_create_temp: false,
      });

      snapshot.acls.push({
        object_type: "database",
        object_name: "another_db",
        owner_name: "postgres",
        grantee_name: "PUBLIC",
        grantor_name: "postgres",
        privilege_type: "CONNECT",
        is_grantable: false,
      });

      const result = await verifyWorkerDatabasePreflight(
        fakeAdapter(snapshot),
        target,
      );

      assert.equal(result.status, "PASS");
    },
  );
  await t.test("grant option", () => {
    const snapshot = makeSnapshot();
    snapshot.acls.push({
      object_type: "relation",
      object_name: "Dataset",
      owner_name: "juchase",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "SELECT",
      is_grantable: true,
    });
    return rejected(snapshot, /grant option/);
  });
});

test("session_user must equal configured runtime role", () => {
  const snapshot = makeSnapshot();
  snapshot.identity[0].session_role_name = "unexpected_login";
  return rejected(snapshot, /connected server identity/);
});

test("membership granted in the reverse direction is rejected", () => {
  const snapshot = makeSnapshot();
  snapshot.memberships.push({
    member_role: "other_login",
    granted_role: target.role,
    inherit_option: false,
    set_option: true,
    admin_option: false,
  });
  return rejected(snapshot, /reverse membership/);
});

test("index ownership mismatch and incomplete catalog visibility fail closed", async (t) => {
  await t.test("index owner", () => {
    const snapshot = makeSnapshot();
    snapshot.relations.push({
      table_name: "Dataset_pkey",
      relation_kind: "i",
      owner_name: target.role,
      row_security_enabled: false,
      row_security_forced: false,
      privilege_name: "SELECT",
      allowed: false,
    });
    return rejected(snapshot, /owner is outside the explicit allowlist/);
  });
  await t.test("catalog visibility", () => {
    const snapshot = makeSnapshot();
    snapshot.catalogAccess.pop();
    return rejected(snapshot, /catalog visibility is incomplete/);
  });
});

test("database, schema, and object ownership must belong to the explicit mixed-owner allowlist", async (t) => {
  const cases = [
    (s) => {
      s.databases[0].owner_name = target.role;
    },
    (s) => {
      s.schemas[0].owner_name = "unknown_owner";
    },
    (s) => {
      s.relations[0].owner_name = "unknown_owner";
    },
    (s) => {
      s.types[0].owner_name = "unknown_owner";
    },
    (s) => {
      s.functions.push({
        function_name: "public.f()",
        owner_name: "unknown_owner",
        can_execute: false,
      });
    },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    await t.test(`owner case ${i + 1}`, () => {
      const snapshot = makeSnapshot();
      cases[i](snapshot);
      return rejected(snapshot, /owner/);
    });
  }
});

test("pg_database_owner is accepted only for public when the database owner is allowlisted", async (t) => {
  const acceptedCases = [
    ["juchase schema and database owners", "juchase", "juchase"],
    ["postgres schema and database owners", "postgres", "postgres"],
    [
      "public schema uses pg_database_owner with juchase database owner",
      "pg_database_owner",
      "juchase",
    ],
    [
      "public schema uses pg_database_owner with postgres database owner",
      "pg_database_owner",
      "postgres",
    ],
  ];
  for (const [label, schemaOwner, databaseOwner] of acceptedCases) {
    await t.test(label, async () => {
      const snapshot = makeSnapshot();
      snapshot.schemas[0].owner_name = schemaOwner;
      snapshot.databases[0].owner_name = databaseOwner;
      assert.equal(
        (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
          .status,
        "PASS",
      );
    });
  }

  await t.test(
    "pg_database_owner is rejected when the database owner is outside the allowlist",
    () => {
      const snapshot = makeSnapshot();
      snapshot.schemas[0].owner_name = "pg_database_owner";
      snapshot.databases[0].owner_name = "unknown_owner";
      return rejected(
        snapshot,
        /database owner or effective CONNECT\/CREATE\/TEMP privilege is unsafe/,
      );
    },
  );

  await t.test("unknown public schema owner remains rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.schemas[0].owner_name = "unknown_owner";
    return rejected(
      snapshot,
      /public schema owner or effective USAGE\/CREATE privilege is unsafe/,
    );
  });

  await t.test(
    "pg_database_owner is rejected on a schema other than public",
    () => {
      const snapshot = makeSnapshot();
      snapshot.schemas.push({
        schema_name: "private",
        owner_name: "pg_database_owner",
        can_use: false,
        can_create: false,
      });
      return rejected(
        snapshot,
        /pg_database_owner is only allowed for the public schema/,
      );
    },
  );

  await t.test(
    "public schema pg_database_owner ownership and grantor are accepted for runtime USAGE",
    async () => {
      const snapshot = makeSnapshot();
      const initialAclCount = snapshot.acls.length;
      snapshot.schemas[0].owner_name = "pg_database_owner";
      snapshot.databases[0].owner_name = "juchase";
      snapshot.acls.push(
        {
          object_type: "schema",
          object_name: "public",
          owner_name: "pg_database_owner",
          grantee_name: "pg_database_owner",
          grantor_name: "pg_database_owner",
          privilege_type: "USAGE",
          is_grantable: false,
        },
        {
          object_type: "schema",
          object_name: "public",
          owner_name: "pg_database_owner",
          grantee_name: target.role,
          grantor_name: "pg_database_owner",
          privilege_type: "USAGE",
          is_grantable: false,
        },
      );
      const result = await verifyWorkerDatabasePreflight(
        fakeAdapter(snapshot),
        target,
      );
      assert.equal(result.status, "PASS");
      assert.equal(result.checkedAclEntries, initialAclCount + 2);
    },
  );

  await t.test(
    "pg_database_owner grantor is not accepted for non-public ACL objects",
    () => {
      const snapshot = makeSnapshot();
      snapshot.acls.push({
        object_type: "relation",
        object_name: "Dataset",
        owner_name: "juchase",
        grantee_name: target.role,
        grantor_name: "pg_database_owner",
        privilege_type: "SELECT",
        is_grantable: false,
      });
      return rejected(
        snapshot,
        /runtime ACL grantor is outside the explicit object-owner allowlist/,
      );
    },
  );

  await t.test(
    "pg_database_owner is not accepted for ACL objects other than public schema",
    async (t) => {
      const objects = [
        ["table", "relation", "Dataset"],
        ["sequence", "sequence", "Review_id_seq"],
        ["function", "function", "public.mf02_helper()"],
        ["type", "type", "DatasetType"],
        ["target database", "database", target.database],
      ];
      for (const [label, object_type, object_name] of objects) {
        await t.test(label, () => {
          const snapshot = makeSnapshot();
          snapshot.acls.push({
            object_type,
            object_name,
            owner_name: "pg_database_owner",
            grantee_name: target.role,
            grantor_name: "juchase",
            privilege_type: "SELECT",
            is_grantable: false,
          });
          return rejected(
            snapshot,
            /object ACL owner is outside the explicit allowlist/,
          );
        });
      }
    },
  );

  await t.test("unknown ACL owner remains rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.acls.push({
      object_type: "relation",
      object_name: "Dataset",
      owner_name: "unknown_owner",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "SELECT",
      is_grantable: false,
    });
    return rejected(
      snapshot,
      /object ACL owner is outside the explicit allowlist/,
    );
  });

  await t.test(
    "runtime grantee with an unapproved ACL privilege remains rejected",
    () => {
      const snapshot = makeSnapshot();
      snapshot.acls.push({
        object_type: "schema",
        object_name: "public",
        owner_name: "pg_database_owner",
        grantee_name: target.role,
        grantor_name: "juchase",
        privilege_type: "CREATE",
        is_grantable: false,
      });
      return rejected(snapshot, /unapproved runtime ACL/);
    },
  );

  await t.test(
    "runtime grantee with an unallowlisted grantor remains rejected",
    () => {
      const snapshot = makeSnapshot();
      snapshot.schemas[0].owner_name = "pg_database_owner";
      snapshot.acls.push({
        object_type: "schema",
        object_name: "public",
        owner_name: "pg_database_owner",
        grantee_name: target.role,
        grantor_name: "unknown_owner",
        privilege_type: "USAGE",
        is_grantable: false,
      });
      return rejected(
        snapshot,
        /runtime ACL grantor is outside the explicit object-owner allowlist/,
      );
    },
  );

  await t.test("grant option on an allowed schema ACL remains rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.schemas[0].owner_name = "pg_database_owner";
    snapshot.acls.push({
      object_type: "schema",
      object_name: "public",
      owner_name: "pg_database_owner",
      grantee_name: target.role,
      grantor_name: "juchase",
      privilege_type: "USAGE",
      is_grantable: true,
    });
    return rejected(snapshot, /runtime grant option is not allowed/);
  });

  await t.test("PUBLIC effective privilege remains rejected", () => {
    const snapshot = makeSnapshot();
    const row = snapshot.relations.find(
      (item) =>
        item.table_name === "User" && item.privilege_name === "TRUNCATE",
    );
    row.allowed = true;
    snapshot.acls.push({
      object_type: "relation",
      object_name: "User",
      owner_name: "juchase",
      grantee_name: "PUBLIC",
      grantor_name: "juchase",
      privilege_type: "TRUNCATE",
      is_grantable: false,
    });
    return rejected(snapshot, /unexpected effective table privilege/);
  });
});

test("user trigger ownership is enforced while built-in internal FK triggers are recognized", async (t) => {
  await t.test("user trigger function mismatch", () => {
    const snapshot = makeSnapshot();
    snapshot.triggers.push({
      trigger_name: "user_trigger",
      table_owner: "juchase",
      function_owner: target.role,
      function_schema: "public",
      function_name: "user_fn",
      is_internal: false,
    });
    return rejected(snapshot, /trigger or trigger function ownership mismatch/);
  });
  await t.test("system RI trigger on owned table", async () => {
    const snapshot = makeSnapshot();
    snapshot.triggers.push({
      trigger_name: "RI_ConstraintTrigger",
      table_owner: "juchase",
      function_owner: "postgres",
      function_schema: "pg_catalog",
      function_name: "RI_FKey_check_ins",
      is_internal: true,
    });
    assert.equal(
      (await verifyWorkerDatabasePreflight(fakeAdapter(snapshot), target))
        .status,
      "PASS",
    );
  });
});

test("CREATE on public or another schema is rejected", () => {
  const snapshot = makeSnapshot();
  snapshot.schemas[0].can_create = true;
  return rejected(snapshot, /CREATE/);
});

test("UPDATE on any unapproved column is rejected", () => {
  const snapshot = makeSnapshot();
  snapshot.columns.push({
    table_name: "Product",
    column_name: "name",
    privilege_name: "UPDATE",
    allowed: true,
  });
  return rejected(
    snapshot,
    /unexpected effective column privilege: Product\.name\.UPDATE/,
  );
});

test("TRUNCATE, REFERENCES, TRIGGER, and MAINTAIN are rejected", async (t) => {
  for (const privilege of ["TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"]) {
    await t.test(privilege, () => {
      const snapshot = makeSnapshot();
      snapshot.relations.find(
        (row) => row.table_name === "User" && row.privilege_name === privilege,
      ).allowed = true;
      return rejected(
        snapshot,
        new RegExp(`unexpected effective table privilege: User\\.${privilege}`),
      );
    });
  }
});

test("extra function, type, or sequence privilege is rejected", async (t) => {
  const cases = [
    (s) =>
      s.functions.push({
        function_name: "mf02_helper()",
        owner_name: "juchase",
        can_execute: true,
      }),
    (s) =>
      s.types.push({
        type_name: "UnneededEnum",
        owner_name: "juchase",
        type_kind: "e",
        can_use: true,
      }),
    (s) =>
      s.sequences.push({
        sequence_name: "unused_seq",
        owner_name: "juchase",
        privilege_name: "USAGE",
        allowed: true,
      }),
  ];
  for (let i = 0; i < cases.length; i += 1) {
    await t.test(`object privilege case ${i + 1}`, () => {
      const snapshot = makeSnapshot();
      cases[i](snapshot);
      return rejected(
        snapshot,
        /unexpected effective (function|type|sequence)/,
      );
    });
  }
});

test("RLS, forced RLS, or a public policy is rejected", async (t) => {
  for (const alter of [
    (s) => {
      s.relations[0].row_security_enabled = true;
    },
    (s) => {
      s.relations[0].row_security_forced = true;
    },
    (s) => {
      s.policies.push({
        schema_name: "public",
        table_name: "Dataset",
        policy_name: "p",
        cmd: "ALL",
      });
    },
  ]) {
    await t.test("RLS evidence", () => {
      const snapshot = makeSnapshot();
      alter(snapshot);
      return rejected(snapshot, /(RLS is enabled|policy inventory)/);
    });
  }
});

test("missing sections, query errors, malformed envelope, or truncated catalog fail closed", async (t) => {
  await t.test("missing section", () => {
    const snapshot = makeSnapshot();
    delete snapshot.functions;
    return rejected(snapshot, /missing fake catalog section/);
  });
  await t.test("query error", () =>
    assert.rejects(
      verifyWorkerDatabasePreflight(
        fakeAdapter(makeSnapshot(), { throwOn: "functions" }),
        target,
      ),
      /synthetic catalog query failure/,
    ),
  );
  await t.test("truncated row count", () =>
    assert.rejects(
      verifyWorkerDatabasePreflight(
        fakeAdapter(makeSnapshot(), { truncateOn: "relations" }),
        target,
      ),
      /incomplete or truncated/,
    ),
  );
  await t.test("malformed envelope", () =>
    assert.rejects(
      verifyWorkerDatabasePreflight(
        fakeAdapter(makeSnapshot(), { malformedOn: "policies" }),
        target,
      ),
      /incomplete or truncated/,
    ),
  );
});

test("missing or over-privileged roles fail closed", async (t) => {
  await t.test("missing runtime role", () => {
    const snapshot = makeSnapshot();
    snapshot.roles = snapshot.roles.filter(
      (role) => role.role_name !== target.role,
    );
    return rejected(snapshot, /role inventory is incomplete/);
  });
  await t.test("superuser", () => {
    const snapshot = makeSnapshot();
    snapshot.roles[0].is_superuser = true;
    return rejected(snapshot, /forbidden administrative attribute/);
  });
  await t.test("INHERIT is rejected", () => {
    const snapshot = makeSnapshot();
    snapshot.roles[0].inherits_roles = true;
    return rejected(snapshot, /must not inherit role privileges/);
  });
});
