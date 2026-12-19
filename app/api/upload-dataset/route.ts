// app/api/upload/route.ts (Next.js)

import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import Papa from "papaparse";
import { prisma } from "@/lib/prisma";
import { extractAspect } from "@/lib/aspect-extractor";
import { getServerSession } from "next-auth";
import { authOptions } from "../auth/[...nextauth]/route";
import {
  analyzeSentimentInternally,
  createSentimentAnalysisSummary,
  DEFAULT_SENTIMENT_TIMEOUT_MS,
  recordSentimentAnalysisOutcome,
  resolveSentimentServiceUrl,
  sentimentForReviewPersistence,
  SentimentInputError,
  validateSentimentText,
} from "@/lib/internal-sentiment-client.mjs";
import { requestInternalService } from "@/lib/internal-api-client.mjs";
import { lockKeywordSummaryProducts } from "@/lib/keyword-summary-lock.mjs";
import { enqueueKeywordSummaryStages, processNextKeywordSummaryStage } from "@/lib/keyword-summary-stage.mjs";
import { enqueueSalesDownstreamStages } from "@/lib/sales-downstream-stage.mjs";
import { summarizeUploadAiPipeline } from "@/lib/upload-ai-pipeline.mjs";
import {
  buildSentimentAnalysisPersistence,
  createReviewPersistenceCounts,
  formatReviewUploadNotification,
} from "@/lib/review-upload-persistence.mjs";
import {
  isValidSalesQuantity,
  MAX_CSV_RECORDS,
  dataThroughDateMatches,
  findDuplicateSalesRowIndexes,
  readExternalProductKey,
  readProductName,
  validateDataThroughDate,
} from "@/lib/sales-upload-validation.mjs";
import {
  buildUploadFinalization,
  runOptionalUploadAction,
} from "@/lib/dataset-upload-lifecycle.mjs";
import {
  buildUploadBatchPlan,
  classifyUploadRecovery,
  summarizeCompletedBatchSentiments,
  summarizeUploadBatches,
  uploadBatchesNeedingClaim,
  uploadPlanMatches,
  uploadTotalsReconcile,
  validateBatchSentimentSummary,
} from "@/lib/upload-batch-ledger.mjs";
import {
  claimUploadBatch,
  commitClaimedUploadBatch,
  markUploadBatchFailed,
  renewUploadBatchLease,
} from "@/lib/upload-batch-persistence.mjs";
import { runUploadTestHook } from "@/lib/upload-test-hook.mjs";
import { isUploadedFile } from "@/lib/upload-file-validation.mjs";

const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET;
type CsvRow = Record<string, unknown>;
type UploadBatchRecord = {
  id: string;
  batchNumber: number;
  sourceRecordStart: number;
  sourceRecordEndExclusive: number;
  recordCount: number;
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";
  leaseExpiresAt: Date | null;
  acceptedCount: number;
  rejectedCount: number;
  reviewCreatedCount: number;
  reviewMatchedCount: number;
  sentimentSummary?: unknown;
};
type UploadRunRecord = {
  id: string;
  datasetId: string;
  ownerUserId: string;
  status: "PROCESSING" | "COMPLETED";
  checksum: string;
  datasetType: string;
  expectedBatchCount: number;
  expectedRecordCount: number;
  preRejectedCount: number;
  batches: UploadBatchRecord[];
  dataset?: {
    id: string;
    type: string;
    status: string;
    rowsAccepted: number;
    rowsRejected: number;
    checksum: string | null;
    ownerUserId: string;
    sourceSystem: string | null;
    dataThroughDate?: Date | string | null;
  };
};

function secretsMatch(supplied: string | null, expected: string | undefined): boolean {
  if (!supplied || !expected) return false;
  const suppliedBytes = Buffer.from(supplied, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (suppliedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(suppliedBytes, expectedBytes);
}
const SAFE_UPLOAD_ERROR_CODES = new Set([
  "UPLOAD_BATCH_CLAIM_LOST",
  "UPLOAD_VALIDATED_ROW_DATE_INVALID",
  "UPLOAD_VALIDATED_REVIEW_INVALID",
  "UPLOAD_VALIDATED_SALES_INVALID",
  "UPLOAD_RUN_NOT_FOUND",
  "UPLOAD_BATCH_TOTALS_UNCONFIRMED",
  "UPLOAD_FINALIZATION_UNCONFIRMED",
  "UPLOAD_FINAL_TOTALS_MISMATCH",
]);

function prismaErrorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  )
    return error.code;
  return undefined;
}

function safeUploadErrorCategory(error: unknown): string {
  const code = prismaErrorCode(error);
  if (code && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  if (error instanceof Error && SAFE_UPLOAD_ERROR_CODES.has(error.message))
    return error.message.toLowerCase();
  return "unexpected";
}

function parseDateOnly(value: unknown): Date | null {
  if (value === null || value === undefined) {
    return null;
  }

  const raw = String(value).trim();

  if (!raw) return null;

  let year: number;
  let month: number;
  let day: number;

  // Format ISO: YYYY-MM-DD
  const isoMatch = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);

  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    // Format Indonesia: DD/MM/YYYY
    const dmyMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);

    if (!dmyMatch) {
      return null;
    }

    day = Number(dmyMatch[1]);
    month = Number(dmyMatch[2]);
    year = Number(dmyMatch[3]);
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  // Validasi tanggal.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return date;
}

export async function POST(req: NextRequest) {
  let createdDatasetId: string | null = null;
  let createdDatasetType: "REVIEW" | "SALES" | null = null;
  let success = 0;
  let skipped = 0;
  let totalUploadRows = 0;
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const formData = await req.formData();
    const fileValue = formData.get("file");
    const uploadId = formData.get("uploadId");
    const dataThroughDateRaw = formData.get("dataThroughDate");

    if (!isUploadedFile(fileValue)) {
      return NextResponse.json({ error: "No file uploaded" }, { status: 400 });
    }
    const file = fileValue;
    if (!file.name.toLowerCase().endsWith(".csv")) {
      return NextResponse.json(
        { error: "Format yang didukung hanya CSV" },
        { status: 400 },
      );
    }
    if (file.size > 5 * 1024 * 1024) {
      return NextResponse.json(
        { error: "Ukuran berkas maksimal 5MB" },
        { status: 413 },
      );
    }
    const datasetType = formData.get("datasetType");
    if (datasetType !== "REVIEW" && datasetType !== "SALES") {
      return NextResponse.json(
        { error: "datasetType harus REVIEW atau SALES" },
        { status: 400 },
      );
    }
    if (
      typeof uploadId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        uploadId,
      )
    ) {
      return NextResponse.json(
        { error: "Identitas percobaan upload tidak valid" },
        { status: 400 },
      );
    }

    const csvText = await file.text();
    const parsed = Papa.parse(csvText, { header: true, skipEmptyLines: true });
    if (parsed.errors.length > 0) {
      return NextResponse.json(
        { error: "Struktur CSV tidak valid" },
        { status: 400 },
      );
    }
    const normalize = (obj: CsvRow): CsvRow => {
      const newObj: CsvRow = {};
      for (const key in obj) newObj[key.trim().toLowerCase()] = obj[key];
      return newObj;
    };
    const parsedRows = parsed.data as CsvRow[];
    if (parsedRows.length > MAX_CSV_RECORDS) {
      return NextResponse.json(
        {
          error: `CSV melebihi batas ${MAX_CSV_RECORDS.toLocaleString("id-ID")} record. Pecah berkas menjadi beberapa upload.`,
          validation: {
            maximumRecords: MAX_CSV_RECORDS,
            receivedRecords: parsedRows.length,
          },
        },
        { status: 413 },
      );
    }
    const hasOppositeTypeRows = parsedRows.some((item) => {
      const row = normalize(item);
      const hasReview =
        String(row.reviewtext ?? row.review ?? row.review_text ?? "").trim() !==
        "";
      const sales = row.sales ?? row.quantity;
      const hasSales =
        sales !== undefined && sales !== null && String(sales).trim() !== "";
      return datasetType === "REVIEW" ? hasSales : hasReview;
    });
    if (hasOppositeTypeRows) {
      return NextResponse.json(
        { error: `Dataset ${datasetType} tidak boleh berisi record tipe lain` },
        { status: 400 },
      );
    }
    let duplicateSalesRows: number[] = [];
    let duplicateSalesRowIndexes = new Set<number>();
    if (datasetType === "SALES") {
      duplicateSalesRowIndexes = findDuplicateSalesRowIndexes(
        parsedRows.map((item, index) => {
          const row = normalize(item);
          const externalKey = readExternalProductKey(row);
          const date = parseDateOnly(row.date ?? row.review_date);
          // Rows without an explicit key are distinct Products; invalid dates
          // cannot participate in a valid duplicate Product/date identity.
          return {
            productKey:
              externalKey === null ? `row:${index}` : `external:${externalKey}`,
            dateKey: date?.toISOString() ?? `invalid:${index}`,
          };
        }),
      );
      duplicateSalesRows = [...duplicateSalesRowIndexes]
        .map((index) => index + 2)
        .sort((a, b) => a - b);
    }

    const data = parsedRows.flatMap((item, index) => {
      const row = normalize(item);
      const date = parseDateOnly(row.date ?? row.review_date);

      if (!date) return [];

      const record = {
        row: item,
        sourceRecordNumber: index + 2,
      };

      if (datasetType === "REVIEW") {
        const review = String(
          row.reviewtext ?? row.review ?? row.review_text ?? "",
        ).trim();

        const rating = Number(row.rating);

        let isValidReview =
          Number.isInteger(rating) && rating >= 1 && rating <= 5;
        if (isValidReview) {
          try {
            validateSentimentText(review);
          } catch (error: unknown) {
            if (error instanceof SentimentInputError) {
              isValidReview = false;
            } else {
              throw error;
            }
          }
        }

        return isValidReview ? [record] : [];
      }

      if (duplicateSalesRowIndexes.has(index)) return [];

      if (datasetType === "SALES") {
        const sales = row.sales ?? row.quantity;

        if (!isValidSalesQuantity(sales)) return [];
      }

      return [record];
    });

    const initiallyRejected = parsedRows.length - data.length;
    totalUploadRows = parsedRows.length;
    skipped = initiallyRejected;
    if (data.length === 0)
      return NextResponse.json(
        {
          error: `CSV tidak berisi record ${datasetType} yang dapat diproses`,
          validation: { duplicateSalesRows },
        },
        { status: 400 },
      );
    console.log("📊 TOTAL BARIS DATA CSV:", data.length);

    let dataThroughDateValidation: {
      ok: boolean;
      date?: Date | null;
      dateString?: string | null;
      historical?: boolean;
      code?: string;
      error?: string;
      status?: number;
    } = { ok: true, date: null, dateString: null, historical: false };
    if (datasetType === "SALES") {
      if (dataThroughDateRaw !== null && typeof dataThroughDateRaw !== "string") {
        return NextResponse.json(
          {
            error: "dataThroughDate harus berupa tanggal valid dengan format YYYY-MM-DD.",
            code: "DATA_THROUGH_DATE_INVALID",
          },
          { status: 400 },
        );
      }
      const latestTransactionTime = data.reduce((latest, record) => {
        const row = normalize(record.row);
        const parsedDate = parseDateOnly(row.date ?? row.review_date);
        return parsedDate && parsedDate.getTime() > latest ? parsedDate.getTime() : latest;
      }, Number.NEGATIVE_INFINITY);
      const latestTransactionDate = Number.isFinite(latestTransactionTime)
        ? new Date(latestTransactionTime)
        : null;
      const suppliedSecret =
        typeof req.headers?.get === "function"
          ? req.headers.get("x-internal-api-secret")
          : null;
      const historicalAuthorized = secretsMatch(suppliedSecret, INTERNAL_API_SECRET);
      dataThroughDateValidation = validateDataThroughDate({
        value: dataThroughDateRaw,
        latestTransactionDate,
        now: new Date(),
        historicalAuthorized,
      });
      if (!dataThroughDateValidation.ok) {
        return NextResponse.json(
          {
            error: dataThroughDateValidation.error,
            code: dataThroughDateValidation.code,
          },
          {
            status:
              dataThroughDateValidation.status ??
              (dataThroughDateValidation.code === "HISTORICAL_IMPORT_UNAUTHORIZED" ? 403 : 400),
          },
        );
      }
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
    });

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const BATCH_SIZE = 50;
    const CONCURRENT_LIMIT = 5;
    const batchPlan = buildUploadBatchPlan(data, BATCH_SIZE);
    const preRejectedCount = parsedRows.length - data.length;

    const reviewPersistenceCounts = createReviewPersistenceCounts();

    const salesProductIds = new Set<string>();

    const checksum = createHash("sha256")
      .update(Buffer.from(await file.arrayBuffer()))
      .digest("hex");
    let dataset: {
      id: string;
      type: string;
      status: string;
      rowsAccepted: number;
      rowsRejected: number;
      checksum?: string | null;
    };
    let uploadRun: UploadRunRecord;
    try {
      const created = await prisma.$transaction(async (tx) => {
        const createdDataset = await tx.dataset.create({
          data: {
            id: uploadId,
            ownerUserId: user.id,
            type: datasetType,
            source: file.name,
            sourceSystem: "CSV_UPLOAD",
            displayName: file.name,
            checksum,
            status: "PROCESSING",
            schemaVersion: "mf02-v1",
            ...(dataThroughDateValidation.date
              ? {
                  dataThroughDate: dataThroughDateValidation.date,
                  sourceMetadata: {
                    dataThroughDateProvenance: dataThroughDateValidation.historical
                      ? "historical_import"
                      : "operational_upload",
                  },
                }
              : {}),
          },
        });
        const createdRun = await tx.datasetUploadRun.create({
          data: {
            uploadAttemptId: uploadId,
            checksum,
            datasetType,
            expectedBatchCount: batchPlan.length,
            expectedRecordCount: data.length,
            preRejectedCount,

            // Hubungkan Dataset melalui composite unique relation.
            dataset: {
              connect: {
                id_ownerUserId: {
                  id: createdDataset.id,
                  ownerUserId: user.id,
                },
              },
            },

            // ownerUserId dan uploadRunId diwariskan
            // melalui relasi nested create.
            batches: {
              create: batchPlan.map(
                ({
                  batchNumber,
                  sourceRecordStart,
                  sourceRecordEndExclusive,
                  recordCount,
                }) => ({
                  batchNumber,
                  sourceRecordStart,
                  sourceRecordEndExclusive,
                  recordCount,
                }),
              ),
            },
          },
          include: {
            batches: {
              orderBy: { batchNumber: "asc" },
            },
          },
        });
        return { dataset: createdDataset, uploadRun: createdRun };
      });
      dataset = created.dataset;
      uploadRun = created.uploadRun;
    } catch (error: unknown) {
      if (prismaErrorCode(error) !== "P2002") throw error;
      const existingRun = await prisma.datasetUploadRun.findFirst({
        where: { uploadAttemptId: uploadId, ownerUserId: user.id },
        include: {
          dataset: {
            select: {
              id: true,
              type: true,
              status: true,
              rowsAccepted: true,
              rowsRejected: true,
              checksum: true,
              ownerUserId: true,
              sourceSystem: true,
              dataThroughDate: true,
            },
          },
          batches: { orderBy: { batchNumber: "asc" } },
        },
      });
      if (!existingRun) {
        const legacy = await prisma.dataset.findFirst({
          where: {
            id: uploadId,
            ownerUserId: user.id,
            sourceSystem: "CSV_UPLOAD",
          },
          select: {
            id: true,
            type: true,
            status: true,
            rowsAccepted: true,
            rowsRejected: true,
          },
        });
        if (legacy)
          return NextResponse.json(
            {
              error:
                "Dataset lama tidak memiliki checkpoint upload; hasilnya perlu pemeriksaan sebelum retry.",
              dataset: { ...legacy, status: "UNKNOWN" },
              recovery: {
                status: "UNKNOWN",
                retryAllowed: false,
                action: "OPERATOR_REVIEW_REQUIRED",
              },
              statusUrl: `/api/datasets/${encodeURIComponent(legacy.id)}`,
            },
            { status: 202 },
          );
        return NextResponse.json(
          { error: "ID percobaan upload sudah terikat ke file lain" },
          { status: 409 },
        );
      }
      uploadRun = existingRun;
      if (
        !dataThroughDateMatches(
          uploadRun.dataset?.dataThroughDate ?? null,
          dataThroughDateValidation.date ?? null,
        )
      )
        return NextResponse.json(
          {
            error: "dataThroughDate berbeda dari upload awal; retry ditolak.",
            code: "UPLOAD_PLAN_WATERMARK_MISMATCH",
          },
          { status: 409 },
        );
      if (
        !uploadPlanMatches(uploadRun, {
          checksum,
          datasetType,
          plan: batchPlan,
          expectedRecordCount: data.length,
          preRejectedCount,
        })
      )
        return NextResponse.json(
          {
            error:
              "Identitas upload atau rencana batch tidak cocok; retry ditolak.",
          },
          { status: 409 },
        );
      if (
        uploadRun.datasetId !== uploadId ||
        uploadRun.ownerUserId !== user.id ||
        !uploadRun.dataset ||
        uploadRun.dataset.id !== uploadId ||
        uploadRun.dataset.sourceSystem !== "CSV_UPLOAD" ||
        uploadRun.dataset.ownerUserId !== user.id ||
        uploadRun.dataset.type !== datasetType ||
        uploadRun.dataset.checksum !== checksum
      ) {
        return NextResponse.json(
          { error: "Identitas Dataset ledger tidak konsisten; retry ditolak." },
          { status: 409 },
        );
      }
      dataset = uploadRun.dataset;
      const classified = classifyUploadRecovery(uploadRun);
      const recovery =
        classified.status === "COMPLETED" &&
        !uploadTotalsReconcile(uploadRun, uploadRun.batches)
          ? { status: "UNKNOWN", retryAllowed: false }
          : classified;
      if (
        recovery.status === "COMPLETED" &&
        !["PROCESSED", "PARTIAL"].includes(dataset.status)
      ) {
        return NextResponse.json(
          { error: "Status Dataset dan ledger upload tidak konsisten." },
          { status: 409 },
        );
      }
      if (recovery.status !== "COMPLETED" && dataset.status !== "PROCESSING") {
        return NextResponse.json(
          {
            error:
              "Status Dataset dan ledger upload tidak konsisten; retry ditolak.",
          },
          { status: 409 },
        );
      }
      if (recovery.status === "COMPLETED") {
        const completedSentiment =
          summarizeCompletedBatchSentiments(uploadRun.batches);
        const completedBatches = summarizeUploadBatches(uploadRun.batches);
        const completedReviewCounts = {
          created: completedBatches.reviewCreated,
          matched: completedBatches.reviewMatched,
          failed: 0,
        };
        return NextResponse.json(
          {
            message: "Upload sebelumnya sudah tersimpan lengkap.",
            dataset: {
              id: dataset.id,
              type: dataset.type,
              status: dataset.status,
              dataThroughDate: dataThroughDateValidation.dateString ?? null,
            },
            success: dataset.rowsAccepted,
            skipped: dataset.rowsRejected,
            existing: true,
            recovery,
            statusUrl: `/api/datasets/${encodeURIComponent(dataset.id)}`,
            sentimentAnalysis: {
              analyzedByAi: completedSentiment.analyzedByAi,
              fallbackNeutral: completedSentiment.fallbackNeutral,
              fallbackByReason: { ...completedSentiment.fallbackByReason },
            },
            sentimentAnalysisAttempts: {
              total: completedSentiment.attempted,
              analyzedByAi: completedSentiment.analyzedByAi,
              fallbackNeutral: completedSentiment.fallbackNeutral,
              fallbackByReason: { ...completedSentiment.fallbackByReason },
            },
            sentimentAnalysisPersistence: {
              ...buildSentimentAnalysisPersistence(
                completedReviewCounts,
                completedSentiment.attempted,
              ),
            },
          },
          { status: 200 },
        );
      }
      if (recovery.status === "RUNNING" || recovery.status === "UNKNOWN")
        return NextResponse.json(
          {
            message:
              recovery.status === "RUNNING"
                ? "Upload masih diproses oleh worker aktif."
                : "Hasil upload belum dapat dipastikan.",
            dataset: {
              id: dataset.id,
              type: dataset.type,
              status:
                recovery.status === "UNKNOWN" ? "UNKNOWN" : dataset.status,
            },
            existing: true,
            recovery: {
              ...recovery,
              action: recovery.retryAllowed
                ? "RETRY_SAME_UPLOAD"
                : "OPERATOR_REVIEW_REQUIRED",
            },
            statusUrl: `/api/datasets/${encodeURIComponent(dataset.id)}`,
          },
          { status: 202 },
        );
    }
    createdDatasetId = dataset.id;
    createdDatasetType = datasetType;
    const productCache = new Map<string, { id: string; name: string }>();
    let batchFailure: { batchNumber: number; category: string } | null = null;
    let claimedAnyBatch = false;

    const batchesToClaim = new Set(
      uploadBatchesNeedingClaim(uploadRun.batches).map(
        (batch) => batch.batchNumber,
      ),
    );
    for (const planned of batchPlan) {
      if (!batchesToClaim.has(planned.batchNumber)) continue;
      const batchRecord = uploadRun.batches.find(
        (item: { batchNumber: number }) =>
          item.batchNumber === planned.batchNumber,
      );
      if (!batchRecord) continue;
      const workerToken = randomUUID();
      const claimed = await claimUploadBatch(prisma, {
        batchId: batchRecord.id,
        uploadRunId: uploadRun.id,
        ownerUserId: user.id,
        workerToken,
      });
      // Never skip an earlier batch owned by a competing worker. A concurrent
      // request may have taken the next batch from the same stale run snapshot.
      if (!claimed) break;
      claimedAnyBatch = true;

      const prepared: Array<{
        row: CsvRow;
        productName: string;
        externalProductKey: string | null;
        category: string | null;
        date: Date;
        reviewText: string;
        rating: number | null;
        aspect: string | null;
        sentiment: string | null;
        sentimentResult: Awaited<
          ReturnType<typeof analyzeSentimentInternally>
        > | null;
        rejected: boolean;
      }> = [];
      const batchSentimentSummary = {
        attempted: 0,
        ...createSentimentAnalysisSummary(),
      };

      try {
        await runUploadTestHook("after-batch-claim", uploadId);
        for (
          let start = 0;
          start < planned.records.length;
          start += CONCURRENT_LIMIT
        ) {
          const stillOwned = await renewUploadBatchLease(prisma, {
            batchId: batchRecord.id,
            ownerUserId: user.id,
            workerToken,
          });
          if (!stillOwned) throw new Error("UPLOAD_BATCH_CLAIM_LOST");
          const chunk = planned.records.slice(start, start + CONCURRENT_LIMIT);
          const chunkPrepared = await Promise.all(
            chunk.map(async ({ row }) => {
              const normalized = normalize(row);
              const productName = readProductName(normalized);
              const reviewText = String(
                normalized.reviewtext ??
                  normalized.review ??
                  normalized.review_text ??
                  "",
              ).trim();
              const date = parseDateOnly(
                normalized.date ?? normalized.review_date,
              );
              if (!date) throw new Error("UPLOAD_VALIDATED_ROW_DATE_INVALID");
              const ratingValue = Number(normalized.rating);
              const rating =
                Number.isInteger(ratingValue) &&
                ratingValue >= 1 &&
                ratingValue <= 5
                  ? ratingValue
                  : null;
              let sentiment: string | null = null;
              let sentimentResult: Awaited<
                ReturnType<typeof analyzeSentimentInternally>
              > | null = null;
              let rejected = false;
              const aspect = reviewText ? extractAspect(reviewText) : null;
              if (datasetType === "REVIEW") {
                if (!reviewText || rating === null)
                  throw new Error("UPLOAD_VALIDATED_REVIEW_INVALID");
                try {
                  validateSentimentText(reviewText);
                } catch (error: unknown) {
                  if (error instanceof SentimentInputError) {
                    rejected = true;
                  } else {
                    throw error;
                  }
                }
                if (!rejected) {
                  batchSentimentSummary.attempted += 1;
                  try {
                    sentimentResult = await analyzeSentimentInternally({
                      serviceUrl: resolveSentimentServiceUrl(),
                      secret: INTERNAL_API_SECRET,
                      text: reviewText,
                      timeoutMs: DEFAULT_SENTIMENT_TIMEOUT_MS,
                    });
                  } catch (error: unknown) {
                    if (error instanceof SentimentInputError) {
                      batchSentimentSummary.attempted -= 1;
                      rejected = true;
                    } else {
                      throw error;
                    }
                  }
                  if (!rejected && sentimentResult) {
                    recordSentimentAnalysisOutcome(
                      batchSentimentSummary,
                      sentimentResult,
                    );
                    sentiment = sentimentForReviewPersistence(sentimentResult);
                  }
                }
              } else {
                const quantity = normalized.sales ?? normalized.quantity;
                if (!isValidSalesQuantity(quantity))
                  throw new Error("UPLOAD_VALIDATED_SALES_INVALID");
              }
              return {
                row,
                productName,
                externalProductKey: readExternalProductKey(normalized),
                category: normalized.category
                  ? String(normalized.category).trim()
                  : null,
                date,
                reviewText,
                rating,
                aspect,
                sentiment,
                sentimentResult,
                rejected,
              };
            }),
          );
          prepared.push(...chunkPrepared);
        }

        const rejectedCount = prepared.filter((item) => item.rejected).length;
        const acceptedCount = prepared.length - rejectedCount;
        const persistedSentimentSummary =
          datasetType === "REVIEW"
            ? validateBatchSentimentSummary(batchSentimentSummary)
            : null;
        let reviewCreatedCount = 0;
        let reviewMatchedCount = 0;
        await runUploadTestHook(
          "before-batch-commit-ownership-check",
          uploadId,
          planned.batchNumber,
          {
            batchId: batchRecord.id,
            uploadRunId: uploadRun.id,
            ownerUserId: user.id,
            workerToken,
            uploadId,
            batchNumber: planned.batchNumber,
          },
        );
        await commitClaimedUploadBatch(
          prisma,
          {
            batchId: batchRecord.id,
            uploadRunId: uploadRun.id,
            uploadId,
            batchNumber: planned.batchNumber,
            ownerUserId: user.id,
            workerToken,
            acceptedCount,
            rejectedCount,
            reviewCreatedCount,
            reviewMatchedCount,
          },
          async (tx: Prisma.TransactionClient) => {
            const batchProductCache = new Map<string, string>();
            const resolvedProductIds: string[] = [];

            // Resolve/create every Product before writing any Review in this batch.
            for (let index = 0; index < prepared.length; index++) {
              const item = prepared[index];
              if (item.rejected) continue;
              const productKey =
                item.externalProductKey === null
                  ? `record:${planned.records[index].sourceRecordNumber}`
                  : `external:${item.externalProductKey}`;
              let resolvedProductId = batchProductCache.get(productKey);
              if (!resolvedProductId && item.externalProductKey !== null) {
                const existingProduct = await tx.product.findFirst({
                  where: {
                    datasetId: dataset.id,
                    userId: user.id,
                    externalProductKey: item.externalProductKey,
                  },
                  select: { id: true },
                });
                resolvedProductId = existingProduct?.id;
              }
              if (!resolvedProductId) {
                const createdProduct = await tx.product.create({
                  data: {
                    userId: user.id,
                    datasetId: dataset.id,
                    externalProductKey: item.externalProductKey,
                    name: item.productName,
                    category: item.category,
                  },
                  select: { id: true },
                });
                resolvedProductId = createdProduct.id;
              }
              batchProductCache.set(productKey, resolvedProductId);
              if (!resolvedProductIds.includes(resolvedProductId))
                resolvedProductIds.push(resolvedProductId);
              productCache.set(productKey, {
                id: resolvedProductId,
                name: item.productName,
              });
            }

            if (datasetType === "REVIEW")
              await lockKeywordSummaryProducts(tx, resolvedProductIds);

            // All review writers acquire the shared Product lock before INSERT.
            for (let index = 0; index < prepared.length; index++) {
              const item = prepared[index];
              if (item.rejected) continue;
              const productKey =
                item.externalProductKey === null
                  ? `record:${planned.records[index].sourceRecordNumber}`
                  : `external:${item.externalProductKey}`;
              const resolvedProductId = batchProductCache.get(productKey);
              if (!resolvedProductId)
                throw new Error("UPLOAD_PRODUCT_RESOLUTION_FAILED");

              if (datasetType === "SALES") {
                const normalized = normalize(item.row);
                const quantity = Number(
                  normalized.sales ?? normalized.quantity,
                );
                await tx.sales.upsert({
                  where: {
                    productId_date: {
                      productId: resolvedProductId,
                      date: item.date,
                    },
                  },
                  update: { quantity },
                  create: {
                    productId: resolvedProductId,
                    date: item.date,
                    quantity,
                  },
                });
                salesProductIds.add(resolvedProductId);
              } else {
                const inserted = await tx.$queryRaw<Array<{ id: string }>>`
                INSERT INTO "Review" ("id", "productId", "reviewText", "rating", "sentiment", "reviewDate", "aspect")
                VALUES (${randomUUID()}, ${resolvedProductId}, ${item.reviewText}, ${item.rating!}, ${item.sentiment}, ${item.date}, ${item.aspect})
                ON CONFLICT ("productId", "reviewText", "reviewDate") DO NOTHING
                RETURNING "id"
              `;
                if (inserted.length === 1) reviewCreatedCount++;
                else reviewMatchedCount++;
              }
            }
            return {
              acceptedCount,
              rejectedCount,
              reviewCreatedCount,
              reviewMatchedCount,
              sentimentSummary: persistedSentimentSummary,
            };
          },
        );
        success += acceptedCount;
      } catch (error: unknown) {
        if (process.env.MF02_HTTP_E2E_DIAGNOSTICS === "1") {
          const meta =
            error &&
            typeof error === "object" &&
            "meta" in error &&
            error.meta &&
            typeof error.meta === "object"
              ? error.meta
              : null;

          console.error("MF02 batch diagnostic", {
            name: error instanceof Error ? error.name : typeof error,
            code: prismaErrorCode(error) ?? null,
            metaCode:
              meta && "code" in meta && typeof meta.code === "string"
                ? meta.code
                : null,
            metaMessage:
              meta && "message" in meta && typeof meta.message === "string"
                ? meta.message
                : null,
            message:
              error instanceof Error ? error.message.slice(0, 120) : null,
          });
        }

        const category = safeUploadErrorCategory(error);

        await markUploadBatchFailed(prisma, {
          batchId: batchRecord.id,
          uploadRunId: uploadRun.id,
          ownerUserId: user.id,
          workerToken,
          errorCategory: category,
        }).catch(() => undefined);

        batchFailure = {
          batchNumber: planned.batchNumber,
          category,
        };

        break;
      }
    }

    const refreshedRun = await prisma.datasetUploadRun.findFirst({
      where: { id: uploadRun.id, ownerUserId: user.id },
      include: { batches: { orderBy: { batchNumber: "asc" } } },
    });
    if (!refreshedRun) throw new Error("UPLOAD_RUN_NOT_FOUND");
    const batchSummary = summarizeUploadBatches(refreshedRun.batches);
    const totalsMatch = uploadTotalsReconcile(
      refreshedRun,
      refreshedRun.batches,
    );
    if (!totalsMatch) {
      const recovery = classifyUploadRecovery(refreshedRun);
      const safeRecovery =
        recovery.status === "UNKNOWN"
          ? {
              status: "UNKNOWN",
              retryAllowed: false,
              action: "OPERATOR_REVIEW_REQUIRED",
            }
          : {
              ...recovery,
              action: recovery.retryAllowed
                ? "RETRY_SAME_UPLOAD"
                : "WAIT_FOR_ACTIVE_WORKER",
            };
      return NextResponse.json(
        {
          message: batchFailure
            ? "Batch belum selesai dan dapat dilanjutkan setelah status diperiksa."
            : "Upload masih menunggu batch yang belum selesai.",
          dataset: { id: dataset.id, type: dataset.type, status: "PROCESSING" },
          recovery: safeRecovery,
          batches: batchSummary,
          failedBatch: batchFailure
            ? {
                batchNumber: batchFailure.batchNumber,
                category: batchFailure.category,
              }
            : undefined,
          statusUrl: `/api/datasets/${encodeURIComponent(dataset.id)}`,
        },
        { status: 202 },
      );
    }

    let finalizedDataset:
      | {
          id: string;
          type: string;
          status: string;
          rowsAccepted: number;
          rowsRejected: number;
        }
      | undefined;
    let finalizedByThisRequest = false;
    let keywordStages: Array<{ id: string; subjectProductId: string | null }> = [];
    let salesDownstreamStages: Array<{
      id: string;
      stageType: string;
      frequency: string | null;
      subjectProductId: string;
      status: string;
      errorCategory?: string | null;
    }> = [];
    await prisma.$transaction(async (tx) => {
      const lockedRun = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "DatasetUploadRun" WHERE "id" = ${uploadRun.id} AND "ownerUserId" = ${user.id} FOR UPDATE
      `;
      if (lockedRun.length !== 1) throw new Error("UPLOAD_RUN_NOT_FOUND");
      const latest = await tx.datasetUploadRun.findFirst({
        where: { id: uploadRun.id, ownerUserId: user.id },
        include: { batches: { orderBy: { batchNumber: "asc" } } },
      });
      if (!latest || !uploadTotalsReconcile(latest, latest.batches))
        throw new Error("UPLOAD_BATCH_TOTALS_UNCONFIRMED");
      if (latest.status === "COMPLETED") {
        finalizedDataset =
          (await tx.dataset.findFirst({
            where: { id: dataset.id, ownerUserId: user.id },
            select: {
              id: true,
              type: true,
              status: true,
              rowsAccepted: true,
              rowsRejected: true,
            },
          })) ?? undefined;
        return;
      }
      const accepted = latest.batches.reduce(
        (total, batch) => total + batch.acceptedCount,
        0,
      );
      const rejected =
        latest.preRejectedCount +
        latest.batches.reduce((total, batch) => total + batch.rejectedCount, 0);
      const finalization = buildUploadFinalization({
        accepted,
        total: accepted + rejected,
      });
      finalizedDataset = await tx.dataset.update({
        where: { id_ownerUserId: { id: dataset.id, ownerUserId: user.id } },
        data: { ...finalization },
      });
      await tx.datasetUploadRun.update({
        where: { id_ownerUserId: { id: latest.id, ownerUserId: user.id } },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      if (datasetType === "REVIEW") {
        const resolvedProducts = await tx.product.findMany({
          where: { datasetId: dataset.id, userId: user.id },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        const resolvedProductIds = resolvedProducts.map(({ id }) => id);
        keywordStages = await enqueueKeywordSummaryStages(tx, {
          uploadRunId: latest.id,
          ownerUserId: user.id,
          productIds: resolvedProductIds,
        });
      } else {
        const resolvedProducts = await tx.product.findMany({
          where: {
            datasetId: dataset.id,
            userId: user.id,
            sales: { some: {} },
          },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        salesDownstreamStages = await enqueueSalesDownstreamStages(tx, {
          uploadRunId: latest.id,
          ownerUserId: user.id,
          productIds: resolvedProducts.map(({ id }) => id),
        });
      }
      finalizedByThisRequest = true;
    });
    if (!finalizedDataset) throw new Error("UPLOAD_FINALIZATION_UNCONFIRMED");
    await runUploadTestHook("after-finalization-commit-503", uploadId);
    success = finalizedDataset.rowsAccepted;
    skipped = finalizedDataset.rowsRejected;
    totalUploadRows = success + skipped;

    const persistedRunBatches = await prisma.datasetUploadBatch.findMany({
      where: { uploadRunId: uploadRun.id, ownerUserId: user.id },
      select: {
        status: true,
        acceptedCount: true,
        rejectedCount: true,
        reviewCreatedCount: true,
        reviewMatchedCount: true,
        sentimentSummary: true,
      },
    });
    const persistedSummary = summarizeUploadBatches(persistedRunBatches);
    reviewPersistenceCounts.created = persistedSummary.reviewCreated;
    reviewPersistenceCounts.matched = persistedSummary.reviewMatched;
    reviewPersistenceCounts.failed = 0;
    const persistedSentimentSummary =
      summarizeCompletedBatchSentiments(persistedRunBatches);
    if (
      persistedSummary.accepted +
        persistedSummary.rejected +
        preRejectedCount !==
      totalUploadRows
    ) {
      throw new Error("UPLOAD_FINAL_TOTALS_MISMATCH");
    }

    // ── Opportunistic dispatch uses the same fenced stage worker as the persistent worker. ──
    const keywordResults: Array<{
      productId: string;
      status: "success" | "error" | "queued";
      category?: string;
    }> = [];
    const requestKeywordSummary = async ({
      stageId,
      retryCycle,
      attemptNumber,
      workerToken,
      inputFingerprint,
      productId,
      signal,
    }: {
      stageId: string;
      retryCycle: number;
      attemptNumber: number;
      workerToken: string;
      inputFingerprint: string;
      productId: string;
      signal: AbortSignal;
    }) =>
      requestInternalService({
        serviceUrl: resolveSentimentServiceUrl(),
        secret: INTERNAL_API_SECRET,
        path: `/update-keyword-summary/${encodeURIComponent(productId)}`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          input_fingerprint: inputFingerprint,
          stage_id: stageId,
          retry_cycle: retryCycle,
          attempt_number: attemptNumber,
          worker_token: workerToken,
        }),
        timeoutMs: 120000,
        signal,
      });

    if (claimedAnyBatch && finalizedByThisRequest && datasetType === "REVIEW") {
      for (const stage of keywordStages) {
        const productId = stage.subjectProductId;
        if (!productId) continue;
        try {
          const result = await processNextKeywordSummaryStage({
            prisma,
            stageId: stage.id,
            requestKeywordSummary,
          });
          keywordResults.push({
            productId,
            status: result.status === "success" ? "success" : "error",
            ...(result.status === "failed"
              ? { category: result.errorCategory }
              : result.status !== "success"
                ? { category: result.status }
                : {}),
          });
        } catch {
          // The durable stage remains available to the persistent worker.
          keywordResults.push({
            productId,
            status: "error",
            category: "stage_dispatch_failed",
          });
        }
      }
    }
    if (keywordStages.length > 0 && keywordResults.length === 0) {
      for (const stage of keywordStages) {
        if (!stage.subjectProductId) continue;
        keywordResults.push({
          productId: stage.subjectProductId,
          status: "queued",
        });
      }
    }

    // ── DURABLE SALES DOWNSTREAM REPORTING ─────────────────────────────────
    // FORECAST D/W and INSIGHT D are enqueued atomically during finalization.
    // The upload request never waits for AI work and only reports durable state.
    const pipelineResults: Array<{
      productId: string;
      productName: string;
      daily: "success" | "error" | "queued";
      weekly: "success" | "error" | "queued";
      insight: "success" | "error" | "skipped" | "queued";
      dailyFailure?: string;
      weeklyFailure?: string;
      insightFailure?: string;
    }> = [];

    if (datasetType === "SALES" && salesDownstreamStages.length > 0) {
      const salesProducts = await prisma.product.findMany({
        where: { datasetId: dataset.id, userId: user.id, sales: { some: {} } },
        select: { id: true, name: true },
        orderBy: { id: "asc" },
      });
      const stagesByProduct = new Map<string, typeof salesDownstreamStages>();
      for (const stage of salesDownstreamStages) {
        const list = stagesByProduct.get(stage.subjectProductId) ?? [];
        list.push(stage);
        stagesByProduct.set(stage.subjectProductId, list);
      }
      for (const product of salesProducts) {
        const productStages = stagesByProduct.get(product.id) ?? [];
        const stageFor = (stageType: string, frequency: string) =>
          productStages.find(
            (item) => item.stageType === stageType && item.frequency === frequency,
          );
        const statusFor = (stageType: string, frequency: string) => {
          const stage = stageFor(stageType, frequency);
          if (stage?.status === "COMPLETED") return "success" as const;
          if (stage?.status === "FAILED") return "error" as const;
          return "queued" as const;
        };
        const failureFor = (stageType: string, frequency: string) => {
          const stage = stageFor(stageType, frequency);
          return stage?.status === "FAILED"
            ? stage.errorCategory ?? "stage_failed"
            : undefined;
        };
        const daily = statusFor("FORECAST", "D");
        const weekly = statusFor("FORECAST", "W");
        const insight = statusFor("INSIGHT", "D");
        const dailyFailure = failureFor("FORECAST", "D");
        const weeklyFailure = failureFor("FORECAST", "W");
        const insightFailure = failureFor("INSIGHT", "D");
        pipelineResults.push({
          productId: product.id,
          productName: product.name,
          daily,
          weekly,
          insight,
          ...(dailyFailure ? { dailyFailure } : {}),
          ...(weeklyFailure ? { weeklyFailure } : {}),
          ...(insightFailure ? { insightFailure } : {}),
        });
      }
    }

    // ── KIRIM NOTIFIKASI KE USER ──────────────────────────────────────────
    const notificationCreated = await runOptionalUploadAction(async () => {
      await prisma.notification.create({
        data: {
          userId: session.user.id,
          title: "📊 Dataset Berhasil Diupload",
          message:
            datasetType === "REVIEW"
              ? formatReviewUploadNotification(
                  file.name,
                  reviewPersistenceCounts,
                  Math.max(0, skipped - reviewPersistenceCounts.failed),
                )
              : `Dataset '${file.name}' telah diproses. ${success} baris berhasil diproses; ${skipped} baris dilewati.`,
          type: "success",
        },
      });
    });
    if (!notificationCreated) {
      // Notification delivery is ancillary; it must not turn a persisted upload into an ambiguous failure.
      console.warn("Dataset upload notification was not created", {
        datasetId: dataset.id,
      });
    }

    return NextResponse.json({
      message: "Proses upload data selesai dengan sukses",
      dataset: {
        id: finalizedDataset.id,
        type: finalizedDataset.type,
        status: finalizedDataset.status,
        dataThroughDate: dataThroughDateValidation.dateString ?? null,
      },
      validation: { duplicateSalesRows },
      success,
      skipped,
      sentimentAnalysis: {
        analyzedByAi: persistedSentimentSummary.analyzedByAi,
        fallbackNeutral: persistedSentimentSummary.fallbackNeutral,
        fallbackByReason: { ...persistedSentimentSummary.fallbackByReason },
      },
      sentimentAnalysisAttempts: {
        total: persistedSentimentSummary.attempted,
        analyzedByAi: persistedSentimentSummary.analyzedByAi,
        fallbackNeutral: persistedSentimentSummary.fallbackNeutral,
        fallbackByReason: { ...persistedSentimentSummary.fallbackByReason },
      },
      sentimentAnalysisPersistence: {
        ...buildSentimentAnalysisPersistence(
          reviewPersistenceCounts,
          persistedSentimentSummary.attempted,
        ),
      },
      reviewPersistence: {
        ...reviewPersistenceCounts,
        duplicateSkipped: reviewPersistenceCounts.matched,
      },
      ...summarizeUploadAiPipeline(
        finalizedDataset.status,
        keywordResults,
        pipelineResults,
      ),
      downstreamStages:
        datasetType === "SALES"
          ? salesDownstreamStages.map((stage) => ({
              stageId: stage.id,
              stageType: stage.stageType,
              frequency: stage.frequency,
              productId: stage.subjectProductId,
              status: stage.status,
              ...(stage.errorCategory
                ? { errorCategory: stage.errorCategory }
                : {}),
            }))
          : [],
    });
  } catch (globalError: unknown) {
    if (process.env.MF02_HTTP_E2E_DIAGNOSTICS === "1") {
      console.error("MF02 upload diagnostic", {
        name:
          globalError instanceof Error ? globalError.name : typeof globalError,
        code: prismaErrorCode(globalError) ?? null,
        isError: globalError instanceof Error,
        validation:
          globalError instanceof Error &&
          globalError.name === "PrismaClientValidationError"
            ? {
                operation:
                  globalError.message
                    .match(
                      /Invalid `(?:tx|prisma)\.(\w+)\.(\w+)\(\)` invocation/,
                    )
                    ?.slice(1, 3)
                    .join(".") ?? null,
                issue:
                  globalError.message.match(
                    /Unknown argument [`']([^`']+)[`']/,
                  )?.[1] ??
                  globalError.message.match(
                    /Argument [`']([^`']+)[`'] is missing/,
                  )?.[1] ??
                  globalError.message.match(
                    /Invalid value for argument [`']([^`']+)[`']/,
                  )?.[1] ??
                  null,
              }
            : null,
      });
    }
    const category = safeUploadErrorCategory(globalError);
    console.error("Dataset upload status requires verification", {
      datasetId: createdDatasetId,
      category,
    });
    if (createdDatasetId)
      return NextResponse.json(
        {
          error:
            "Status upload belum dapat dipastikan. Periksa status Dataset sebelum mencoba lagi.",
          dataset: {
            id: createdDatasetId,
            type: createdDatasetType,
            status: "UNKNOWN",
          },
          recovery: {
            status: "UNKNOWN",
            retryAllowed: false,
            action: "CHECK_STATUS_ENDPOINT",
          },
          statusUrl: `/api/datasets/${encodeURIComponent(createdDatasetId)}`,
        },
        { status: 503 },
      );
    return NextResponse.json(
      { error: "Upload tidak dapat dimulai. Periksa file dan coba lagi." },
      { status: 500 },
    );
  }
}
