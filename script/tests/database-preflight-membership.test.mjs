import assert from "node:assert/strict";
import test from "node:test";
import { MF02_INTEGRATION_TARGET } from "../../lib/mf02-integration-target.mjs";
import { collectWorkerDatabasePreflightSnapshot } from "../../lib/mf02-worker-database-preflight.mjs";

const target = MF02_INTEGRATION_TARGET;

// Reference model for the verifier's intentionally undirected membership walk.
function walk(edges, root) {
  const seen = new Set([root]);
  const pending = [root];
  while (pending.length) {
    const role = pending.shift();
    for (const [member, granted] of edges) {
      const next = member === role ? granted : granted === role ? member : null;
      if (next && !seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return [...seen].sort();
}

// Faithful model of the SQL recursive term: every branch extends a path and the
// path guard rejects a next role already present on that path. A finite role set
// therefore bounds the number of expansions and guarantees termination, even for
// cyclic or convergent graphs that the global-seen BFS above does not exercise.
function walkPaths(edges, root, maxExpansions = 100) {
  const pending = [[root]];
  const seen = new Set();
  let expansions = 0;
  while (pending.length) {
    const path = pending.pop();
    const role = path[path.length - 1];
    seen.add(role);
    for (const [member, granted] of edges) {
      const next = member === role ? granted : granted === role ? member : null;
      if (!next || path.includes(next)) continue;
      expansions += 1;
      if (expansions > maxExpansions) throw new Error("traversal did not terminate");
      pending.push([...path, next]);
    }
  }
  return [...seen].sort();
}

async function membershipSql() {
  let sql;
  const empty = await collectWorkerDatabasePreflightSnapshot({
    async query(name, statement) {
      if (name === "memberships") sql = statement;
      return [{ row_count: 0, rows: [] }];
    },
  }, target);
  assert.equal(empty.catalogComplete, true);
  return sql;
}

test("membership CTE applies its path guard to both traversal directions and orders output", async () => {
  const sql = await membershipSql();
  assert.match(sql, /ON\s*\(m\.member\s*=\s*w\.role_oid\s+OR\s+m\.roleid\s*=\s*w\.role_oid\)\s+AND\s*\(CASE[\s\S]*?\)\s*<>\s*ALL\(w\.path\)/);
  assert.match(sql, /w\.path\s*\|\|\s*CASE/);
  assert.match(sql, /ORDER BY root\.rolname, member\.rolname, granted\.rolname/);
  // INHERIT, SET, and ADMIN options must survive the traversal projection.
  assert.match(sql, /m\.inherit_option,\s*m\.set_option,\s*m\.admin_option/);
  // The pre-fix precedence bug left the member branch outside the path guard.
  assert.doesNotMatch(sql, /ON\s*m\.member\s*=\s*w\.role_oid\s+OR\s+m\.roleid\s*=\s*w\.role_oid\s+AND/);
});

test("acyclic membership is traversed transitively in both directions", () => {
  const edges = [["runtime", "writer"], ["writer", "audit"]];
  assert.deepEqual(walk(edges, "runtime"), ["audit", "runtime", "writer"]);
  assert.deepEqual(walk(edges, "audit"), ["audit", "runtime", "writer"]);
});

test("direct cycle terminates without revisiting a role", () => {
  assert.deepEqual(walk([["A", "B"], ["B", "A"]], "A"), ["A", "B"]);
});

test("indirect cycle with three or more roles terminates", () => {
  assert.deepEqual(walk([["A", "B"], ["B", "C"], ["C", "A"]], "A"), ["A", "B", "C"]);
});

test("alternate traversal branches cannot bypass the SQL path predicate", async () => {
  const sql = await membershipSql();
  const join = sql.match(/JOIN pg_auth_members m([\s\S]*?)\n\s*\)/)?.[1] ?? "";
  assert.match(join, /ON\s*\(m\.member\s*=\s*w\.role_oid\s+OR\s+m\.roleid\s*=\s*w\.role_oid\)\s+AND/);
  assert.match(join, /<>\s*ALL\(w\.path\)/);
  assert.deepEqual(walk([["root", "left"], ["root", "right"], ["left", "right"], ["right", "leaf"]], "root"), ["leaf", "left", "right", "root"]);
});

test("complex graph with convergent paths has deterministic reference traversal", () => {
  const edges = [["root", "a"], ["root", "b"], ["a", "c"], ["b", "c"], ["c", "d"], ["d", "root"]];
  const expected = ["a", "b", "c", "d", "root"];
  assert.deepEqual(walk(edges, "root"), expected);
  assert.deepEqual(walk([...edges].reverse(), "root"), expected);
});

test("path-guarded recursive traversal terminates on direct, indirect, convergent, and alternate graphs", () => {
  const cases = [
    { label: "direct cycle", root: "A", edges: [["A", "B"], ["B", "A"]], expected: ["A", "B"] },
    { label: "indirect cycle", root: "A", edges: [["A", "B"], ["B", "C"], ["C", "A"]], expected: ["A", "B", "C"] },
    { label: "undirected diamond", root: "root", edges: [["root", "a"], ["root", "b"], ["a", "c"], ["b", "c"], ["c", "d"], ["d", "root"]], expected: ["a", "b", "c", "d", "root"] },
    { label: "alternate branch", root: "root", edges: [["root", "left"], ["root", "right"], ["left", "right"], ["right", "leaf"]], expected: ["leaf", "left", "right", "root"] },
  ];
  for (const { label, root, edges, expected } of cases) {
    assert.deepEqual(walkPaths(edges, root), expected, `${label} forward`);
    assert.deepEqual(walkPaths([...edges].reverse(), root), expected, `${label} reversed`);
  }
});
