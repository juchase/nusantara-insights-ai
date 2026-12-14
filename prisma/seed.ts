// prisma/seed.ts
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

async function main() {
  await prisma.$transaction(async (tx) => {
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
  // ... kode untuk mengisi data baru (optional)
}

main()
  .then(() => prisma.$disconnect())
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
