const REVIEW_UNIQUE_FIELDS = ["productId", "reviewText", "reviewDate"];
const REVIEW_UNIQUE_CONSTRAINT = "Review_productId_reviewText_reviewDate_key";

function isReviewCompositeUniqueViolation(error) {
  if (!error || typeof error !== "object" || error.code !== "P2002") return false;

  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.length === REVIEW_UNIQUE_FIELDS.length &&
      REVIEW_UNIQUE_FIELDS.every((field) => target.includes(field));
  }

  return target === REVIEW_UNIQUE_CONSTRAINT || error.meta?.constraint === REVIEW_UNIQUE_CONSTRAINT;
}

/**
 * Create a Review, distinguishing a real insert from a match on the Review
 * composite key. Other unique conflicts are failures and are never disguised
 * as duplicates.
 */
export async function createReviewOrMatch(reviewDelegate, { data, where }) {
  try {
    const review = await reviewDelegate.create({ data });
    return { status: "created", review };
  } catch (error) {
    if (!isReviewCompositeUniqueViolation(error)) {
      return { status: "failed", error };
    }

    try {
      const review = await reviewDelegate.findUnique({ where });
      if (review) return { status: "matched", review };
      return { status: "failed", error };
    } catch (lookupError) {
      return { status: "failed", error: lookupError };
    }
  }
}

export function createReviewPersistenceCounts() {
  return { created: 0, matched: 0, failed: 0 };
}

export function recordReviewPersistenceOutcome(counts, outcome) {
  if (!counts || !["created", "matched", "failed"].includes(outcome)) {
    throw new TypeError("Invalid Review persistence outcome");
  }
  counts[outcome] += 1;
  return counts;
}

export function recordSentimentAnalysisAttempt(counts) {
  counts.total += 1;
  return counts;
}

export function buildSentimentAnalysisPersistence(counts, attempted) {
  const persistedOrMatched = counts.created + counts.matched;
  return {
    attempted,
    created: counts.created,
    matched: counts.matched,
    persistedOrMatched,
    failed: counts.failed,
    // Compatibility alias: rows whose INSERT was skipped because the
    // composite-key Review already existed. They still count as processed.
    duplicateSkipped: counts.matched,
  };
}

export function formatReviewUploadNotification(fileName, counts, invalidOrSkipped) {
  return `Dataset '${fileName}' selesai diproses. Review baru: ${counts.created}; duplikat yang sudah tersedia: ${counts.matched}; gagal disimpan: ${counts.failed}; baris tidak valid/dilewati: ${invalidOrSkipped}.`;
}
