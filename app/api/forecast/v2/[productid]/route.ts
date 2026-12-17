import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";
import { requestInternalService } from "@/lib/internal-api-client.mjs";
import { resolveSentimentServiceUrl } from "@/lib/internal-sentiment-client.mjs";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ productid: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { productid: productId } = await context.params;
  const frequency = request.nextUrl.searchParams.get("frequency") ?? "D";
  if (frequency !== "D" && frequency !== "W") {
    return NextResponse.json(
      { error: "frequency harus D atau W" },
      { status: 400 },
    );
  }

  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      userId: session.user.id,
      dataset: { type: "SALES" },
    },
    select: { id: true },
  });
  if (!product)
    return NextResponse.json(
      { error: "Produk tidak ditemukan" },
      { status: 404 },
    );

  const internalSecret = process.env.INTERNAL_API_SECRET;
  if (!internalSecret) {
    return NextResponse.json(
      { error: "INTERNAL_API_SECRET belum dikonfigurasi" },
      { status: 503 },
    );
  }

  try {
    const requestResult = await requestInternalService({
      serviceUrl: resolveSentimentServiceUrl(process.env),
      secret: internalSecret,
      path: `/forecast/v2/${encodeURIComponent(productId)}?frequency=${frequency}`,
      timeoutMs: 120000,
    });
    if (!requestResult.ok) {
      console.error("Forecasting V2 request failed", {
        category: requestResult.category,
      });
      return NextResponse.json(
        {
          error: "AI service tidak tersedia",
          category: requestResult.category,
        },
        {
          status: requestResult.category === "timeout" ? 504 : 503,
        },
      );
    }
    const response = requestResult.response;
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      console.error("Forecasting V2 upstream error", {
        status: response.status,
        detail:
          typeof payload?.detail === "string"
            ? payload.detail
            : "No detail provided",
      });

      return NextResponse.json(
        {
          error: "Forecasting V2 gagal",
          category:
            response.status === 401 || response.status === 403
              ? "authentication_rejected"
              : "upstream_http_error",
        },
        {
          status: response.status === 422 ? 422 : 502,
        },
      );
    }
    if (payload === null) {
      return NextResponse.json(
        { error: "AI service mengembalikan respons tidak valid" },
        { status: 502 },
      );
    }
    return NextResponse.json(payload);
  } catch {
    console.error("Forecasting V2 client failed", { category: "unexpected" });
    return NextResponse.json(
      { error: "AI service tidak dapat dijangkau" },
      { status: 503 },
    );
  }
}
