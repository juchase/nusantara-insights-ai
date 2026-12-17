import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "../auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";
import { isEligibleProductMappingPair } from "@/lib/product-mapping-policy.mjs";

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const [mappings, products] = await Promise.all([
      prisma.productMapping.findMany({
        where: { ownerUserId: session.user.id },
        include: {
          reviewDataset: { select: { id: true, displayName: true, source: true } },
          salesDataset: { select: { id: true, displayName: true, source: true } },
          reviewProduct: { select: { id: true, name: true, externalProductKey: true } },
          salesProduct: { select: { id: true, name: true, externalProductKey: true } },
          statusEvents: { orderBy: { createdAt: "asc" } },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.product.findMany({
        where: {
          userId: session.user.id,
          dataset: { ownerUserId: session.user.id, status: { in: ["PROCESSED", "PARTIAL"] }, type: { in: ["REVIEW", "SALES"] }, OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] },
        },
        select: {
          id: true,
          name: true,
          category: true,
          externalProductKey: true,
          datasetId: true,
          dataset: { select: { id: true, type: true, status: true, rowsAccepted: true, displayName: true } },
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
      }),
    ]);
    return NextResponse.json({
      data: mappings,
      eligibleProducts: {
        review: products.filter((product) => product.dataset.type === "REVIEW"),
        sales: products.filter((product) => product.dataset.type === "SALES"),
      },
    });
  } catch (error: unknown) {
    console.error("ProductMapping list failed", { code: errorCode(error) ?? "unexpected" });
    return NextResponse.json({ error: "Gagal memuat ProductMapping" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: Record<string, unknown>;
  try {
    const value: unknown = await request.json();
    body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }
  const { reviewDatasetId, salesDatasetId, reviewProductId, salesProductId } = body ?? {};
  if (![reviewDatasetId, salesDatasetId, reviewProductId, salesProductId].every((value) => typeof value === "string" && value.length > 0)) {
    return NextResponse.json({ error: "Dataset dan Product ID harus diisi" }, { status: 400 });
  }
  const reviewDatasetKey = reviewDatasetId as string;
  const salesDatasetKey = salesDatasetId as string;
  const reviewProductKey = reviewProductId as string;
  const salesProductKey = salesProductId as string;

  try {
    const mapping = await prisma.$transaction(async (tx) => {
      for (const datasetId of [reviewDatasetKey, salesDatasetKey].sort()) {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Dataset"
          WHERE "id" = ${datasetId} AND "ownerUserId" = ${session.user.id}
          FOR UPDATE`;
        if (locked.length !== 1) throw new Error("MF02_MAPPING_DATASET_NOT_READY");
      }
      const [reviewProduct, salesProduct] = await Promise.all([
        tx.product.findFirst({
          where: { id: reviewProductKey, userId: session.user.id, datasetId: reviewDatasetKey, dataset: { type: "REVIEW", status: { in: ["PROCESSED", "PARTIAL"] }, ownerUserId: session.user.id, OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] } },
          select: { id: true, name: true, externalProductKey: true, userId: true, datasetId: true, dataset: { select: { id: true, ownerUserId: true, type: true, status: true, rowsAccepted: true } } },
        }),
        tx.product.findFirst({
          where: { id: salesProductKey, userId: session.user.id, datasetId: salesDatasetKey, dataset: { type: "SALES", status: { in: ["PROCESSED", "PARTIAL"] }, ownerUserId: session.user.id, OR: [{ status: "PROCESSED" }, { status: "PARTIAL", rowsAccepted: { gt: 0 } }] } },
          select: { id: true, name: true, externalProductKey: true, userId: true, datasetId: true, dataset: { select: { id: true, ownerUserId: true, type: true, status: true, rowsAccepted: true } } },
        }),
      ]);
      if (!isEligibleProductMappingPair(reviewProduct, salesProduct, session.user.id)) {
        const identityMismatch = reviewProduct && salesProduct &&
          reviewProduct.userId === session.user.id &&
          salesProduct.userId === session.user.id &&
          reviewProduct.dataset?.type === "REVIEW" &&
          salesProduct.dataset?.type === "SALES" &&
          reviewProduct.dataset?.ownerUserId === session.user.id &&
          salesProduct.dataset?.ownerUserId === session.user.id &&
          ["PROCESSED", "PARTIAL"].includes(reviewProduct.dataset?.status ?? "") &&
          ["PROCESSED", "PARTIAL"].includes(salesProduct.dataset?.status ?? "");
        throw new Error(identityMismatch ? "MF02_MAPPING_PRODUCT_MISMATCH" : "MF02_MAPPING_DATASET_NOT_READY");
      }
      return tx.productMapping.create({
        data: {
          ownerUserId: session.user.id,
          createdByUserId: session.user.id,
          reviewDatasetId: reviewDatasetKey,
          salesDatasetId: salesDatasetKey,
          reviewProductId: reviewProductKey,
          salesProductId: salesProductKey,
          status: "PENDING",
          version: 1,
        },
      });
    });
    return NextResponse.json({ data: mapping }, { status: 201 });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "MF02_MAPPING_PRODUCT_MISMATCH") {
      return NextResponse.json({ error: "Produk REVIEW dan SALES tidak cocok. Cocokkan kunci produk eksternal; jika salah satu tidak tersedia, nama produk harus sama." }, { status: 409 });
    }
    if (error instanceof Error && error.message === "MF02_MAPPING_DATASET_NOT_READY") {
      return NextResponse.json({ error: "Produk hanya dapat dipetakan dari Dataset PROCESSED atau PARTIAL yang memiliki baris diterima, milik Anda, dengan tipe yang sesuai" }, { status: 409 });
    }
    if (errorCode(error) === "P2002") return NextResponse.json({ error: "Produk sudah memiliki mapping aktif pada cakupan dataset ini" }, { status: 409 });
    console.error("ProductMapping creation failed", { code: errorCode(error) ?? "unexpected" });
    return NextResponse.json({ error: "Gagal membuat mapping" }, { status: 500 });
  }
}
