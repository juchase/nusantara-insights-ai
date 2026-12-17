import { prisma } from "@/lib/prisma";
import { buildForecastSelectionView } from "@/lib/forecast-selection-view.mjs";

export type ReliabilityPrediction = {
  productId?: string;
  freq?: string | null;
  modelVersion?: string | null;
  createdAt?: Date | string;
  forecastGenerationId?: string | null;
};

export async function resolveForecastReliability(
  productId: string,
  frequency: "D" | "W",
  latestPrediction: ReliabilityPrediction | null,
) {
  if (!latestPrediction) {
    return buildForecastSelectionView(null, null, frequency);
  }

  const generationId = latestPrediction.forecastGenerationId ?? null;
  const [selection, generation] = await Promise.all([
    prisma.forecastModelSelection.findUnique({
      where: { productId_frequency: { productId, frequency } },
    }),
    generationId
      ? prisma.forecastGeneration.findUnique({
          where: { id: generationId },
          select: {
            id: true,
            productId: true,
            frequency: true,
            selectionSnapshot: true,
            createdAt: true,
          },
        })
      : Promise.resolve(null),
  ]);

  return buildForecastSelectionView(
    selection,
    { ...latestPrediction, productId: latestPrediction.productId ?? productId },
    frequency,
    generation,
  );
}
