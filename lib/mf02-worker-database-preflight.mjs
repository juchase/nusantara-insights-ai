import { MF02_INTEGRATION_TARGET } from "./mf02-integration-target.mjs";

const REQUIRED_TABLES = Object.freeze([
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
]);

const TABLE_PRIVILEGES = Object.freeze([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
  "MAINTAIN",
]);
const COLUMN_PRIVILEGES = Object.freeze([
  "SELECT",
  "INSERT",
  "UPDATE",
  "REFERENCES",
]);
const RUNTIME_TYPES = Object.freeze([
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
]);
const UPDATE_COLUMNS = Object.freeze({
  DatasetProcessingStage: Object.freeze([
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
  ]),
  DatasetProcessingStageAttempt: Object.freeze([
    "status",
    "terminal",
    "finishedAt",
    "errorCategory",
  ]),
  NotificationOutbox: Object.freeze([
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
  ]),
  NotificationOutboxAttempt: Object.freeze([
    "status",
    "terminal",
    "finishedAt",
    "errorCategory",
  ]),
});

const TARGET = MF02_INTEGRATION_TARGET;
const ALLOWED_DATABASE_OWNERS = TARGET.allowedDatabaseOwners;
const ALLOWED_OBJECT_OWNERS = TARGET.allowedObjectOwners;
const LOCK_FUNCTION_OWNER = TARGET.lockFunctionOwner;
const LOCK_FUNCTION = TARGET.lockFunction;
const LOCK_FUNCTION_SIGNATURES = Object.freeze([
  LOCK_FUNCTION,
  "public.mf02_lock_insight_generation(text)",
  "public.mf02_apply_insight_lifecycle(text,jsonb)",
]);
const LOCK_FUNCTION_SET = new Set(LOCK_FUNCTION_SIGNATURES);
const LOCK_FUNCTION_PREFIXES = Object.freeze([
  "public.mf02_lock_insight_inputs(",
  "public.mf02_lock_insight_generation(",
  "public.mf02_apply_insight_lifecycle(",
]);

const LOCK_FUNCTION_SELECT_COLUMNS = Object.freeze({
  Product: Object.freeze(["id", "name", "userId", "datasetId"]),
  Dataset: Object.freeze(["id", "ownerUserId", "type", "status"]),
  ProductMapping: Object.freeze([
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
  ]),
  Sales: Object.freeze(["id", "productId"]),
  Prediction: Object.freeze(["id", "productId", "freq"]),
  ForecastModelSelection: Object.freeze(["id", "productId", "frequency"]),
  Review: Object.freeze(["id", "productId"]),
  KeywordSummary: Object.freeze(["id", "productId"]),
  Insight: Object.freeze([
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
  ]),
});

const LOCK_FUNCTION_INSERT_COLUMNS = Object.freeze({
  Insight: Object.freeze([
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
  ]),
});

const LOCK_FUNCTION_UPDATE_COLUMNS = Object.freeze({
  Product: Object.freeze(["id"]),
  Dataset: Object.freeze(["id"]),
  ProductMapping: Object.freeze(["id"]),
  Sales: Object.freeze(["id"]),
  Prediction: Object.freeze(["id"]),
  ForecastModelSelection: Object.freeze(["id"]),
  Review: Object.freeze(["id"]),
  KeywordSummary: Object.freeze(["id"]),
  Insight: Object.freeze([
    "id",
    "isActive",
    "isStale",
    "staleAt",
    "staleReason",
    "updatedAt",
  ]),
});

// Static, read-only catalog queries. Each query is wrapped in a JSON envelope
// with a row count so a truncated adapter response is detectable.
const QUERIES = Object.freeze({
  identity: `SELECT current_database() AS database_name, current_user AS role_name, session_user AS session_role_name,
    host(inet_server_addr()) AS server_address, inet_server_port() AS server_port,
    current_schema() AS schema_name, current_setting('server_version_num')::integer AS server_version_num`,
  databases: `SELECT d.datname AS database_name, pg_get_userbyid(d.datdba) AS owner_name,
    d.datallowconn AS allow_connections,
    has_database_privilege(current_user, d.oid, 'CONNECT') AS can_connect,
    EXISTS (
      SELECT 1 FROM aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) x
      WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
        AND x.privilege_type = 'CONNECT'
    ) AS runtime_direct_connect,
    has_database_privilege(current_user, d.oid, 'CREATE') AS can_create,
    has_database_privilege(current_user, d.oid, 'TEMPORARY') AS can_create_temp,
    has_database_privilege($3, d.oid, 'CONNECT') AS lock_owner_can_connect,
    EXISTS (
      SELECT 1 FROM aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) x
      WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $3)
        AND x.privilege_type = 'CONNECT'
    ) AS lock_owner_direct_connect,
    EXISTS (
      SELECT 1
      FROM aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) x
      WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
        AND x.privilege_type = 'TEMPORARY'
    ) AS runtime_direct_temp,
    EXISTS (
      SELECT 1
      FROM aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) x
      WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $3)
        AND x.privilege_type = 'TEMPORARY'
    ) AS lock_owner_direct_temp,
    has_database_privilege($3, d.oid, 'CREATE') AS lock_owner_can_create,
    has_database_privilege($3, d.oid, 'TEMPORARY') AS lock_owner_can_create_temp
    FROM pg_database d`,
  schemas: `SELECT n.nspname AS schema_name, pg_get_userbyid(n.nspowner) AS owner_name,
    has_schema_privilege(current_user, n.oid, 'USAGE') AS can_use,
    has_schema_privilege(current_user, n.oid, 'CREATE') AS can_create,
    has_schema_privilege($3, n.oid, 'USAGE') AS lock_owner_can_use,
    has_schema_privilege($3, n.oid, 'CREATE') AS lock_owner_can_create
    FROM pg_namespace n`,
  relations: `SELECT c.relname AS table_name, c.relkind AS relation_kind,
    pg_get_userbyid(c.relowner) AS owner_name,
    c.relrowsecurity AS row_security_enabled, c.relforcerowsecurity AS row_security_forced,
    p.privilege_name, has_table_privilege(current_user, c.oid, p.privilege_name) AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ${TABLE_PRIVILEGES.map((p) => `('${p}')`).join(", ")}) AS p(privilege_name)
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','i','I')`,
  columns: `SELECT c.relname AS table_name, a.attname AS column_name,
    p.privilege_name, has_column_privilege(current_user, c.oid, a.attnum, p.privilege_name) AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    CROSS JOIN (VALUES ${COLUMN_PRIVILEGES.map((p) => `('${p}')`).join(", ")}) AS p(privilege_name)
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')`,
  types: `SELECT t.typname AS type_name, pg_get_userbyid(t.typowner) AS owner_name,
    t.typtype AS type_kind, has_type_privilege(current_user, t.oid, 'USAGE') AS can_use
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype <> 'p' AND t.typelem = 0`,
  sequences: `SELECT c.relname AS sequence_name, pg_get_userbyid(c.relowner) AS owner_name,
    p.privilege_name, has_sequence_privilege(current_user, c.oid, p.privilege_name) AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('USAGE'), ('SELECT'), ('UPDATE')) AS p(privilege_name)
    WHERE n.nspname = 'public' AND c.relkind = 'S'`,
  functions: `SELECT CASE WHEN p.oid = to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
        THEN 'public.mf02_lock_insight_inputs(jsonb)'
      WHEN p.oid = to_regprocedure('public.mf02_lock_insight_generation(text)')
        THEN 'public.mf02_lock_insight_generation(text)'
      WHEN p.oid = to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')
        THEN 'public.mf02_apply_insight_lifecycle(text,jsonb)'
      ELSE 'public.' || quote_ident(p.proname) || '(' || pg_get_function_identity_arguments(p.oid) || ')'
    END AS function_name,
    pg_get_userbyid(p.proowner) AS owner_name, p.prosecdef AS security_definer,
    p.proconfig AS function_settings, l.lanname AS language_name,
    has_function_privilege(current_user, p.oid, 'EXECUTE') AS can_execute,
    has_function_privilege($3, p.oid, 'EXECUTE') AS lock_owner_can_execute,
    EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
      WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS public_execute,
    EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
      WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
        AND x.privilege_type = 'EXECUTE') AS runtime_direct_execute,
    EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
      WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
        AND x.privilege_type = 'EXECUTE' AND x.is_grantable) AS runtime_execute_grantable,
    (SELECT pg_get_userbyid(x.grantor) FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
      WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
        AND x.privilege_type = 'EXECUTE' LIMIT 1) AS runtime_execute_grantor
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname = 'public'`,
  lockOwnerPrivileges: `SELECT c.relname AS table_name, a.attname AS column_name,
      p.privilege_name, has_column_privilege($3, c.oid, a.attnum, p.privilege_name) AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) AS p(privilege_name)
    WHERE n.nspname = 'public' AND c.relname IN
      ('Product','Dataset','ProductMapping','Sales','Prediction','ForecastModelSelection','Review','KeywordSummary','Insight')
      AND c.relkind IN ('r','p')`,
  lockOwnerRelations: `SELECT c.relname AS table_name, p.privilege_name,
      has_table_privilege($3,c.oid,p.privilege_name) AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN (VALUES ${TABLE_PRIVILEGES.map((p) => `('${p}')`).join(", ")}) AS p(privilege_name)
    WHERE n.nspname='public' AND c.relname IN
      ('Product','Dataset','ProductMapping','Sales','Prediction','ForecastModelSelection','Review','KeywordSummary','Insight')
      AND c.relkind IN ('r','p')`,
  lockOwnerTypes: `SELECT t.typname AS type_name,
      has_type_privilege($3,t.oid,'USAGE') AS can_use
    FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' AND t.typtype <> 'p' AND t.typelem=0`,
  lockOwnerOwnedObjects: `SELECT d.classid::regclass::text AS class_name,
      d.objid::oid = ANY(ARRAY[
        to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')::oid,
        to_regprocedure('public.mf02_lock_insight_generation(text)')::oid,
        to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')::oid
      ]) AS is_approved_function
    FROM pg_shdepend d
    WHERE d.refclassid='pg_authid'::regclass
      AND d.refobjid=(SELECT oid FROM pg_roles WHERE rolname=$3)
      AND d.deptype='o'`,
  roles: `SELECT r.rolname AS role_name, r.rolcanlogin AS can_login,
    r.rolsuper AS is_superuser, r.rolcreatedb AS can_create_database,
    r.rolcreaterole AS can_create_role, r.rolreplication AS can_replicate,
    r.rolbypassrls AS bypasses_rls, r.rolinherit AS inherits_roles,
    r.rolconfig AS role_settings
    FROM pg_roles r WHERE r.rolname IN (session_user, current_user, $1, $2, $3)`,
  memberships: `WITH RECURSIVE roots AS (
      SELECT oid, rolname FROM pg_roles WHERE rolname IN (session_user, current_user, $1, $2, $3)
    ), walk(root_oid, role_oid, path) AS (
      SELECT oid, oid, ARRAY[oid]::oid[] FROM roots
      UNION ALL
      SELECT w.root_oid, CASE WHEN m.member = w.role_oid THEN m.roleid ELSE m.member END,
        w.path || CASE WHEN m.member = w.role_oid THEN m.roleid ELSE m.member END
      FROM walk w JOIN pg_auth_members m
        ON (m.member = w.role_oid OR m.roleid = w.role_oid)
       AND (CASE WHEN m.member = w.role_oid THEN m.roleid ELSE m.member END) <> ALL(w.path)
    )
    SELECT DISTINCT root.rolname AS root_role, member.rolname AS member_role,
      granted.rolname AS granted_role, m.inherit_option, m.set_option, m.admin_option
    FROM walk w JOIN roots root ON root.oid = w.root_oid
      JOIN pg_auth_members m ON m.member = w.role_oid OR m.roleid = w.role_oid
      JOIN pg_roles member ON member.oid = m.member
      JOIN pg_roles granted ON granted.oid = m.roleid
    ORDER BY root.rolname, member.rolname, granted.rolname, m.inherit_option, m.set_option, m.admin_option`,
  migrationFunctionDefaults: `SELECT r.rolname AS migration_role_name,
      (d.oid IS NOT NULL) AS has_global_entry,
      (d.defaclacl IS NOT NULL) AS has_acl,
      EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) x
        WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS public_execute,
      EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) x
        WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
          AND x.privilege_type = 'EXECUTE') AS runtime_execute,
      EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) x
        WHERE x.grantee <> r.oid AND x.privilege_type = 'EXECUTE') AS non_owner_execute
    FROM pg_roles r LEFT JOIN pg_default_acl d
      ON d.defaclrole = r.oid AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f'
    WHERE r.rolname = $2`,
  acls: `SELECT object_type, object_name, owner_name, grantee_name, grantor_name,
      privilege_type, is_grantable
    FROM (
      SELECT 'database'::text AS object_type, d.datname::text AS object_name,
        pg_get_userbyid(d.datdba) AS owner_name,
        CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END AS grantee_name,
        pg_get_userbyid(x.grantor) AS grantor_name, x.privilege_type, x.is_grantable
      FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) x
      UNION ALL
      SELECT 'schema', n.nspname, pg_get_userbyid(n.nspowner),
        CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
        pg_get_userbyid(x.grantor), x.privilege_type, x.is_grantable
      FROM pg_namespace n CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) x
      WHERE n.nspname = 'public'
      UNION ALL
      SELECT CASE WHEN c.relkind = 'S' THEN 'sequence' ELSE 'relation' END,
        c.relname, pg_get_userbyid(c.relowner),
        CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
        pg_get_userbyid(x.grantor), x.privilege_type, x.is_grantable
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) x
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
      UNION ALL
      SELECT 'column', c.relname || '.' || a.attname, pg_get_userbyid(c.relowner),
        CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
        pg_get_userbyid(x.grantor), x.privilege_type, x.is_grantable
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        CROSS JOIN LATERAL aclexplode(a.attacl) x
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
      UNION ALL
      SELECT 'type', t.typname, pg_get_userbyid(t.typowner),
        CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
        pg_get_userbyid(x.grantor), x.privilege_type, x.is_grantable
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) x
      WHERE n.nspname = 'public' AND t.typtype <> 'p' AND t.typelem = 0
      UNION ALL
      SELECT 'function', CASE WHEN p.oid = to_regprocedure('public.mf02_lock_insight_inputs(jsonb)')
          THEN 'public.mf02_lock_insight_inputs(jsonb)'
          WHEN p.oid = to_regprocedure('public.mf02_lock_insight_generation(text)')
            THEN 'public.mf02_lock_insight_generation(text)'
          WHEN p.oid = to_regprocedure('public.mf02_apply_insight_lifecycle(text,jsonb)')
            THEN 'public.mf02_apply_insight_lifecycle(text,jsonb)'
          ELSE 'public.' || quote_ident(p.proname) || '(' || pg_get_function_identity_arguments(p.oid) || ')'
        END, pg_get_userbyid(p.proowner),
        CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
        pg_get_userbyid(x.grantor), x.privilege_type, x.is_grantable
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
      WHERE n.nspname = 'public'
    ) acl_rows`,
  catalogAccess: `SELECT c.relname AS catalog_name,
      has_table_privilege(current_user, c.oid, 'SELECT') AS can_read
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'pg_catalog' AND c.relname IN
      ('pg_database','pg_namespace','pg_class','pg_attribute','pg_type','pg_proc','pg_roles','pg_auth_members','pg_policy','pg_policies','pg_trigger','pg_default_acl','pg_shdepend')`,
  policies: `SELECT schemaname AS schema_name, tablename AS table_name, policyname AS policy_name,
    permissive, roles, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public'`,
  triggers: `SELECT t.tgname AS trigger_name, c.relname AS table_name,
      pg_get_userbyid(c.relowner) AS table_owner, p.proname AS function_name,
      pg_get_userbyid(p.proowner) AS function_owner, pn.nspname AS function_schema,
      t.tgenabled AS enabled_state,
      t.tgisinternal AS is_internal
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
      JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE n.nspname = 'public'`,
});

const SYSTEM_SCHEMAS = new Set(["pg_catalog", "information_schema"]);
const PRIVILEGE_REQUIRED_TABLES = new Set(
  REQUIRED_TABLES.filter((table) => table !== "_prisma_migrations"),
);
const RUNTIME_SOURCE_TABLE_PRIVILEGES = Object.freeze({
  Prediction: new Set(["SELECT", "INSERT", "DELETE"]),
  ForecastModelSelection: new Set(["SELECT", "INSERT", "UPDATE"]),
});
const RUNTIME_SOURCE_COLUMN_PRIVILEGES = Object.freeze({
  Prediction: new Set(["SELECT", "INSERT"]),
  ForecastModelSelection: new Set(["SELECT", "INSERT", "UPDATE"]),
});
const RUNTIME_PRODUCT_MAPPING_SELECT_COLUMNS = new Set([
  "id",
  "ownerUserId",
  "reviewProductId",
  "salesProductId",
  "reviewDatasetId",
  "salesDatasetId",
  "version",
  "lastValidatedAt",
  "lastValidatedByUserId",
  "status",
  "createdByUserId",
  "createdAt",
  "updatedAt",
]);
const RUNTIME_PRODUCT_MAPPING_INSERT_COLUMNS = new Set([
  "id",
  "ownerUserId",
  "reviewDatasetId",
  "salesDatasetId",
  "reviewProductId",
  "salesProductId",
  "status",
  "version",
  "createdByUserId",
  "createdAt",
  "updatedAt",
]);
const RUNTIME_PRODUCT_MAPPING_UPDATE_COLUMNS = new Set(["status", "updatedAt"]);
const RUNTIME_PRODUCT_MAPPING_STATUS_EVENT_INSERT_COLUMNS = new Set([
  "id",
  "productMappingId",
  "ownerUserId",
  "actorUserId",
  "actorType",
  "fromStatus",
  "toStatus",
  "reason",
  "mappingVersion",
]);
const cleanupAuthorizations = new WeakMap();
const preflightAdapters = new WeakMap();

function fail(message) {
  throw new Error(`MF02_DATABASE_PREFLIGHT_NO_GO:${message}`);
}

function assertTarget(target) {
  if (!target || typeof target !== "object")
    fail("expected target is required");
  for (const key of ["host", "database", "role", "schema"]) {
    if (typeof target[key] !== "string" || !target[key])
      fail(`expected target ${key} is required`);
  }
  if (
    !Number.isInteger(target.port) ||
    !Number.isInteger(target.serverVersionNum)
  )
    fail("expected port and PostgreSQL version are required");
  if (
    target.host !== TARGET.host ||
    target.serverAddress !== TARGET.serverAddress ||
    target.port !== TARGET.port ||
    target.database !== TARGET.database ||
    target.role !== TARGET.role ||
    target.schema !== TARGET.schema ||
    target.serverVersionNum !== TARGET.serverVersionNum ||
    target.migrationRole !== TARGET.migrationRole ||
    target.lockFunctionOwner !== LOCK_FUNCTION_OWNER ||
    target.lockFunction !== LOCK_FUNCTION
  ) {
    fail("target does not match the single authorized MF-02 test target");
  }
  const exactAllowlist = (actual, expected) =>
    Array.isArray(actual) &&
    actual.length === expected.length &&
    new Set(actual).size === expected.length &&
    expected.every((owner) => actual.includes(owner));
  if (
    typeof target.migrationRole !== "string" ||
    !target.migrationRole ||
    typeof target.lockFunctionOwner !== "string" ||
    !target.lockFunctionOwner ||
    typeof target.lockFunction !== "string" ||
    !target.lockFunction ||
    target.migrationRole === target.role ||
    target.lockFunctionOwner === target.role ||
    target.lockFunctionOwner === target.migrationRole ||
    !exactAllowlist(target.allowedDatabaseOwners, ALLOWED_DATABASE_OWNERS) ||
    !exactAllowlist(target.allowedObjectOwners, ALLOWED_OBJECT_OWNERS) ||
    target.allowedDatabaseOwners.includes(target.role) ||
    target.allowedDatabaseOwners.includes(target.migrationRole) ||
    target.allowedObjectOwners.includes(target.role) ||
    target.allowedObjectOwners.includes(target.lockFunctionOwner) ||
    !target.allowedObjectOwners.includes(target.migrationRole)
  ) {
    fail(
      "explicit database/object-owner allowlists or migration role are invalid",
    );
  }
}

function rowsFromEnvelope(name, result) {
  if (!Array.isArray(result) || result.length !== 1)
    fail(`${name} catalog envelope is missing or ambiguous`);
  const envelope = result[0];
  if (
    !envelope ||
    !Number.isInteger(Number(envelope.row_count)) ||
    !Array.isArray(envelope.rows) ||
    Number(envelope.row_count) !== envelope.rows.length
  )
    fail(`${name} catalog result is incomplete or truncated`);
  return envelope.rows;
}

async function readCatalog(adapter, name, query, target) {
  const sql = `SELECT count(*)::integer AS row_count,
      COALESCE(jsonb_agg(to_jsonb(catalog_row)), '[]'::jsonb) AS rows
    FROM (${query}) AS catalog_row`;
  const parameters = query.includes("$3")
    ? [target.role, target.migrationRole, target.lockFunctionOwner]
    : query.includes("$2")
      ? [target.role, target.migrationRole]
      : query.includes("$1")
        ? [target.role]
        : [];
  const result = await adapter.query(name, sql, parameters);
  return rowsFromEnvelope(name, result);
}

export async function collectWorkerDatabasePreflightSnapshot(adapter, target) {
  assertTarget(target);
  if (!adapter || typeof adapter.query !== "function")
    fail("catalog query adapter is required");
  const snapshot = {};
  for (const [name, query] of Object.entries(QUERIES)) {
    snapshot[name] = await readCatalog(adapter, name, query, target);
  }
  snapshot.catalogComplete = true;
  return snapshot;
}

function expectExactlyOne(rows, label) {
  if (!Array.isArray(rows) || rows.length !== 1)
    fail(`${label} catalog row count mismatch`);
  return rows[0];
}

function bool(value) {
  return value === true;
}
function key(table, privilege) {
  return `${table}.${privilege}`;
}

export function validateWorkerDatabasePreflightSnapshot(snapshot, target) {
  assertTarget(target);
  if (!snapshot || snapshot.catalogComplete !== true)
    fail("catalog snapshot completeness was not established");
  for (const name of Object.keys(QUERIES)) {
    if (!Array.isArray(snapshot[name]))
      fail(`${name} catalog section is missing`);
  }

  const identity = expectExactlyOne(snapshot.identity, "identity");
  if (
    identity.database_name !== target.database ||
    identity.role_name !== target.role ||
    identity.session_role_name !== target.role ||
    identity.server_address !== target.serverAddress ||
    Number(identity.server_port) !== target.port ||
    identity.schema_name !== target.schema ||
    Number(identity.server_version_num) !== target.serverVersionNum
  ) {
    fail("connected server identity does not match expected target");
  }

  const targetDatabase = expectExactlyOne(
    snapshot.databases.filter((row) => row.database_name === target.database),
    "target database",
  );
  if (
    !target.allowedDatabaseOwners.includes(targetDatabase.owner_name) ||
    !bool(targetDatabase.can_connect) ||
    bool(targetDatabase.can_create) ||
    bool(targetDatabase.can_create_temp)
  ) {
    fail("database owner or effective CONNECT/CREATE/TEMP privilege is unsafe");
  }

  for (const db of snapshot.databases) {
    if (
      db.database_name !== target.database &&
      bool(db.runtime_direct_connect)
    ) {
      fail(
        `runtime role has direct CONNECT grant to another database: ${db.database_name}`,
      );
    }

    if (db.database_name !== target.database && bool(db.runtime_direct_temp)) {
      fail(
        `runtime role has direct TEMPORARY grant to another database: ${db.database_name}`,
      );
    }

    if (bool(db.can_create)) {
      fail(
        `runtime role has CREATE privilege on database: ${db.database_name}`,
      );
    }

    if (
      bool(db.lock_owner_direct_connect) ||
      bool(db.lock_owner_direct_temp) ||
      bool(db.lock_owner_can_create)
    ) {
      fail(`lock function owner has database privilege: ${db.database_name}`);
    }
  }

  const schemas = new Map(
    snapshot.schemas.map((row) => [row.schema_name, row]),
  );
  const publicSchema = schemas.get(target.schema);
  const publicSchemaOwnerAllowed =
    publicSchema &&
    (target.allowedDatabaseOwners.includes(publicSchema.owner_name) ||
      (publicSchema.schema_name === "public" &&
        publicSchema.owner_name === "pg_database_owner" &&
        target.allowedDatabaseOwners.includes(targetDatabase.owner_name)));
  if (
    !publicSchema ||
    !publicSchemaOwnerAllowed ||
    !bool(publicSchema.can_use) ||
    bool(publicSchema.can_create)
  ) {
    fail("public schema owner or effective USAGE/CREATE privilege is unsafe");
  }

  for (const schema of snapshot.schemas) {
    if (
      schema.schema_name !== "public" &&
      schema.owner_name === "pg_database_owner"
    ) {
      fail(
        `pg_database_owner is only allowed for the public schema: ${schema.schema_name}`,
      );
    }
    if (bool(schema.can_create))
      fail(`runtime role has CREATE on schema: ${schema.schema_name}`);
    if (bool(schema.lock_owner_can_create))
      fail(`lock function owner has schema CREATE: ${schema.schema_name}`);
    if (
      bool(schema.lock_owner_can_use) !==
      (schema.schema_name === "public" ||
        SYSTEM_SCHEMAS.has(schema.schema_name))
    ) {
      fail(
        `unexpected effective lock-owner schema USAGE: ${schema.schema_name}`,
      );
    }
    if (
      !SYSTEM_SCHEMAS.has(schema.schema_name) &&
      schema.schema_name !== target.schema &&
      bool(schema.can_use)
    ) {
      fail(`runtime role has unexpected schema USAGE: ${schema.schema_name}`);
    }
  }

  const relationMap = new Map();
  const tableAllows = new Map();
  for (const row of snapshot.relations) {
    if (!target.allowedObjectOwners.includes(row.owner_name)) {
      fail(
        `public relation owner is outside the explicit allowlist: ${row.table_name}`,
      );
    }
    if (bool(row.row_security_enabled) || bool(row.row_security_forced)) {
      fail(`RLS is enabled for public relation: ${row.table_name}`);
    }
    relationMap.set(row.table_name, row.relation_kind);
    const privilegeKey = key(row.table_name, row.privilege_name);
    const sourceTablePrivileges =
      RUNTIME_SOURCE_TABLE_PRIVILEGES[row.table_name];
    const allowed =
      row.table_name === "Insight"
        ? row.privilege_name === "SELECT"
        : sourceTablePrivileges
          ? sourceTablePrivileges.has(row.privilege_name)
          : (row.privilege_name === "SELECT" ||
              row.privilege_name === "INSERT" ||
              row.privilege_name === "DELETE") &&
            PRIVILEGE_REQUIRED_TABLES.has(row.table_name);
    if (bool(row.allowed) !== allowed)
      fail(`unexpected effective table privilege: ${privilegeKey}`);
    tableAllows.set(privilegeKey, allowed);
  }
  for (const table of REQUIRED_TABLES) {
    if (!relationMap.has(table)) fail(`required table is missing: ${table}`);
  }

  const columnMap = new Map();
  for (const row of snapshot.columns) {
    const columnKey = `${row.table_name}.${row.column_name}.${row.privilege_name}`;
    let allowed = false;
    if (RUNTIME_SOURCE_COLUMN_PRIVILEGES[row.table_name]) {
      allowed = RUNTIME_SOURCE_COLUMN_PRIVILEGES[row.table_name].has(
        row.privilege_name,
      );
    } else if (row.table_name === "Insight") {
      allowed = row.privilege_name === "SELECT";
    } else if (row.table_name === "ProductMapping") {
      allowed =
        (row.privilege_name === "SELECT" &&
          RUNTIME_PRODUCT_MAPPING_SELECT_COLUMNS.has(row.column_name)) ||
        (row.privilege_name === "INSERT" &&
          RUNTIME_PRODUCT_MAPPING_INSERT_COLUMNS.has(row.column_name)) ||
        (row.privilege_name === "UPDATE" &&
          RUNTIME_PRODUCT_MAPPING_UPDATE_COLUMNS.has(row.column_name));
    } else if (row.table_name === "ProductMappingStatusEvent") {
      allowed =
        row.privilege_name === "INSERT" &&
        RUNTIME_PRODUCT_MAPPING_STATUS_EVENT_INSERT_COLUMNS.has(row.column_name);
    } else if (
      PRIVILEGE_REQUIRED_TABLES.has(row.table_name) &&
      ["SELECT", "INSERT"].includes(row.privilege_name)
    ) {
      allowed = true;
    }
    if (
      row.privilege_name === "UPDATE" &&
      UPDATE_COLUMNS[row.table_name]?.includes(row.column_name)
    ) {
      allowed = true;
    }
    if (bool(row.allowed) !== allowed)
      fail(`unexpected effective column privilege: ${columnKey}`);
    columnMap.set(columnKey, bool(row.allowed));
  }

  for (const [table, columns] of Object.entries(UPDATE_COLUMNS)) {
    for (const column of columns) {
      if (!columnMap.has(`${table}.${column}.UPDATE`)) {
        fail(`column privilege inventory is incomplete: ${table}.${column}`);
      }
    }
  }

  const types = new Map(snapshot.types.map((row) => [row.type_name, row]));
  for (const typeName of RUNTIME_TYPES) {
    if (!types.has(typeName) || !bool(types.get(typeName).can_use)) {
      fail(`required enum/type USAGE is missing: ${typeName}`);
    }
  }
  for (const type of snapshot.types) {
    if (!target.allowedObjectOwners.includes(type.owner_name)) {
      fail(
        `public type owner is outside the explicit allowlist: ${type.type_name}`,
      );
    }
    if (bool(type.can_use) !== RUNTIME_TYPES.includes(type.type_name)) {
      fail(`unexpected effective type USAGE: ${type.type_name}`);
    }
  }

  for (const sequence of snapshot.sequences) {
    if (!target.allowedObjectOwners.includes(sequence.owner_name)) {
      fail(
        `public sequence owner is outside the explicit allowlist: ${sequence.sequence_name}`,
      );
    }
    if (bool(sequence.allowed)) {
      fail(
        `unexpected effective sequence privilege: ${sequence.sequence_name}.${sequence.privilege_name}`,
      );
    }
  }

  let approvedLockFunctionCount = 0;
  for (const fn of snapshot.functions) {
    const approvedLockFunction = LOCK_FUNCTION_SET.has(fn.function_name);
    if (
      LOCK_FUNCTION_PREFIXES.some((prefix) =>
        fn.function_name.startsWith(prefix),
      ) &&
      !approvedLockFunction
    ) {
      fail(`unapproved lock function overload: ${fn.function_name}`);
    }
    if (approvedLockFunction) approvedLockFunctionCount += 1;
    const ownerAllowed = approvedLockFunction
      ? fn.owner_name === LOCK_FUNCTION_OWNER
      : target.allowedObjectOwners.includes(fn.owner_name);
    if (!ownerAllowed)
      fail(
        `public function owner is outside the explicit allowlist: ${fn.function_name}`,
      );
    if (bool(fn.public_execute))
      fail(`PUBLIC function EXECUTE is not allowed: ${fn.function_name}`);
    if (bool(fn.lock_owner_can_execute) !== approvedLockFunction) {
      fail(
        `unexpected effective lock-owner function EXECUTE: ${fn.function_name}`,
      );
    }
    if (approvedLockFunction) {
      if (
        !bool(fn.can_execute) ||
        !bool(fn.runtime_direct_execute) ||
        bool(fn.runtime_execute_grantable) ||
        fn.runtime_execute_grantor !== LOCK_FUNCTION_OWNER ||
        !bool(fn.security_definer) ||
        fn.language_name !== "plpgsql" ||
        !Array.isArray(fn.function_settings) ||
        fn.function_settings.length !== 1 ||
        fn.function_settings[0] !== "search_path=pg_catalog"
      ) {
        fail(
          `approved lock function EXECUTE contract is invalid: ${fn.function_name}`,
        );
      }
    } else if (bool(fn.runtime_direct_execute) || bool(fn.can_execute)) {
      fail(`unexpected effective function EXECUTE: ${fn.function_name}`);
    }
  }
  if (approvedLockFunctionCount !== LOCK_FUNCTION_SIGNATURES.length) {
    fail("approved lock function signatures are missing or ambiguous");
  }

  for (const row of snapshot.lockOwnerRelations) {
    if (bool(row.allowed)) {
      fail(
        `lock function owner has table-level privilege: ${row.table_name}.${row.privilege_name}`,
      );
    }
  }

  const lockOwnerTypes = new Map(
    snapshot.lockOwnerTypes.map((row) => [row.type_name, row]),
  );
  const expectedLockOwnerTypes = new Set([
    "ForecastFrequency",
    "InsightScope",
    "ProductMappingStatus",
  ]);
  for (const typeName of expectedLockOwnerTypes) {
    if (!lockOwnerTypes.has(typeName))
      fail(
        `lock function owner type privilege inventory is incomplete: ${typeName}`,
      );
  }
  for (const type of snapshot.lockOwnerTypes) {
    if (bool(type.can_use) !== expectedLockOwnerTypes.has(type.type_name)) {
      fail(`unexpected effective lock-owner type privilege: ${type.type_name}`);
    }
  }

  const migrationFunctionDefaults = expectExactlyOne(
    snapshot.migrationFunctionDefaults,
    "migration function defaults",
  );
  if (
    migrationFunctionDefaults.migration_role_name !== target.migrationRole ||
    !bool(migrationFunctionDefaults.has_global_entry) ||
    !bool(migrationFunctionDefaults.has_acl) ||
    bool(migrationFunctionDefaults.public_execute) ||
    bool(migrationFunctionDefaults.runtime_execute) ||
    bool(migrationFunctionDefaults.non_owner_execute)
  ) {
    fail("migration role global function default ACL is unsafe or incomplete");
  }

  const roles = new Map(snapshot.roles.map((row) => [row.role_name, row]));
  const runtime = roles.get(target.role);
  if (!runtime || !bool(runtime.can_login))
    fail("runtime role inventory is incomplete or role cannot LOGIN");
  const forbiddenAttributes = [
    "is_superuser",
    "can_create_database",
    "can_create_role",
    "can_replicate",
    "bypasses_rls",
  ];
  for (const attr of forbiddenAttributes) {
    if (bool(runtime[attr]))
      fail(`runtime role has forbidden administrative attribute ${attr}`);
  }
  if (bool(runtime.inherits_roles))
    fail("runtime role must not inherit role privileges");
  if (runtime.role_settings && runtime.role_settings.length)
    fail("runtime role has unreviewed role-level settings");

  const migration = roles.get(target.migrationRole);
  if (!migration || !bool(migration.can_login))
    fail("migration role inventory is incomplete or role cannot LOGIN");
  for (const attr of forbiddenAttributes) {
    if (bool(migration[attr]))
      fail(`migration role has forbidden administrative attribute ${attr}`);
  }
  if (bool(migration.inherits_roles))
    fail("migration role must not inherit role privileges");
  if (migration.role_settings && migration.role_settings.length)
    fail("migration role has unreviewed role-level settings");

  const lockOwner = roles.get(target.lockFunctionOwner);
  if (
    !lockOwner ||
    bool(lockOwner.can_login) ||
    bool(lockOwner.is_superuser) ||
    bool(lockOwner.can_create_database) ||
    bool(lockOwner.can_create_role) ||
    bool(lockOwner.can_replicate) ||
    bool(lockOwner.bypasses_rls) ||
    bool(lockOwner.inherits_roles) ||
    (lockOwner.role_settings && lockOwner.role_settings.length)
  ) {
    fail("lock function owner role is missing or has unsafe attributes");
  }
  if (
    snapshot.lockOwnerOwnedObjects.length !== LOCK_FUNCTION_SIGNATURES.length ||
    snapshot.lockOwnerOwnedObjects.some(
      (object) =>
        object.class_name !== "pg_proc" || !bool(object.is_approved_function),
    )
  ) {
    fail("lock function owner must own only the exact approved functions");
  }
  if (snapshot.memberships.length) {
    fail(
      "runtime, migration, or lock-owner role has direct/reverse membership, INHERIT, SET ROLE, or ADMIN OPTION path",
    );
  }
  if (snapshot.policies.length)
    fail("public RLS policy inventory is not empty");

  for (const trigger of snapshot.triggers) {
    const internalReferenceTrigger =
      bool(trigger.is_internal) &&
      trigger.function_schema === "pg_catalog" &&
      /^RI_FKey_/.test(trigger.function_name);
    if (
      !target.allowedObjectOwners.includes(trigger.table_owner) ||
      (!target.allowedObjectOwners.includes(trigger.function_owner) &&
        !internalReferenceTrigger)
    ) {
      fail(
        `trigger or trigger function ownership mismatch: ${trigger.trigger_name}`,
      );
    }
  }

  const catalogAccess = new Map(
    snapshot.catalogAccess.map((row) => [row.catalog_name, row]),
  );
  if (
    snapshot.catalogAccess.length !== 13 ||
    catalogAccess.size !== 13 ||
    [...catalogAccess.values()].some((row) => !bool(row.can_read))
  ) {
    fail("required PostgreSQL catalog visibility is incomplete");
  }

  for (const acl of snapshot.acls) {
    const owner = acl.owner_name;
    const grantee = acl.grantee_name;
    if (
      !owner ||
      !grantee ||
      !acl.grantor_name ||
      typeof acl.is_grantable !== "boolean"
    ) {
      fail("ACL catalog row is incomplete");
    }

    if (acl.object_type !== "database" || acl.object_name === target.database) {
      const approvedLockFunctionAcl =
        acl.object_type === "function" &&
        LOCK_FUNCTION_SET.has(acl.object_name) &&
        owner === LOCK_FUNCTION_OWNER;
      const ownerAllowed =
        approvedLockFunctionAcl ||
        (acl.object_type === "database"
          ? target.allowedDatabaseOwners.includes(owner)
          : target.allowedObjectOwners.includes(owner)) ||
        (acl.object_type === "schema" &&
          acl.object_name === "public" &&
          owner === "pg_database_owner" &&
          target.allowedDatabaseOwners.includes(targetDatabase.owner_name));
      if (!ownerAllowed)
        fail(`object ACL owner is outside the explicit allowlist: ${owner}`);
    }

    if (
      grantee === owner &&
      acl.object_type === "function" &&
      LOCK_FUNCTION_SET.has(acl.object_name)
    )
      continue;
    if (
      grantee === target.role &&
      acl.object_type === "function" &&
      LOCK_FUNCTION_SET.has(acl.object_name) &&
      (owner !== LOCK_FUNCTION_OWNER ||
        acl.grantor_name !== LOCK_FUNCTION_OWNER)
    ) {
      fail(
        "approved lock function ACL owner or grantor is not the exact lock-function owner",
      );
    }

    if (grantee === target.lockFunctionOwner) {
      const helperColumn =
        acl.object_type === "column" ? acl.object_name.split(".") : [];
      const [helperTable, helperColumnName] = helperColumn;

      const helperAllowed =
        (helperColumn.length === 2 &&
          ((acl.privilege_type === "SELECT" &&
            LOCK_FUNCTION_SELECT_COLUMNS[helperTable]?.includes(
              helperColumnName,
            ) === true) ||
            (acl.privilege_type === "INSERT" &&
              LOCK_FUNCTION_INSERT_COLUMNS[helperTable]?.includes(
                helperColumnName,
              ) === true) ||
            (acl.privilege_type === "UPDATE" &&
              LOCK_FUNCTION_UPDATE_COLUMNS[helperTable]?.includes(
                helperColumnName,
              ) === true))) ||
        (acl.object_type === "type" &&
          [
            "ForecastFrequency",
            "InsightScope",
            "ProductMappingStatus",
          ].includes(acl.object_name) &&
          acl.privilege_type === "USAGE");

      if (
        !helperAllowed ||
        acl.is_grantable ||
        !target.allowedObjectOwners.includes(acl.grantor_name)
      ) {
        fail(
          `unapproved lock-owner ACL: ${acl.object_type} ${acl.object_name} ${acl.privilege_type}`,
        );
      }
      continue;
    }

    // PUBLIC and unrelated roles do not grant a direct ACL to this runtime
    // role. Effective privileges from PUBLIC are checked by the privilege
    // inventory above; role memberships are rejected separately.
    if (grantee === owner || grantee === "PUBLIC" || grantee !== target.role)
      continue;

    const publicSchemaDatabaseOwnerGrantor =
      acl.object_type === "schema" &&
      acl.object_name === target.schema &&
      target.schema === "public" &&
      owner === "pg_database_owner" &&
      acl.grantor_name === "pg_database_owner" &&
      publicSchema.owner_name === "pg_database_owner" &&
      target.allowedDatabaseOwners.includes(targetDatabase.owner_name);
    const approvedLockFunctionGrantor =
      acl.object_type === "function" &&
      LOCK_FUNCTION_SET.has(acl.object_name) &&
      owner === LOCK_FUNCTION_OWNER &&
      acl.grantor_name === LOCK_FUNCTION_OWNER;

    if (
      !target.allowedObjectOwners.includes(acl.grantor_name) &&
      !publicSchemaDatabaseOwnerGrantor &&
      !approvedLockFunctionGrantor
    ) {
      fail(
        `runtime ACL grantor is outside the explicit object-owner allowlist: ${acl.grantor_name}`,
      );
    }
    if (acl.is_grantable)
      fail(
        `runtime grant option is not allowed: ${acl.object_type} ${acl.object_name}`,
      );

    let allowed = false;
    if (acl.object_type === "database") {
      allowed =
        acl.object_name === target.database && acl.privilege_type === "CONNECT";
    }
    if (acl.object_type === "schema") {
      allowed =
        acl.object_name === target.schema && acl.privilege_type === "USAGE";
    }
    if (acl.object_type === "relation") {
      allowed =
        acl.object_name === "Insight"
          ? acl.privilege_type === "SELECT"
          : RUNTIME_SOURCE_TABLE_PRIVILEGES[acl.object_name]
            ? RUNTIME_SOURCE_TABLE_PRIVILEGES[acl.object_name].has(
                acl.privilege_type,
              )
            : PRIVILEGE_REQUIRED_TABLES.has(acl.object_name) &&
              ["SELECT", "INSERT", "DELETE"].includes(acl.privilege_type);
    }
    if (acl.object_type === "column") {
      const [tableName, columnName] = acl.object_name.split(".");
      allowed =
        (acl.privilege_type === "UPDATE" &&
          (UPDATE_COLUMNS[tableName]?.includes(columnName) ||
            (tableName === "ProductMapping" &&
              RUNTIME_PRODUCT_MAPPING_UPDATE_COLUMNS.has(columnName)))) ||
        (acl.privilege_type === "SELECT" &&
          tableName === "ProductMapping" &&
          RUNTIME_PRODUCT_MAPPING_SELECT_COLUMNS.has(columnName)) ||
        (acl.privilege_type === "INSERT" &&
          ((tableName === "ProductMapping" &&
            RUNTIME_PRODUCT_MAPPING_INSERT_COLUMNS.has(columnName)) ||
            (tableName === "ProductMappingStatusEvent" &&
              RUNTIME_PRODUCT_MAPPING_STATUS_EVENT_INSERT_COLUMNS.has(columnName))));
    }
    if (acl.object_type === "type") {
      allowed =
        RUNTIME_TYPES.includes(acl.object_name) &&
        acl.privilege_type === "USAGE";
    }
    if (acl.object_type === "function") {
      allowed =
        LOCK_FUNCTION_SET.has(acl.object_name) &&
        acl.privilege_type === "EXECUTE";
    }
    if (!allowed)
      fail(
        `unapproved runtime ACL: ${acl.object_type} ${acl.object_name} ${acl.privilege_type}`,
      );
  }

  const lockOwnerPrivilegeMap = new Map(
    snapshot.lockOwnerPrivileges.map((row) => [
      `${row.table_name}.${row.column_name}.${row.privilege_name}`,
      bool(row.allowed),
    ]),
  );

  for (const row of snapshot.lockOwnerRelations) {
    if (bool(row.allowed)) {
      fail(
        `unexpected effective lock-owner table privilege: ${row.table_name}.${row.privilege_name}`,
      );
    }
  }

  for (const [tableName, selectedColumns] of Object.entries(
    LOCK_FUNCTION_SELECT_COLUMNS,
  )) {
    const rows = snapshot.lockOwnerPrivileges.filter(
      (row) => row.table_name === tableName,
    );
    const insertColumns = LOCK_FUNCTION_INSERT_COLUMNS[tableName] ?? [];
    const updateColumns = LOCK_FUNCTION_UPDATE_COLUMNS[tableName] ?? [];

    for (const row of rows) {
      const expected =
        (row.privilege_name === "SELECT" &&
          selectedColumns.includes(row.column_name)) ||
        (row.privilege_name === "INSERT" &&
          insertColumns.includes(row.column_name)) ||
        (row.privilege_name === "UPDATE" &&
          updateColumns.includes(row.column_name));

      if (row.privilege_name === "REFERENCES") {
        if (bool(row.allowed)) {
          fail(
            `unexpected effective lock-owner privilege: ${tableName}.${row.column_name}.${row.privilege_name}`,
          );
        }
      } else if (bool(row.allowed) !== expected) {
        fail(
          `unexpected effective lock-owner privilege: ${tableName}.${row.column_name}.${row.privilege_name}`,
        );
      }
    }

    for (const column of new Set([
      ...selectedColumns,
      ...insertColumns,
      ...updateColumns,
    ])) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
        if (!lockOwnerPrivilegeMap.has(`${tableName}.${column}.${privilege}`)) {
          fail(
            `lock-owner privilege inventory is incomplete: ${tableName}.${column}.${privilege}`,
          );
        }
      }
    }
  }

  return Object.freeze({
    status: "PASS",
    identity: Object.freeze({ ...identity }),
    databaseOwner: targetDatabase.owner_name,
    schemaOwner: publicSchema.owner_name,
    checkedTables: Object.freeze([...REQUIRED_TABLES]),
    checkedPublicRelations: relationMap.size,
    checkedTypes: types.size,
    checkedSequences: snapshot.sequences.length,
    checkedFunctions: snapshot.functions.length,
    checkedAclEntries: snapshot.acls.length,
    checkedCatalogs: catalogAccess.size,
  });
}

export async function verifyWorkerDatabasePreflight(adapter, expectedTarget) {
  const snapshot = await collectWorkerDatabasePreflightSnapshot(
    adapter,
    expectedTarget,
  );
  const result = validateWorkerDatabasePreflightSnapshot(
    snapshot,
    expectedTarget,
  );
  const cleanupAuthorization = Object.freeze({});
  const prisma = preflightAdapters.get(adapter);
  if (prisma)
    cleanupAuthorizations.set(cleanupAuthorization, {
      prisma,
      target: targetKey(expectedTarget),
    });
  return Object.freeze({ ...result, cleanupAuthorization });
}

export async function verifyWorkerClientPreflights(
  prismaClients,
  expectedTarget,
) {
  if (!Array.isArray(prismaClients) || prismaClients.length === 0) {
    fail("at least one Prisma client is required");
  }
  const results = [];
  for (const prisma of prismaClients) {
    results.push(
      await verifyWorkerDatabasePreflight(
        createPrismaPreflightAdapter(prisma),
        expectedTarget,
      ),
    );
  }
  return Object.freeze(results);
}

export function createPrismaPreflightAdapter(prisma) {
  if (!prisma || typeof prisma.$queryRawUnsafe !== "function") {
    fail("Prisma query client is required");
  }
  const adapter = Object.freeze({
    query: async (name, sql, parameters = []) => {
      try {
        return await prisma.$queryRawUnsafe(sql, ...parameters);
      } catch {
        // Never propagate driver text: it may contain connection details.
        fail(`catalog query failed: ${name}`);
      }
    },
  });
  preflightAdapters.set(adapter, prisma);
  return adapter;
}

function targetKey(target) {
  return JSON.stringify([
    target.host,
    target.serverAddress,
    target.port,
    target.database,
    target.role,
    target.migrationRole,
    target.schema,
    target.serverVersionNum,
    [...target.allowedDatabaseOwners].sort(),
    [...target.allowedObjectOwners].sort(),
  ]);
}

export function assertWorkerCleanupAuthorization(
  authorization,
  prisma,
  expectedTarget,
) {
  const record = authorization && cleanupAuthorizations.get(authorization);
  if (
    !record ||
    record.prisma !== prisma ||
    record.target !== targetKey(expectedTarget)
  ) {
    fail(
      "fixture cleanup requires a successful preflight for this exact client and authorized target",
    );
  }
}
