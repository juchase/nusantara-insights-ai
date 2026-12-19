import { prisma } from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "../../auth/[...nextauth]/route";
import { buildForecastSelectionView } from "@/lib/forecast-selection-view.mjs";
import { resolveForecastReliability } from "@/lib/forecast-reliability";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ productId: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { productId } = await params;
  const requestedFreq = req.nextUrl.searchParams.get("freq");
  if (requestedFreq && requestedFreq !== "D" && requestedFreq !== "W") {
    return NextResponse.json({ error: "freq harus D atau W" }, { status: 400 });
  }
  const freq: "D" | "W" | undefined =
    requestedFreq === "D" || requestedFreq === "W"
      ? requestedFreq
      : undefined;

  const product = await prisma.product.findFirst({
    where: { id: productId, userId: session.user.id, dataset: { type: "SALES" } },
    select: { id: true, dataset: { select: { dataThroughDate: true } } },
  });
  if (!product) return NextResponse.json({ error: "Produk tidak ditemukan" }, { status: 404 });

  const [sales, predictions] = await Promise.all([
    prisma.sales.findMany({ where: { productId }, orderBy: { date: "asc" }, select: { date: true, quantity: true } }),
    prisma.prediction.findMany({
      where: { productId, ...(freq ? { freq } : {}) },
      orderBy: { predictionDate: "asc" },
    }),
  ]);
  const latestPrediction = predictions.reduce<(typeof predictions)[number] | null>(
    (latest, item) => {
      if (!latest) return item;
      if (item.createdAt.getTime() !== latest.createdAt.getTime()) {
        return item.createdAt > latest.createdAt ? item : latest;
      }
      return item.predictionDate > latest.predictionDate ? item : latest;
    },
    null,
  );
  const metadataFrequency: "D" | "W" | undefined =
    freq ??
    (latestPrediction?.freq === "W" ? "W" : latestPrediction?.freq === "D" ? "D" : undefined);
  const reliability = metadataFrequency
    ? await resolveForecastReliability(productId, metadataFrequency, latestPrediction)
    : buildForecastSelectionView(null, null, "D");

  const lastActualDate = sales.length
    ? sales[sales.length - 1].date.toISOString().slice(0, 10)
    : null;
  const lastTransactionDate = lastActualDate;
  const dataThroughDate = product.dataset?.dataThroughDate
    ? product.dataset.dataThroughDate.toISOString().slice(0, 10)
    : null;
  const forecastGeneratedAt = predictions.length
    ? predictions.reduce((latest, item) => item.createdAt > latest ? item.createdAt : latest, predictions[0].createdAt).toISOString()
    : null;

  return NextResponse.json({
    sales,
    predictions,
    lastActualDate,
    lastTransactionDate,
    dataThroughDate,
    forecastGeneratedAt,
    ...reliability,
  });
}
