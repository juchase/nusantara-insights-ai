import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";
import { buildForecastSelectionView } from "@/lib/forecast-selection-view.mjs";

export async function GET(request: NextRequest, context: { params: Promise<{ productId: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { productId } = await context.params;
  const frequency = request.nextUrl.searchParams.get("frequency") ?? "D";
  if (frequency !== "D" && frequency !== "W") return NextResponse.json({ error: "frequency harus D atau W" }, { status: 400 });

  const product = await prisma.product.findFirst({ where: { id: productId, userId: session.user.id, dataset: { type: "SALES" } }, select: { id: true } });
  if (!product) return NextResponse.json({ error: "Produk tidak ditemukan" }, { status: 404 });

  const [selection, latestPrediction] = await Promise.all([
    prisma.forecastModelSelection.findUnique({ where: { productId_frequency: { productId, frequency } } }),
    prisma.prediction.findFirst({ where: { productId, freq: frequency }, orderBy: [{ createdAt: "desc" }, { predictionDate: "desc" }] }),
  ]);

  return NextResponse.json(buildForecastSelectionView(selection, latestPrediction, frequency));
}
