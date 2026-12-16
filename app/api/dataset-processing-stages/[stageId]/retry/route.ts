import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import type { Prisma } from "@prisma/client";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function responseError(status: number, code: string) {
  return NextResponse.json({ error: code, code }, { status });
}

function retryError(status: number, code: string) {
  return Object.assign(new Error(code), { status, code });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ stageId: string }> },
) {
  const session = await getServerSession(authOptions);
  const requesterId = session?.user?.id;
  if (!requesterId) return responseError(401, "UNAUTHORIZED");

  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (!idempotencyKey) return responseError(400, "IDEMPOTENCY_KEY_REQUIRED");
  if (!UUID_PATTERN.test(idempotencyKey)) return responseError(400, "INVALID_IDEMPOTENCY_KEY");

  const { stageId } = await context.params;
  try {
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const rows = await tx.$queryRaw<Array<{
        id: string;
        ownerUserId: string;
        status: string;
        retryCycle: number;
      }>>`
        SELECT "id", "ownerUserId", "status", "retryCycle"
        FROM "DatasetProcessingStage"
        WHERE "id" = ${stageId}
        FOR UPDATE
      `;
      const stage = rows[0];
      if (!stage || stage.ownerUserId !== requesterId) {
        throw retryError(404, "STAGE_NOT_FOUND");
      }

      const priorRequest = await tx.datasetProcessingStageRetryRequest.findUnique({
        where: { stageId_idempotencyKey: { stageId, idempotencyKey } },
        select: { retryCycle: true, requestedByUserId: true },
      });
      if (priorRequest) {
        if (priorRequest.requestedByUserId !== requesterId) {
          throw retryError(409, "IDEMPOTENCY_KEY_CONFLICT");
        }
        return { retryCycle: priorRequest.retryCycle, replay: true };
      }
      if (stage.status !== "FAILED") throw retryError(409, "STAGE_NOT_FAILED");

      const retryCycle = stage.retryCycle + 1;
      await tx.datasetProcessingStageRetryRequest.create({
        data: {
          stageId,
          retryCycle,
          idempotencyKey,
          requestedByUserId: requesterId,
          requestedByUserRef: requesterId,
        },
      });
      const updated = await tx.$executeRaw`
        UPDATE "DatasetProcessingStage"
        SET "status" = 'PENDING'::"DatasetProcessingStageStatus",
            "retryCycle" = ${retryCycle},
            "attemptCount" = 0,
            "nextAttemptAt" = clock_timestamp(),
            "workerToken" = NULL,
            "leaseExpiresAt" = NULL,
            "heartbeatAt" = NULL,
            "completedAt" = NULL,
            "errorCategory" = NULL,
            "updatedAt" = clock_timestamp()
        WHERE "id" = ${stageId}
          AND "ownerUserId" = ${requesterId}
          AND "status" = 'FAILED'::"DatasetProcessingStageStatus"
          AND "retryCycle" = ${stage.retryCycle}
      `;
      if (updated !== 1) throw retryError(409, "STAGE_NOT_FAILED");
      return { retryCycle, replay: false };
    });

    return NextResponse.json({
      status: "accepted",
      stageId,
      retryCycle: result.retryCycle,
      idempotentReplay: result.replay,
    }, { status: result.replay ? 200 : 202 });
  } catch (error) {
    if (typeof error === "object" && error !== null && "status" in error && "code" in error) {
      const routeError = error as { status: number; code: string };
      return responseError(routeError.status, routeError.code);
    }
    return responseError(500, "RETRY_REQUEST_FAILED");
  }
}
