import {
  lockExpiredDemoUserIds,
} from "./demo-abuse-guards.mjs";
import { lockKeywordSummaryProducts } from "./keyword-summary-lock.mjs";

/**
 * Returns demo user IDs that can be safely deleted.
 *
 * A user is blocked if another mapping or status event that will remain
 * after cleanup references that user as creator, validator, or actor.
 *
 * Repeats until stable because blocking one owner can cause records owned
 * by that user to remain, which may block other users in the same batch.
 *
 * @param {import("@prisma/client").Prisma.TransactionClient} tx
 * @param {string[]} candidateIds
 * @returns {Promise<string[]>}
 */
async function filterDemoUsersWithExternalReferences(tx, candidateIds) {
  let safeIds = [...new Set(candidateIds)];

  while (safeIds.length > 0) {
    const [creatorMappings, validatorMappings, actorEvents] = await Promise.all([
      tx.productMapping.findMany({
        where: {
          createdByUserId: { in: safeIds },
          ownerUserId: { notIn: safeIds },
        },
        select: { createdByUserId: true },
      }),

      tx.productMapping.findMany({
        where: {
          lastValidatedByUserId: { in: safeIds },
          ownerUserId: { notIn: safeIds },
        },
        select: { lastValidatedByUserId: true },
      }),

      tx.productMappingStatusEvent.findMany({
        where: {
          actorUserId: { in: safeIds },
          ownerUserId: { notIn: safeIds },
        },
        select: { actorUserId: true },
      }),
    ]);

    const blockedIds = new Set([
      ...creatorMappings.map((mapping) => mapping.createdByUserId),
      ...validatorMappings.map((mapping) => mapping.lastValidatedByUserId),
      ...actorEvents.map((event) => event.actorUserId),
    ].filter(Boolean));

    const nextSafeIds = safeIds.filter((id) => !blockedIds.has(id));

    if (nextSafeIds.length === safeIds.length) {
      return safeIds;
    }

    safeIds = nextSafeIds;
  }

  return [];
}

/**
 * Deletes expired demo accounts and their owned data in the caller's transaction.
 *
 * Product locks serialize cleanup with Review writers and keyword-summary workers.
 *
 * @param {import("@prisma/client").Prisma.TransactionClient} tx
 * @param {Date} now
 * @returns {Promise<number>}
 */

export async function cleanupExpiredDemoAccounts(tx, now) {
  const expiredIds = await lockExpiredDemoUserIds(tx, now);

  if (expiredIds.length === 0) return 0;

  const ids = await filterDemoUsersWithExternalReferences(tx, expiredIds);

  if (ids.length === 0) return 0;

  const products = await tx.product.findMany({
    where: { userId: { in: ids } },
    select: { id: true },
  });

  const productIds = products.map(({ id }) => id);

  if (productIds.length > 0) {
    await lockKeywordSummaryProducts(tx, productIds);
  }

  // 1. Delete processing stages and their dependent records.
  const stages = await tx.datasetProcessingStage.findMany({
    where: { ownerUserId: { in: ids } },
    select: { id: true },
  });

  const stageIds = stages.map(({ id }) => id);

  if (stageIds.length > 0) {
    await tx.datasetProcessingStageAttempt.deleteMany({
      where: { stageId: { in: stageIds } },
    });

    await tx.datasetProcessingStageRetryRequest.deleteMany({
      where: { stageId: { in: stageIds } },
    });

    await tx.datasetProcessingStage.deleteMany({
      where: {
        id: { in: stageIds },
        ownerUserId: { in: ids },
      },
    });
  }

  // 2. Notifications must be deleted before their outbox records.
  await tx.notification.deleteMany({
    where: { userId: { in: ids } },
  });

  await tx.notificationOutbox.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  // 3. Insights reference Products, ProductMappings, and snapshot Products.
  await tx.insight.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  // 4. Delete ProductMapping dependencies.
  await tx.productMappingStatusEvent.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  await tx.productMapping.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  // 5. Legacy migrations reference source/target Products and Datasets.
  await tx.legacyProductMigration.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  // 6. Delete MF01 ProductMaster mapping dependencies.
  await tx.productMasterMappingEvent.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  await tx.productMasterMapping.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  await tx.productMaster.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  // 7. Delete Product-owned analytics and transaction records.
  if (productIds.length > 0) {
    await tx.keywordSummary.deleteMany({
      where: { productId: { in: productIds } },
    });

    await tx.forecastModelSelection.deleteMany({
      where: { productId: { in: productIds } },
    });

    await tx.prediction.deleteMany({
      where: { productId: { in: productIds } },
    });

    await tx.review.deleteMany({
      where: { productId: { in: productIds } },
    });

    await tx.sales.deleteMany({
      where: { productId: { in: productIds } },
    });

    await tx.aiLog.deleteMany({
      where: { productId: { in: productIds } },
    });

    await tx.product.deleteMany({
      where: { id: { in: productIds } },
    });
  }

  // 8. Upload runs reference Datasets and must be deleted before Datasets.
  await tx.datasetUploadRun.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  await tx.dataset.deleteMany({
    where: { ownerUserId: { in: ids } },
  });

  // 9. Delete expired demo users last.
  const removed = await tx.user.deleteMany({
    where: {
      id: { in: ids },
      isDemo: true,
      expiresAt: { lte: now },
    },
  });

  return removed.count;
}
