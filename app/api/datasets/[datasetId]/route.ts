import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";
import { effectiveUploadStatus } from "@/lib/dataset-upload-lifecycle.mjs";
import { classifyUploadRecovery, summarizeUploadBatches, uploadTotalsReconcile } from "@/lib/upload-batch-ledger.mjs";

export async function GET(
  _request: Request,
  context: { params: Promise<{ datasetId: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { datasetId } = await context.params;
  try {
    const dataset = await prisma.dataset.findFirst({
      where: { id: datasetId, ownerUserId: session.user.id, sourceSystem: "CSV_UPLOAD" },
      select: {
        id: true,
        type: true,
        status: true,
        rowsAccepted: true,
        rowsRejected: true,
        checksum: true,
        dataThroughDate: true,
        createdAt: true,
        updatedAt: true,
        uploadRun: {
          select: {
            id: true,
            status: true,
            datasetId: true,
            ownerUserId: true,
            checksum: true,
            datasetType: true,
            expectedBatchCount: true,
            expectedRecordCount: true,
            preRejectedCount: true,
            batches: {
              orderBy: { batchNumber: "asc" },
              select: {
                batchNumber: true,
                sourceRecordStart: true,
                sourceRecordEndExclusive: true,
                recordCount: true,
                status: true,
                attemptCount: true,
                leaseExpiresAt: true,
                acceptedCount: true,
                rejectedCount: true,
                reviewCreatedCount: true,
                reviewMatchedCount: true,
                errorCategory: true,
                startedAt: true,
                completedAt: true,
              },
            },
          },
        },
      },
    });
    if (!dataset) return NextResponse.json({ error: "Dataset tidak ditemukan" }, { status: 404 });
    const datasetChecksum = dataset.checksum;
    const publicDataset = {
      id: dataset.id,
      type: dataset.type,
      status: dataset.status,
      rowsAccepted: dataset.rowsAccepted,
      rowsRejected: dataset.rowsRejected,
      dataThroughDate: dataset.dataThroughDate
        ? dataset.dataThroughDate.toISOString().slice(0, 10)
        : null,
      createdAt: dataset.createdAt,
      updatedAt: dataset.updatedAt,
    };
    if (dataset.uploadRun) {
      const run = dataset.uploadRun;
      const identityMatches = run.datasetId === dataset.id && run.ownerUserId === session.user.id
        && run.checksum === datasetChecksum && run.datasetType === dataset.type;
      const totalsMatch = identityMatches && uploadTotalsReconcile(run, run.batches);
      const datasetIsTerminal = ["PROCESSED", "PARTIAL"].includes(dataset.status);
      const stateMatches = (run.status === "COMPLETED" && datasetIsTerminal)
        || (run.status === "PROCESSING" && dataset.status === "PROCESSING");
      const recovery = totalsMatch && stateMatches ? classifyUploadRecovery(run) : { status: "UNKNOWN", retryAllowed: false };
      const consistentCompleted = run.status === "COMPLETED" && totalsMatch && stateMatches;
      const recoveryStatus = consistentCompleted ? "COMPLETED" : recovery.status;
      const safeRecovery = consistentCompleted ? { status: "COMPLETED", retryAllowed: false } : recovery;
      return NextResponse.json({
        dataset: { ...publicDataset, status: consistentCompleted ? dataset.status : recoveryStatus === "UNKNOWN" ? "UNKNOWN" : dataset.status },
        recovery: {
          ...safeRecovery,
          action: safeRecovery.retryAllowed ? "RETRY_SAME_UPLOAD" : safeRecovery.status === "RUNNING" ? "WAIT_FOR_ACTIVE_WORKER" : safeRecovery.status === "COMPLETED" ? "NONE" : "OPERATOR_REVIEW_REQUIRED",
          batches: summarizeUploadBatches(run.batches),
          totalBatches: run.expectedBatchCount,
          expectedRecords: run.expectedRecordCount,
          preRejected: run.preRejectedCount,
          batchDetails: run.batches.map((batch) => ({
            ...batch,
            leaseExpiresAt: undefined,
          })),
          totalsConsistent: totalsMatch,
        },
      });
    }
    const status = effectiveUploadStatus(dataset);
    if (status !== "UNKNOWN") return NextResponse.json({ dataset: { ...publicDataset, status } });

    const observed = await prisma.$transaction(async (tx) => {
      const productScope = { datasetId: dataset.id, userId: session.user.id };
      const [products, reviews, sales, keywordSummaries] = await Promise.all([
        tx.product.count({ where: productScope }),
        tx.review.count({ where: { product: productScope } }),
        tx.sales.count({ where: { product: productScope } }),
        tx.keywordSummary.count({ where: { product: productScope } }),
      ]);
      return { products, reviews, sales, keywordSummaries };
    });
    return NextResponse.json({
      dataset: { ...publicDataset, status: "UNKNOWN", persistedStatus: dataset.status },
      recovery: {
        action: "OPERATOR_REVIEW_REQUIRED",
        message: "Heartbeat upload kedaluwarsa. Jumlah berikut hanya observasi; jangan mengulang persistence otomatis.",
        observed,
      },
    });
  } catch {
    return NextResponse.json({ error: "Status Dataset belum dapat diperiksa" }, { status: 503 });
  }
}
