import { prisma } from "@/lib/prisma";
import { summarizeSentiments } from "@/lib/sentiment-aggregation.mjs";
import { getServerSession } from "next-auth";
import { authOptions } from "../auth/[...nextauth]/route";
import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session || !session.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const productId = req.nextUrl.searchParams.get("productId");

  if (!productId) {
    return NextResponse.json({ error: "Product ID required" }, { status: 400 });
  }

  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      userId: session.user.id,
      dataset: { type: "REVIEW" },
    },
  });

  if (!product) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const reviews = await prisma.review.findMany({
    where: {
      productId,
    },
    orderBy: {
      reviewDate: "asc",
    },
  });

  const keywords = await prisma.keywordSummary.findMany({
    where: {
      productId,
    },
    orderBy: {
      count: "desc",
    },
    take: 10,
  });

  const totalReviews = reviews.length;

  const sentimentSummary = summarizeSentiments(reviews);

  const totalRating = reviews.reduce((sum, r) => sum + r.rating, 0);

  const avgRating = totalReviews > 0 ? totalRating / totalReviews : 0;

  const sentimentStats = {
    ...sentimentSummary.percentages,
  };

  const chartMap = new Map<string, number>();

  reviews.forEach((r) => {
    const key = new Date(r.reviewDate).toISOString().slice(0, 10);

    chartMap.set(key, (chartMap.get(key) || 0) + 1);
  });

  const chartData = Array.from(chartMap).map(([date, total]) => ({
    date,
    total,
  }));

  return NextResponse.json({
    totalReviews,
    avgRating,
    sentimentStats,
    chartData,
    topKeywords: keywords.map((k) => [k.word, k.count]),
  });
}
