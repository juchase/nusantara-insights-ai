import { after, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { Product } from "@prisma/client";
import { requestInternalService } from "@/lib/internal-api-client.mjs";
import { resolveSentimentServiceUrl } from "@/lib/internal-sentiment-client.mjs";
import { lockKeywordSummaryProducts } from "@/lib/keyword-summary-lock.mjs";
import {
  assertDemoCapacity,
  DemoCapacityError,
} from "@/lib/demo-abuse-guards.mjs";

export const dynamic = "force-dynamic";

// Stable code-owned fixture identity. Product.name remains display-only.
const DEMO_FIXTURE_KEY = "demo-airgun-v1";
const PRODUCT_NAME = "Semprotan Angin Air Gun Duster";
const REVIEW_FIXTURE = [
  ["Produk sangat bagus, bersih dan tidak berdebu!", 5, "positive", "2025-10-01"],
  ["Semprotan anginnya kencang, puas.", 4, "positive", "2025-10-05"],
  ["Kemasan agak kurang rapi, tapi barangnya ok.", 3, "neutral", "2025-10-10"],
  ["Sayang barang datang terlambat.", 2, "negative", "2025-10-12"],
  ["Harga cukup mahal, tapi kualitas oke.", 4, "positive", "2025-10-15"],
] as const;
const SALES_FIXTURE = [4, 6, 3, 8, 5, 7, 2, 9, 4, 6] as const;
const DEMO_FORECAST_TIMEOUT_MS = 120_000;
const DEMO_INSIGHT_TIMEOUT_MS = 120_000;
const DEMO_KEYWORD_REBUILD_TIMEOUT_MS = 120_000;

export async function POST() {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  const demoPassword = crypto.randomBytes(24).toString("base64url");
  try {
    const demoUserId = crypto.randomUUID();
    const email = `demo_${demoUserId}@temp.nusantarainsight.ai`;
    let hashedPassword = "";
    let salesProduct: Product | undefined;
    let reviewProductId: string | undefined;

    await prisma.$transaction(async (tx) => {
      await assertDemoCapacity(tx, now);
      hashedPassword = await bcrypt.hash(demoPassword, 10);
      const newUser = await tx.user.create({
        data: {
          id: demoUserId,
          email,
          name: "Pengguna Demo",
          password: hashedPassword,
          role: "DEMO",
          isDemo: true,
          expiresAt,
        },
      });

      const [reviewDataset, salesDataset] = await Promise.all([
        tx.dataset.create({ data: { ownerUserId: newUser.id, type: "REVIEW", source: DEMO_FIXTURE_KEY, sourceSystem: "DEMO_FIXTURE", displayName: "Ulasan demo", status: "PROCESSED", rowsAccepted: REVIEW_FIXTURE.length } }),
        tx.dataset.create({ data: { ownerUserId: newUser.id, type: "SALES", source: DEMO_FIXTURE_KEY, sourceSystem: "DEMO_FIXTURE", displayName: "Penjualan demo", status: "PROCESSED", rowsAccepted: SALES_FIXTURE.length } }),
      ]);

      const [reviewProduct, sales] = await Promise.all([
        tx.product.create({ data: { id: crypto.randomUUID(), userId: newUser.id, datasetId: reviewDataset.id, externalProductKey: DEMO_FIXTURE_KEY, name: PRODUCT_NAME, category: "Elektronik" } }),
        tx.product.create({ data: { id: crypto.randomUUID(), userId: newUser.id, datasetId: salesDataset.id, externalProductKey: DEMO_FIXTURE_KEY, name: PRODUCT_NAME, category: "Elektronik" } }),
      ]);
      reviewProductId = reviewProduct.id;
      salesProduct = sales;

      await lockKeywordSummaryProducts(tx, [reviewProduct.id]);
      await tx.review.createMany({
        data: REVIEW_FIXTURE.map(([reviewText, rating, sentiment, date]) => ({
          productId: reviewProduct.id,
          reviewText,
          rating,
          sentiment,
          reviewDate: new Date(`${date}T00:00:00.000Z`),
        })),
      });
      await tx.sales.createMany({
        data: SALES_FIXTURE.map((quantity, index) => ({
          productId: sales.id,
          date: new Date(Date.UTC(2025, 8, 20 + index * 4)),
          quantity,
          promotionFlag: index % 3 === 0,
        })),
      });
      await tx.notification.createMany({
        data: [
          { userId: newUser.id, title: "Selamat Datang di NusantaraInsight AI!", message: "Anda sekarang menggunakan mode Demo.", type: "info" },
          { userId: newUser.id, title: "Dataset Demo Siap", message: "Ulasan dan penjualan demo disimpan sebagai dataset terpisah.", type: "success" },
        ],
      });
    });

    const internalSecret = process.env.INTERNAL_API_SECRET;
    if (salesProduct && internalSecret) {
      const aiServiceUrl = resolveSentimentServiceUrl(process.env);
      const salesProductId = salesProduct.id;
      const reviewProductIdForWarmup = reviewProductId;
      try {
        after(async () => {
          try {
            const sendInternalPost = async (
              path: string,
              timeoutMs: number,
              options: { headers?: HeadersInit; body?: BodyInit } = {},
            ) => {
              const request = await requestInternalService({
                serviceUrl: aiServiceUrl,
                secret: internalSecret,
                path,
                method: "POST",
                headers: options.headers,
                body: options.body,
                timeoutMs,
              });
              if (!request.ok || !request.response.ok) {
                throw new Error(
                  request.ok
                    ? `upstream_${request.response.status}`
                    : request.category,
                );
              }
            };

            const forecastDaily = sendInternalPost(
              `/forecast/v2/${encodeURIComponent(salesProductId)}?frequency=D`,
              DEMO_FORECAST_TIMEOUT_MS,
            );
            const forecastWeekly = sendInternalPost(
              `/forecast/v2/${encodeURIComponent(salesProductId)}?frequency=W`,
              DEMO_FORECAST_TIMEOUT_MS,
            );
            const insightDaily = forecastDaily.then(
              () =>
                sendInternalPost(
                  `/generate-insight/${encodeURIComponent(salesProductId)}`,
                  DEMO_INSIGHT_TIMEOUT_MS,
                  {
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ frequency: "D" }),
                  },
                ),
              () => undefined,
            );
            const keywordRebuild = reviewProductIdForWarmup
              ? sendInternalPost(
                  `/rebuild-keywords/${encodeURIComponent(reviewProductIdForWarmup)}`,
                  DEMO_KEYWORD_REBUILD_TIMEOUT_MS,
                )
              : Promise.resolve();

            const results = await Promise.allSettled([
              forecastDaily,
              forecastWeekly,
              insightDaily,
              keywordRebuild,
            ]);
            const failed = results.filter(
              (result) => result.status === "rejected",
            ).length;
            if (failed) {
              console.warn(`Demo AI initialization failures: ${failed}`);
            }
          } catch {
            console.warn("Demo AI initialization failed");
          }
        });
      } catch {
        console.warn("Demo AI warmup not scheduled: after_scheduling_failed");
      }
    } else if (!internalSecret) {
      console.warn("Demo AI initialization skipped: internal service configuration unavailable");
    }

    return NextResponse.json({
      success: true,
      expiresAt: expiresAt.toISOString(),
      credentials: { email, password: demoPassword },
    });
  } catch (error) {
    if (error instanceof DemoCapacityError) {
      const retryAt = error.retryAt?.getTime();
      const retryAfterSeconds = retryAt
        ? Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))
        : 300;
      return NextResponse.json(
        { error: "Demo sedang penuh. Silakan coba lagi beberapa saat." },
        { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
      );
    }
    console.error("Gagal membuat demo sandbox:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
