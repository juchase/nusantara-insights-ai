import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "../auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { productId } = await req.json();
  if (typeof productId !== "string" || !productId) {
    return NextResponse.json({ error: "productId required" }, { status: 400 });
  }

  const product = await prisma.product.findFirst({
    where: { id: productId, userId: session.user.id, dataset: { type: "SALES" } },
    select: { id: true },
  });
  if (!product) return NextResponse.json({ error: "Produk penjualan tidak ditemukan" }, { status: 404 });
  return NextResponse.json(
    { error: "Forecast generation moved to Forecasting V2", code: "FORECAST_V2_REQUIRED" },
    { status: 410 },
  );
}
