import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "../auth/[...nextauth]/route";
import {
  analyzeSentimentInternally,
  resolveSentimentServiceUrl,
  SentimentInputError,
  validateSentimentText,
} from "@/lib/internal-sentiment-client.mjs";

import {
  createReviewAndEnqueueKeywordSummaryStage,
} from "@/lib/keyword-summary-stage.mjs";

export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // ✅ PERBAIKAN: Cari review berdasarkan kepemilikan produk milik user terpilih
  const reviews = await prisma.review.findMany({
    where: {
      product: {
        userId: session.user.id, // Melompat ke tabel Product untuk cek userId
        dataset: { type: "REVIEW" },
      },
    },
    include: {
      product: {
        select: {
          id: true,
          name: true,
          category: true,
        },
      },
    },
    orderBy: {
      reviewDate: "desc",
    },
  });

  return NextResponse.json({
    data: reviews,
  });
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    const value: unknown = await request.json();
    body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { reviewText, rating, productId, aspect, reviewDate } = body ?? {};

  let normalizedReviewText: string;
  try {
    normalizedReviewText = validateSentimentText(reviewText);
  } catch (error) {
    if (error instanceof SentimentInputError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "Invalid review text." }, { status: 400 });
  }

  if (
    typeof productId !== "string" || !productId ||
    !Number.isInteger(Number(rating)) || Number(rating) < 1 || Number(rating) > 5 ||
    (reviewDate !== undefined && Number.isNaN(new Date(reviewDate as string | number).getTime()))
  ) {
    return NextResponse.json(
      { error: "Missing required fields" },
      { status: 400 },
    );
  }

  try {
    const product = await prisma.product.findFirst({
      where: { id: productId, userId: session.user.id, dataset: { type: "REVIEW" } },
      select: { id: true },
    });
    if (!product) {
      return NextResponse.json({ error: "Product not found" }, { status: 404 });
    }

    const sentimentResult = await analyzeSentimentInternally({
      serviceUrl: resolveSentimentServiceUrl(),
      secret: process.env.INTERNAL_API_SECRET,
      text: normalizedReviewText,
    });
    if (sentimentResult.status !== "analyzed") {
      const status = sentimentResult.reason === "missing_secret" || sentimentResult.reason === "unsafe_service_url" ? 503 : 502;
      return NextResponse.json({ error: "Analisis sentimen tidak tersedia." }, { status });
    }

    const result = await createReviewAndEnqueueKeywordSummaryStage(prisma, {
      ownerUserId: session.user.id,
      productId,
      reviewData: {
        reviewText: normalizedReviewText,
        rating: Number(rating),
        sentiment: sentimentResult.sentiment,
        aspect: typeof aspect === "string" && aspect ? aspect : "lainnya",
        reviewDate: reviewDate ? new Date(reviewDate as string | number) : new Date(),
      },
    });

    return NextResponse.json({
      data: result.review,
    });
  } catch (error: unknown) {
    console.error("Gagal menyimpan review", {
      category: error instanceof Error ? error.name : "unknown",
    });
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}
