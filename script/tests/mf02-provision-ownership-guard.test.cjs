"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..", "..");
const provisioningPath = path.join(root, "script", "provision-mf02-test-role.sql");
const provisioningSql = fs.readFileSync(provisioningPath, "utf8");

// This intentionally small evaluator supports only the SELECT predicate subset
// used by the two ownership EXISTS checks. It parses and evaluates those exact
// predicates from the provisioning file; it does not duplicate their policy.
function tokenize(sql) {
  const tokens = [];
  const pattern = /\s+|--[^\r\n]*|'(?:''|[^'])*'|[A-Za-z_][A-Za-z0-9_$]*|[0-9]+|[(),.=]/gy;
  let offset = 0;
  while (offset < sql.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(sql);
    assert.ok(match, `Unsupported SQL token near: ${sql.slice(offset, offset + 30)}`);
    offset = pattern.lastIndex;
    if (!/^\s+$/.test(match[0]) && !match[0].startsWith("--")) tokens.push(match[0]);
  }
  return tokens;
}

function parsePredicate(tokens) {
  let cursor = 0;
  const peek = () => tokens[cursor];
  const take = () => tokens[cursor++];
  const keyword = (word) => typeof peek() === "string" && peek().toUpperCase() === word;
  const expectKeyword = (word) => {
    assert.ok(keyword(word), `Expected ${word}, found ${peek()}`);
    take();
  };
  const expect = (value) => {
    assert.equal(take(), value, `Expected ${value}`);
  };

  function parseValue() {
    const token = take();
    assert.ok(token, "Expected SQL value");
    if (token.startsWith("'")) return { kind: "literal", value: token.slice(1, -1).replaceAll("''", "'") };
    if (/^[0-9]+$/.test(token)) return { kind: "literal", value: Number(token) };
    if (peek() === "(") {
      take();
      const args = [];
      if (peek() !== ")") {
        args.push(parseValue());
        while (peek() === ",") {
          take();
          args.push(parseValue());
        }
      }
      expect(")");
      return { kind: "call", name: token.toLowerCase(), args };
    }
    if (peek() === ".") {
      take();
      return { kind: "column", table: token.toLowerCase(), name: take().toLowerCase() };
    }
    return { kind: "identifier", name: token.toLowerCase() };
  }

  function parsePrimary() {
    if (keyword("EXISTS")) {
      take();
      expect("(");
      expectKeyword("SELECT");
      assert.equal(take(), "1", "Ownership subquery must select 1");
      expectKeyword("FROM");
      const table = take().toLowerCase();
      const alias = take().toLowerCase();
      expectKeyword("WHERE");
      const where = parseOr();
      expect(")");
      return { kind: "exists", table, alias, where };
    }
    if (peek() === "(") {
      take();
      const expression = parseOr();
      expect(")");
      return expression;
    }

    const left = parseValue();
    if (keyword("IN")) {
      take();
      expect("(");
      const values = [parseValue()];
      while (peek() === ",") {
        take();
        values.push(parseValue());
      }
      expect(")");
      return { kind: "in", left, values };
    }
    expect("=");
    return { kind: "equals", left, right: parseValue() };
  }

  function parseAnd() {
    let expression = parsePrimary();
    while (keyword("AND")) {
      take();
      expression = { kind: "and", left: expression, right: parsePrimary() };
    }
    return expression;
  }

  function parseOr() {
    let expression = parseAnd();
    while (keyword("OR")) {
      take();
      expression = { kind: "or", left: expression, right: parseAnd() };
    }
    return expression;
  }

  const expression = parseOr();
  assert.equal(cursor, tokens.length, `Unexpected SQL token ${peek()}`);
  return expression;
}

function extractOwnershipQueries(sql) {
  const queries = [];
  const startPattern = /IF\s+NOT\s+EXISTS\s*\(/gi;
  let match;
  while ((match = startPattern.exec(sql)) !== null) {
    const open = sql.indexOf("(", match.index);
    let depth = 0;
    let inString = false;
    let close = -1;
    for (let i = open; i < sql.length; i += 1) {
      const char = sql[i];
      if (char === "'" && sql[i + 1] === "'" && inString) {
        i += 1;
        continue;
      }
      if (char === "'") inString = !inString;
      if (inString) continue;
      if (char === "(") depth += 1;
      if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    assert.notEqual(close, -1, "Unclosed ownership EXISTS condition");
    const query = sql.slice(open + 1, close).trim();
    if (/^SELECT\s+1\s+FROM\s+(?:pg_database|pg_namespace)\b/i.test(query)) queries.push(query);
  }
  assert.equal(queries.length, 2, "Expected actual database-owner and public-schema-owner gates");
  return queries.map((query) => {
    const match = query.match(/^SELECT\s+1\s+FROM\s+(pg_database|pg_namespace)\s+(\w+)\s+WHERE\s+([\s\S]+)$/i);
    assert.ok(match, `Unsupported ownership query structure: ${query}`);
    return { table: match[1].toLowerCase(), alias: match[2].toLowerCase(), predicate: parsePredicate(tokenize(match[3])) };
  });
}

function resolve(value, row, facts) {
  if (value.kind === "literal") return value.value;
  if (value.kind === "column") {
    assert.equal(value.table, row.alias, `Unexpected relation alias ${value.table}`);
    if (value.name === "datname") return row.databaseName;
    if (value.name === "nspname") return row.schemaName;
    if (value.name === "datdba") return row.databaseOwner;
    if (value.name === "nspowner") return row.schemaOwner;
    assert.fail(`Unsupported ownership column ${value.name}`);
  }
  if (value.kind === "call") {
    if (value.name === "current_database") {
      assert.equal(value.args.length, 0, "current_database() takes no arguments");
      return facts.databaseName;
    }
    if (value.name === "pg_get_userbyid") {
      assert.equal(value.args.length, 1, "pg_get_userbyid() takes one argument");
      const arg = value.args[0];
      const column = resolve(arg, row, facts);
      if (column === row.databaseOwner) return row.databaseOwner;
      if (column === row.schemaOwner) return row.schemaOwner;
    }
    assert.fail(`Unsupported ownership SQL function ${value.name}`);
  }
  assert.fail(`Unsupported SQL value kind ${value.kind}`);
}

function evaluate(ast, row, facts) {
  if (ast.kind === "and") return evaluate(ast.left, row, facts) && evaluate(ast.right, row, facts);
  if (ast.kind === "or") return evaluate(ast.left, row, facts) || evaluate(ast.right, row, facts);
  if (ast.kind === "equals") return resolve(ast.left, row, facts) === resolve(ast.right, row, facts);
  if (ast.kind === "in") {
    const value = resolve(ast.left, row, facts);
    return ast.values.some((item) => resolve(item, row, facts) === value);
  }
  if (ast.kind === "exists") {
    const rows = ast.table === "pg_database" ? [facts.database] : [facts.schema];
    return rows.some((candidate) => evaluate(ast.where, { ...candidate, alias: ast.alias }, facts));
  }
  assert.fail(`Unsupported SQL predicate kind ${ast.kind}`);
}

function ownershipAccepted(sql, databaseOwner, schemaOwner, schemaName = "public") {
  const [databaseGate, schemaGate] = extractOwnershipQueries(sql);
  assert.equal(databaseGate.table, "pg_database", "First owner gate must validate database ownership");
  assert.equal(schemaGate.table, "pg_namespace", "Second owner gate must validate schema ownership");
  const facts = {
    databaseName: "nusantarainsight_ai_test",
    database: { databaseName: "nusantarainsight_ai_test", databaseOwner },
    schema: { schemaName, schemaOwner },
  };
  return evaluate(databaseGate.predicate, { ...facts.database, alias: databaseGate.alias }, facts)
    && evaluate(schemaGate.predicate, { ...facts.schema, alias: schemaGate.alias }, facts);
}

test("actual SQL accepts juchase database owner with pg_database_owner public schema", () => {
  assert.equal(ownershipAccepted(provisioningSql, "juchase", "pg_database_owner"), true);
});

test("actual SQL accepts postgres database owner with pg_database_owner public schema", () => {
  assert.equal(ownershipAccepted(provisioningSql, "postgres", "pg_database_owner"), true);
});

test("actual SQL rejects a database owner outside the allowlist", () => {
  assert.equal(ownershipAccepted(provisioningSql, "unapproved_owner", "juchase"), false);
  assert.equal(ownershipAccepted(provisioningSql, "unapproved_owner", "pg_database_owner"), false);
});

test("actual SQL rejects a schema owner outside the allowlist", () => {
  assert.equal(ownershipAccepted(provisioningSql, "juchase", "unapproved_schema_owner"), false);
});

test("actual SQL rejects pg_database_owner for a schema other than public", () => {
  assert.equal(ownershipAccepted(provisioningSql, "juchase", "pg_database_owner", "private_schema"), false);
});

test("SQL keeps migration role out of database ownership while allowing its object ownership", () => {
  assert.match(provisioningSql, /pg_get_userbyid\(d\.datdba\) IN \('juchase', 'postgres'\)/);
  assert.doesNotMatch(provisioningSql.match(/pg_get_userbyid\(d\.datdba\) IN \(([^)]*)\)/)?.[1] ?? "", /nusantara_mf02_migrator/);
  for (const ownerColumn of ["c.relowner", "t.typowner", "p.proowner"]) {
    const check = new RegExp(`pg_get_userbyid\\(${ownerColumn.replace('.', '\\.') }\\) NOT IN \\('juchase', 'postgres', 'nusantara_mf02_migrator'\\)`);
    assert.match(provisioningSql, check);
  }
});

test("ownership checks are mutation-sensitive to permissive SQL changes", () => {
  const firstQuery = extractOwnershipQueries(provisioningSql)[0].predicate;
  assert.ok(firstQuery, "Mutation fixture comes from the parsed actual SQL");

  const widenedDatabaseAllowlist = provisioningSql.replace(
    "pg_get_userbyid(d.datdba) IN ('juchase', 'postgres')",
    "pg_get_userbyid(d.datdba) IN ('juchase', 'postgres', 'unapproved_owner')",
  );
  assert.equal(ownershipAccepted(provisioningSql, "unapproved_owner", "juchase"), false);
  assert.equal(ownershipAccepted(widenedDatabaseAllowlist, "unapproved_owner", "juchase"), true);

  const widenedSchemaScope = provisioningSql.replace("n.nspname = 'public'", "n.nspname = 'private_schema'");
  assert.equal(ownershipAccepted(provisioningSql, "juchase", "pg_database_owner", "private_schema"), false);
  assert.equal(ownershipAccepted(widenedSchemaScope, "juchase", "pg_database_owner", "private_schema"), true);

  const relaxedDatabaseGate = provisioningSql.replace(
    "      AND pg_get_userbyid(d.datdba) IN ('juchase', 'postgres')\n  ) THEN\n    RAISE EXCEPTION 'MF-02 provisioning refused: target database owner is outside the reviewed allowlist';",
    "  ) THEN\n    RAISE EXCEPTION 'MF-02 provisioning refused: target database owner is outside the reviewed allowlist';",
  );
  assert.notEqual(relaxedDatabaseGate, provisioningSql, "Mutation must alter the actual database gate");
  assert.equal(ownershipAccepted(provisioningSql, "unapproved_owner", "juchase"), false);
  assert.equal(ownershipAccepted(relaxedDatabaseGate, "unapproved_owner", "juchase"), true);
});
