import { Prisma, PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

async function main() {
  console.log("Sedang menghapus data...");

  // Urutan penting: hapus tabel anak (child) baru tabel induk jika ada relasi
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const products = await tx.product.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    });

    // Use the same advisory-lock namespace as Review writers and the keyword worker.
    for (const { id } of products) {
      await tx.$queryRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${id}, 9102))
      `;
    }

    await tx.keywordSummary.deleteMany();
    await tx.review.deleteMany();
  });

  console.log("Data berhasil dibersihkan! ✅");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
