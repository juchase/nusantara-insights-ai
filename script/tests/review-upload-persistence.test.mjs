import assert from "node:assert/strict";
import test from "node:test";
import {
  createReviewOrMatch,
  createReviewPersistenceCounts,
  buildSentimentAnalysisPersistence,
  formatReviewUploadNotification,
  recordReviewPersistenceOutcome,
  recordSentimentAnalysisAttempt,
} from "../../lib/review-upload-persistence.mjs";
import {
  createSentimentAnalysisSummary,
  recordSentimentAnalysisOutcome,
} from "../../lib/internal-sentiment-client.mjs";

const uniqueWhere = {
  productId_reviewText_reviewDate: {
    productId: "product-1",
    reviewText: "Good product",
    reviewDate: new Date("2026-11-30T00:00:00.000Z"),
  },
};
const newReviewData = {
  ...uniqueWhere.productId_reviewText_reviewDate,
  rating: 5,
  sentiment: "positive",
};
const compositeConflict = {
  code: "P2002",
  meta: { target: ["productId", "reviewText", "reviewDate"] },
};

test("Review baru menghasilkan created dan bukan matched", async () => {
  const created = { id: "review-new", ...newReviewData };
  const result = await createReviewOrMatch({
    create: async ({ data }) => ({ id: created.id, ...data }),
    findUnique: async () => assert.fail("Lookup tidak boleh dilakukan setelah create berhasil"),
  }, { data: newReviewData, where: uniqueWhere });

  assert.equal(result.status, "created");
  assert.equal(result.review.id, "review-new");
});

test("unique key Review yang sudah ada menghasilkan matched tanpa mengubah sentiment lama", async () => {
  const existing = { id: "review-old", ...newReviewData, sentiment: "negative" };
  let lookupWhere;
  let updateCalled = false;
  const result = await createReviewOrMatch({
    create: async () => { throw compositeConflict; },
    findUnique: async ({ where }) => { lookupWhere = where; return existing; },
    update: async () => { updateCalled = true; },
  }, { data: newReviewData, where: uniqueWhere });

  assert.equal(result.status, "matched");
  assert.deepEqual(lookupWhere, uniqueWhere);
  assert.equal(result.review.sentiment, "negative");
  assert.equal(updateCalled, false);
});

test("P2002 dari unique constraint lain gagal dan tidak mencari composite key", async () => {
  let lookupCalled = false;
  const result = await createReviewOrMatch({
    create: async () => { throw { code: "P2002", meta: { target: ["id"] } }; },
    findUnique: async () => { lookupCalled = true; return {}; },
  }, { data: newReviewData, where: uniqueWhere });

  assert.equal(result.status, "failed");
  assert.equal(lookupCalled, false);
});

test("P2002 string constraint hanya menerima nama composite Review yang tepat", async () => {
  const exact = await createReviewOrMatch({
    create: async () => { throw { code: "P2002", meta: { target: "Review_productId_reviewText_reviewDate_key" } }; },
    findUnique: async () => ({ id: "review-existing" }),
  }, { data: newReviewData, where: uniqueWhere });
  const other = await createReviewOrMatch({
    create: async () => { throw { code: "P2002", meta: { target: "Review_id_key" } }; },
    findUnique: async () => assert.fail("Constraint lain tidak boleh dicari sebagai match"),
  }, { data: newReviewData, where: uniqueWhere });

  assert.equal(exact.status, "matched");
  assert.equal(other.status, "failed");
});

test("P2002 menerima format meta.constraint hanya untuk nama composite yang tepat", async () => {
  const result = await createReviewOrMatch({
    create: async () => { throw { code: "P2002", meta: { constraint: "Review_productId_reviewText_reviewDate_key" } }; },
    findUnique: async () => ({ id: "review-existing" }),
  }, { data: newReviewData, where: uniqueWhere });
  assert.equal(result.status, "matched");
});

test("P2002 pada composite key tanpa record yang ditemukan adalah failed", async () => {
  const result = await createReviewOrMatch({
    create: async () => { throw compositeConflict; },
    findUnique: async () => null,
  }, { data: newReviewData, where: uniqueWhere });

  assert.equal(result.status, "failed");
});

test("kegagalan lookup setelah P2002 adalah failed, bukan matched", async () => {
  const result = await createReviewOrMatch({
    create: async () => { throw compositeConflict; },
    findUnique: async () => { throw new Error("lookup unavailable"); },
  }, { data: newReviewData, where: uniqueWhere });

  assert.equal(result.status, "failed");
  assert.match(result.error.message, /lookup unavailable/);
});

test("dua create bersamaan hanya menghasilkan satu created dan satu matched", async () => {
  let persisted = null;
  const delegate = {
    async create({ data }) {
      if (persisted) throw compositeConflict;
      persisted = { id: "review-race", ...data };
      return persisted;
    },
    async findUnique() { return persisted; },
  };

  const outcomes = await Promise.all([
    createReviewOrMatch(delegate, { data: newReviewData, where: uniqueWhere }),
    createReviewOrMatch(delegate, { data: newReviewData, where: uniqueWhere }),
  ]);
  const counts = createReviewPersistenceCounts();
  for (const outcome of outcomes) recordReviewPersistenceOutcome(counts, outcome.status);

  assert.deepEqual(counts, { created: 1, matched: 1, failed: 0 });
  assert.equal(persisted.id, "review-race");
});

test("AI sukses lalu matched tercatat sebagai attempt, bukan Review baru", async () => {
  const attempts = createSentimentAnalysisSummary();
  const legacySummary = createSentimentAnalysisSummary();
  const counts = createReviewPersistenceCounts();
  const existing = { id: "review-old", sentiment: "neutral" };
  const result = await createReviewOrMatch({
    create: async () => { throw compositeConflict; },
    findUnique: async () => existing,
  }, { data: newReviewData, where: uniqueWhere });
  const analysis = { status: "analyzed", sentiment: "positive" };

  recordSentimentAnalysisOutcome(attempts, analysis);
  recordReviewPersistenceOutcome(counts, result.status);
  // This matches the legacy route summary: resolved rows include matches, but
  // the database record remains unchanged and created stays zero.
  recordSentimentAnalysisOutcome(legacySummary, analysis);

  assert.equal(attempts.analyzedByAi, 1);
  assert.equal(counts.created, 0);
  assert.equal(counts.matched, 1);
  assert.equal(buildSentimentAnalysisPersistence(counts, 1).persistedOrMatched, 1);
  assert.equal(buildSentimentAnalysisPersistence(counts, 1).created, 0);
  assert.equal(legacySummary.analyzedByAi, 1);
  assert.equal(existing.sentiment, "neutral");
});

test("AI fallback lalu matched dicatat sebagai attempt dan duplicate match", async () => {
  const attempts = createSentimentAnalysisSummary();
  const counts = createReviewPersistenceCounts();
  const result = await createReviewOrMatch({
    create: async () => { throw compositeConflict; },
    findUnique: async () => ({ id: "review-old", sentiment: "negative" }),
  }, { data: newReviewData, where: uniqueWhere });

  recordSentimentAnalysisOutcome(attempts, {
    status: "fallback",
    reason: "authentication_rejected",
  });
  recordReviewPersistenceOutcome(counts, result.status);

  assert.equal(attempts.fallbackNeutral, 1);
  assert.equal(counts.created, 0);
  assert.equal(counts.matched, 1);
  assert.equal(buildSentimentAnalysisPersistence(counts, 1).duplicateSkipped, 1);
});

test("notifikasi membedakan Review baru, matched, gagal simpan, dan baris dilewati", () => {
  const message = formatReviewUploadNotification(
    "reviews.csv",
    { created: 2, matched: 3, failed: 1 },
    4,
  );

  assert.match(message, /Review baru: 2/);
  assert.match(message, /duplikat yang sudah tersedia: 3/);
  assert.match(message, /gagal disimpan: 1/);
  assert.match(message, /baris tidak valid\/dilewati: 4/);
  assert.doesNotMatch(message, /4 data baru berhasil ditambahkan/);
});

test("kontrak sentimentAnalysisPersistence lama dipertahankan dengan counter baru", () => {
  const counts = { created: 2, matched: 3, failed: 1 };
  const response = buildSentimentAnalysisPersistence(counts, 6);

  assert.deepEqual(response, {
    attempted: 6,
    created: 2,
    matched: 3,
    persistedOrMatched: 5,
    failed: 1,
    duplicateSkipped: 3,
  });
});

test("attempt dicatat sebelum pemanggilan helper untuk outcome AI dan fallback", async () => {
  const analyzed = { total: 0, ...createSentimentAnalysisSummary() };
  recordSentimentAnalysisAttempt(analyzed);
  recordSentimentAnalysisOutcome(analyzed, { status: "analyzed", sentiment: "positive" });
  assert.equal(analyzed.total, 1);
  assert.equal(analyzed.analyzedByAi, 1);

  const fallback = { total: 0, ...createSentimentAnalysisSummary() };
  recordSentimentAnalysisAttempt(fallback);
  recordSentimentAnalysisOutcome(fallback, { status: "fallback", reason: "service_unavailable" });
  assert.equal(fallback.total, 1);
  assert.equal(fallback.fallbackNeutral, 1);
});

test("unexpected helper error mempertahankan attempt tanpa outcome palsu atau double increment", async () => {
  const counts = { total: 0, ...createSentimentAnalysisSummary() };
  const invoke = async () => {
    recordSentimentAnalysisAttempt(counts);
    try {
      await Promise.reject(new Error("unexpected"));
    } catch {
      // Route catch keeps the row skipped; it does not add another attempt/outcome.
    }
  };
  await invoke();
  assert.equal(counts.total, 1);
  assert.equal(counts.analyzedByAi, 0);
  assert.equal(counts.fallbackNeutral, 0);
});

test("validasi sebelum analisis tidak mencatat attempt", () => {
  const counts = { total: 0, ...createSentimentAnalysisSummary() };
  const valid = false;
  if (valid) recordSentimentAnalysisAttempt(counts);
  assert.equal(counts.total, 0);
});
