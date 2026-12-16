import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const routePath = fileURLToPath(
  new URL("../../app/api/health/route.ts", import.meta.url),
);
const source = readFileSync(routePath, "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

function loadHealthRoute() {
  const exports = {};
  const sandbox = {
    exports,
    module: { exports },
    require(specifier) {
      if (specifier === "next/server") {
        return {
          NextResponse: {
            json: (body, init = {}) => ({
              body,
              status: init.status ?? 200,
              headers: init.headers ?? {},
            }),
          },
        };
      }
      throw new Error(`Unexpected import: ${specifier}`);
    },
  };
  vm.runInNewContext(compiled, sandbox, { filename: routePath });
  return exports;
}

test("Next.js /api/health is a lightweight liveness response", async () => {
  const route = loadHealthRoute();
  assert.equal(typeof route.GET, "function");
  const response = await route.GET();
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(response.body)), {
    status: "ok",
    service: "nextjs",
  });
  assert.equal(response.headers["Cache-Control"], "no-store");
});

test("Next.js health route does not touch database, FastAPI, LLM, or environment", () => {
  assert.doesNotMatch(source, /prisma|fetch\s*\(|process\.env|INTERNAL_API_SECRET|AI_SERVICE_URL/);
});
