import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { cleanupExpiredDemoAccounts } from "@/lib/demo-cleanup.mjs";
import {
  isValidCronAuthorization,
  lockExpiredDemoUserIds,
} from "@/lib/demo-abuse-guards.mjs";

export async function POST(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");
  if (!isValidCronAuthorization(authorization, cronSecret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const now = new Date();

    const deleted = await prisma.$transaction((tx) =>
      cleanupExpiredDemoAccounts(tx, now),
    );

    console.log(`Demo cleanup removed ${deleted} expired demo accounts.`);

    return NextResponse.json({ deleted });
  } catch (error) {
    console.error("❌ Cleanup error:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}
