import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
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

    const deleted = await prisma.$transaction(async (tx) => {
      const ids = await lockExpiredDemoUserIds(tx, now);
      if (ids.length === 0) return 0;

      const stages = await tx.datasetProcessingStage.findMany({
        where: { ownerUserId: { in: ids } },
        select: { id: true },
      });
      const stageIds = stages.map((stage) => stage.id);
      if (stageIds.length) {
        await tx.datasetProcessingStageAttempt.deleteMany({
          where: { stageId: { in: stageIds } },
        });
        await tx.datasetProcessingStage.deleteMany({
          where: { id: { in: stageIds }, ownerUserId: { in: ids } },
        });
      }

      await tx.notificationOutbox.deleteMany({ where: { ownerUserId: { in: ids } } });

      const products = await tx.product.findMany({ where: { userId: { in: ids } }, select: { id: true } });
      const productIds = products.map((product) => product.id);
      if (productIds.length) {
        await tx.insight.deleteMany({ where: { productId: { in: productIds } } });
        await tx.productMappingStatusEvent.deleteMany({ where: { ownerUserId: { in: ids } } });
        await tx.productMapping.deleteMany({ where: { ownerUserId: { in: ids } } });
        await tx.legacyProductMigration.deleteMany({ where: { ownerUserId: { in: ids } } });
        await tx.keywordSummary.deleteMany({ where: { productId: { in: productIds } } });
        await tx.forecastModelSelection.deleteMany({ where: { productId: { in: productIds } } });
        await tx.prediction.deleteMany({ where: { productId: { in: productIds } } });
        await tx.review.deleteMany({ where: { productId: { in: productIds } } });
        await tx.sales.deleteMany({ where: { productId: { in: productIds } } });
        await tx.aiLog.deleteMany({ where: { productId: { in: productIds } } });
        await tx.product.deleteMany({ where: { id: { in: productIds } } });
      }
      await tx.datasetUploadRun.deleteMany({ where: { ownerUserId: { in: ids } } });
      await tx.dataset.deleteMany({ where: { ownerUserId: { in: ids } } });
      await tx.notification.deleteMany({ where: { userId: { in: ids } } });
      const removed = await tx.user.deleteMany({
        where: {
          id: { in: ids },
          isDemo: true,
          expiresAt: { lte: now },
        },
      });
      return removed.count;
    });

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
