import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "../../auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";
import { isEligibleProductMappingPair } from "@/lib/product-mapping-policy.mjs";

const allowedTransitions = new Set(["VALIDATED", "REJECTED", "REVOKED"]);

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

export async function PATCH(request: NextRequest, context: { params: Promise<{ mappingId: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { mappingId } = await context.params;
  let body: Record<string, unknown>;
  try {
    const value: unknown = await request.json();
    body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }
  const status = typeof body.status === "string" ? body.status : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!allowedTransitions.has(status) || !reason || reason.length > 1000) {
    return NextResponse.json({ error: "Status transisi atau alasan tidak valid" }, { status: 400 });
  }

  try {
    const mapping = await prisma.$transaction(async (tx) => {
      const lockedMapping = await tx.$queryRaw<Array<{
        id: string;
        reviewDatasetId: string;
        salesDatasetId: string;
      }>>`SELECT "id", "reviewDatasetId", "salesDatasetId"
          FROM "ProductMapping"
          WHERE "id" = ${mappingId} AND "ownerUserId" = ${session.user.id}
          FOR UPDATE`;
      if (lockedMapping.length === 0) throw new Error("MF02_MAPPING_NOT_FOUND");

      if (status === "VALIDATED") {
        // Lock both source Datasets in stable order, then re-read their current
        // roles/status in this same transaction before recording validation.
        for (const datasetId of [lockedMapping[0].reviewDatasetId, lockedMapping[0].salesDatasetId].sort()) {
          await tx.$queryRaw`SELECT "id" FROM "Dataset"
            WHERE "id" = ${datasetId} AND "ownerUserId" = ${session.user.id}
            FOR UPDATE`;
        }
        const current = await tx.productMapping.findFirst({
          where: { id: mappingId, ownerUserId: session.user.id },
          include: {
            reviewProduct: { select: { id: true, userId: true, datasetId: true, dataset: { select: { id: true, ownerUserId: true, type: true, status: true } } } },
            salesProduct: { select: { id: true, userId: true, datasetId: true, dataset: { select: { id: true, ownerUserId: true, type: true, status: true } } } },
          },
        });
        if (!current ||
          current.reviewDatasetId !== current.reviewProduct.datasetId ||
          current.salesDatasetId !== current.salesProduct.datasetId ||
          !isEligibleProductMappingPair(current.reviewProduct, current.salesProduct, session.user.id)) {
          throw new Error("MF02_MAPPING_DATASET_NOT_READY");
        }
      }

      await tx.$queryRaw`SELECT set_config('app.user_id', ${session.user.id}, true)`;
      await tx.$queryRaw`SELECT set_config('app.mapping_reason', ${reason}, true)`;
      return tx.productMapping.update({
        where: { id_ownerUserId: { id: mappingId, ownerUserId: session.user.id } },
        data: { status: status as "VALIDATED" | "REJECTED" | "REVOKED" },
      });
    });
    return NextResponse.json({ data: mapping });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "MF02_MAPPING_NOT_FOUND") {
      return NextResponse.json({ error: "Mapping tidak ditemukan" }, { status: 404 });
    }
    if (error instanceof Error && error.message === "MF02_MAPPING_DATASET_NOT_READY") {
      return NextResponse.json({ error: "Mapping hanya dapat divalidasi jika kedua Dataset masih PROCESSED dan sesuai tipe/owner" }, { status: 409 });
    }
    const code = errorCode(error);
    if (code === "P2025") return NextResponse.json({ error: "Mapping tidak ditemukan" }, { status: 404 });
    if (code === "P2002") return NextResponse.json({ error: "Konflik mapping aktif" }, { status: 409 });
    if (code === "P2010" || code === "P2004") return NextResponse.json({ error: "Transisi mapping ditolak oleh aturan integritas" }, { status: 409 });
    console.error("ProductMapping transition failed", { code: errorCode(error) ?? "unexpected" });
    return NextResponse.json({ error: "Gagal memperbarui status mapping" }, { status: 500 });
  }
}
