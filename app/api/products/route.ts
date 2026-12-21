import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import {
  applyDatasetRoleCounts,
  buildProductRoleFilters,
} from "@/lib/product-dataset-role-counts.mjs";
import {
  addSalesInsightGenerationOptions,
  buildProductInsightContexts,
} from "@/lib/product-insight-contexts.mjs";

export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const ownerUserId = session.user.id;
    const roleFilters = buildProductRoleFilters(ownerUserId);
    const [products, reviewCounts, salesCounts] = await Promise.all([
      prisma.product.findMany({
        where: roleFilters.product,
        select: {
          id: true,
          name: true,
          category: true,
          createdAt: true,
          dataset: { select: { type: true } },
          _count: { select: { predictions: true } },
          insights: {
            where: { isActive: true, isStale: false },
            select: {
              id: true,
              productId: true,
              isActive: true,
              isStale: true,
              freq: true,
              sentimentAvailable: true,
              sentimentScore: true,
              healthScore: true,
              riskLevel: true,
              dominantIssue: true,
              scope: true,
              productMappingId: true,
              mappingVersion: true,
              mappingValidatedAt: true,
              mappingReviewProductId: true,
              mappingSalesProductId: true,
              updatedAt: true,
              product: { select: { userId: true } },
              productMapping: {
                include: {
                  reviewDataset: true,
                  salesDataset: true,
                  reviewProduct: { include: { dataset: true } },
                  salesProduct: { include: { dataset: true } },
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.review.groupBy({
        by: ["productId"],
        where: roleFilters.review,
        _count: { _all: true },
      }),
      prisma.sales.groupBy({
        by: ["productId"],
        where: roleFilters.sales,
        _count: { _all: true },
      }),
    ]);

    const productsWithRoleCounts: Array<{
      [key: string]: unknown;
      insights?: Array<Record<string, unknown>>;
    }> = applyDatasetRoleCounts(products, reviewCounts, salesCounts);
    return NextResponse.json(productsWithRoleCounts.map((product) => {
      const persistedContexts = buildProductInsightContexts(
        product.insights ?? [],
        ownerUserId,
      );
      const productCounts = product._count as { sales?: number } | undefined;
      const contexts = addSalesInsightGenerationOptions(persistedContexts, {
        hasSales: product.datasetType === "SALES" && Number(productCounts?.sales ?? 0) > 0,
      });
      return {
        ...product,
        contexts,
        // Keep the existing key and summary shape for callers during migration.
        insights: contexts,
      };
    }));
  } catch (error) {
    console.error("Error fetching products:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
