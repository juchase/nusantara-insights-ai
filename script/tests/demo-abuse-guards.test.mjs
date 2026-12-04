import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  assertDemoCapacity,
  DemoCapacityError,
  isValidCronAuthorization,
  lockExpiredDemoUserIds,
  MAX_ACTIVE_DEMO_ACCOUNTS,
} from "../../lib/demo-abuse-guards.mjs";

const spawnRoutePath = new URL("../../app/api/demo/spawn/route.ts", import.meta.url);
const cleanupRoutePath = new URL("../../app/api/demo/cleanup/route.ts", import.meta.url);

function capacityTx(activeCount, retryAt = null) {
  const calls = [];
  return {
    calls,
    async $queryRaw(strings) {
      calls.push(strings.join("?"));
      return [];
    },
    user: {
      async count({ where }) {
        calls.push({ countWhere: where });
        return activeCount;
      },
      async findFirst(args) {
        calls.push({ findFirst: args });
        return retryAt ? { expiresAt: retryAt } : null;
      },
    },
  };
}

test("public demo capacity admits a spawn below the shared active-account cap", async () => {
  const tx = capacityTx(MAX_ACTIVE_DEMO_ACCOUNTS - 1);
  await assert.doesNotReject(assertDemoCapacity(tx, new Date("2026-11-30T00:00:00Z")));
  assert.match(tx.calls[0], /pg_advisory_xact_lock/);
  assert.equal(tx.calls[1].countWhere.isDemo, true);
});

test("repeated spawns stop at the bounded active-account cap", async () => {
  const retryAt = new Date("2026-11-30T01:00:00Z");
  let activeCount = 0;
  for (; activeCount < MAX_ACTIVE_DEMO_ACCOUNTS; activeCount += 1) {
    await assert.doesNotReject(
      assertDemoCapacity(capacityTx(activeCount), new Date("2026-11-30T00:00:00Z")),
    );
  }
  const tx = capacityTx(activeCount, retryAt);
  await assert.rejects(
    assertDemoCapacity(tx, new Date("2026-11-30T00:00:00Z")),
    (error) => error instanceof DemoCapacityError && error.retryAt === retryAt,
  );
  assert.match(tx.calls[0], /pg_advisory_xact_lock/);
  assert.equal(tx.calls[1].countWhere.isDemo, true);
  assert.ok(tx.calls[2].findFirst);
});

test("expired-demo cleanup locks only demo accounts whose expiry has passed", async () => {
  let sql = "";
  const tx = {
    async $queryRaw(strings, now) {
      sql = strings.join("?");
      assert.equal(now.toISOString(), "2026-11-30T00:00:00.000Z");
      return [{ id: "expired-demo" }];
    },
  };

  assert.deepEqual(await lockExpiredDemoUserIds(tx, new Date("2026-11-30T00:00:00Z")), ["expired-demo"]);
  assert.match(sql, /"isDemo"\s*=\s*TRUE/);
  assert.match(sql, /"expiresAt"\s*<=\s*\?/);
  assert.match(sql, /FOR UPDATE/);
});

test("cleanup authorization rejects missing or incorrect CRON_SECRET", () => {
  assert.equal(isValidCronAuthorization(null, "expected"), false);
  assert.equal(isValidCronAuthorization("Bearer wrong", "expected"), false);
  assert.equal(isValidCronAuthorization("Bearer expected", "expected"), true);
  assert.equal(isValidCronAuthorization("Bearer expected", ""), false);
});

test("spawn provisions only a new expiring demo identity in one transaction", async () => {
  const source = await readFile(spawnRoutePath, "utf8");
  assert.match(source, /export async function POST\(\)/);
  assert.doesNotMatch(source, /getServerSession|authOptions/);
  assert.match(source, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(source, /await assertDemoCapacity\(tx, now\)/);
  assert.match(source, /tx\.notification\.createMany/);
  assert.match(source, /isDemo:\s*true/);
  assert.match(source, /expiresAt,/);
  assert.match(source, /crypto\.randomBytes\(24\)/);
  assert.match(source, /credentials:\s*\{\s*email,\s*password:\s*demoPassword\s*\}/);
  assert.doesNotMatch(source, /password:\s*["']demo123["']/);
});

test("cleanup deletes only the locked expired demo identities and rejects unauthorized calls", async () => {
  const source = await readFile(cleanupRoutePath, "utf8");
  assert.match(source, /isValidCronAuthorization\(authorization, cronSecret\)/);
  assert.match(source, /lockExpiredDemoUserIds\(tx, now\)/);
  assert.match(source, /isDemo:\s*true/);
  assert.match(source, /expiresAt:\s*\{\s*lte:\s*now\s*\}/);
  assert.match(source, /id:\s*\{\s*in:\s*ids\s*\}/);
});
