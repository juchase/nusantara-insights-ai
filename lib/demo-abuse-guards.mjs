import crypto from "node:crypto";

export const MAX_ACTIVE_DEMO_ACCOUNTS = 20;

export class DemoCapacityError extends Error {
  constructor(retryAt) {
    super("Demo capacity reached");
    this.name = "DemoCapacityError";
    this.retryAt = retryAt ?? null;
  }
}

/** Serialize public spawns across app instances and enforce a hard active-account cap. */
export async function assertDemoCapacity(tx, now) {
  await tx.$queryRaw`
  SELECT pg_advisory_xact_lock(74123, 2)::text AS lock_result
`;

  const activeWhere = {
    isDemo: true,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
  const activeCount = await tx.user.count({ where: activeWhere });
  if (activeCount < MAX_ACTIVE_DEMO_ACCOUNTS) return;

  const nextExpiry = await tx.user.findFirst({
    where: { isDemo: true, expiresAt: { gt: now } },
    orderBy: { expiresAt: "asc" },
    select: { expiresAt: true },
  });
  throw new DemoCapacityError(nextExpiry?.expiresAt ?? null);
}

/** Lock only expired demo users so cleanup cannot act on non-demo accounts. */
export async function lockExpiredDemoUserIds(tx, now) {
  const rows = await tx.$queryRaw`
    SELECT "id"
    FROM "User"
    WHERE "isDemo" = TRUE AND "expiresAt" IS NOT NULL AND "expiresAt" <= ${now}
    FOR UPDATE
  `;
  return rows.map(({ id }) => id);
}

export function isValidCronAuthorization(authorization, secret) {
  if (!secret || !authorization) return false;
  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const actual = Buffer.from(authorization, "utf8");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
