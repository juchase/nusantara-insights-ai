// app/api/product-ranking/route.ts
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "../auth/[...nextauth]/route";

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const products = await prisma.product.findMany({
      where: {
        userId: session.user.id, // perbaikan utama
        dataset: { type: "REVIEW" },
      },
      include: {
        reviews: {
          select: { sentiment: true, rating: true },
        },
      },
    });

    // Filter produk yang punya review > 0
    const ranked = products
      .filter((p) => p.reviews.length > 0) // lebih aman daripada _count
      .map((p) => {
        const analyzedReviews = p.reviews.filter((r) =>
          r.sentiment === "positive" || r.sentiment === "negative" || r.sentiment === "neutral",
        );
        const analyzedTotal = analyzedReviews.length;
        const positive = analyzedReviews.filter(
          (r) => r.sentiment === "positive",
        ).length;
        const negative = analyzedReviews.filter(
          (r) => r.sentiment === "negative",
        ).length;
        const total = p.reviews.length;
        const avgRating =
          p.reviews.reduce((sum, r) => sum + (r.rating ?? 0), 0) / total;
        const positiveRate =
          analyzedTotal > 0 ? Math.round((positive / analyzedTotal) * 100) : null;
        const negativeRate =
          analyzedTotal > 0 ? Math.round((negative / analyzedTotal) * 100) : null;
        const healthScore = analyzedTotal > 0
          ? Math.min(100, Math.max(0, Math.round(
              50 + (positive / analyzedTotal) * 100 * 0.3 - (negative / analyzedTotal) * 100 * 0.2,
            )))
          : null;
        const riskLevel = healthScore === null
          ? "unavailable"
          : healthScore < 35 ? "high" : healthScore < 55 ? "medium" : "low";

        return {
          id: p.id,
          name: p.name,
          totalReviews: total,
          sentimentAvailable: analyzedTotal > 0,
          positiveRate,
          negativeRate,
          avgRating: Math.round(avgRating * 10) / 10,
          healthScore,
          riskLevel,
          dominantIssue: "unavailable",
          negativeCount: negative,
        };
      });

    if (ranked.length === 0) {
      return NextResponse.json({
        best: null,
        worst: null,
        mostComplaints: null,
        all: [],
        total: 0,
      });
    }

    const byHealth = [...ranked].sort((a, b) =>
      Number(b.healthScore !== null) - Number(a.healthScore !== null) ||
      (b.healthScore ?? -1) - (a.healthScore ?? -1),
    );
    const availableHealthRanks = byHealth.filter((product) => product.healthScore !== null);
    const byNegative = [...ranked].sort(
      (a, b) => b.negativeCount - a.negativeCount,
    );

    return NextResponse.json({
      best: availableHealthRanks[0] ?? null,
      worst: availableHealthRanks[availableHealthRanks.length - 1] ?? null,
      mostComplaints: byNegative[0],
      all: byHealth,
      total: ranked.length,
    });
  } catch (error) {
    console.error("API error:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}
