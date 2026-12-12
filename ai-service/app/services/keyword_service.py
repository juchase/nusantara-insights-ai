import re
import spacy
import os
import hashlib
import json
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from app.utils.db import SessionLocal
from Sastrawi.StopWordRemover.StopWordRemoverFactory import StopWordRemoverFactory

# ── Muat model spaCy Indonesia ────────────────────────────────────────────────
# spaCy di sini HANYA dipakai untuk lemmatisasi (kata dasar), BUKAN untuk
# menentukan relevansi kata. POS tagging terlalu permisif karena meloloskan
# semua NOUN/ADJ termasuk kata netral seperti "aroma", "harum", "rasa".

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MODEL_PATH = os.path.join(BASE_DIR, "models", "id_core_news_sm", "id_core_news_sm-0.0.4")

try:
    nlp = spacy.load(MODEL_PATH)
except OSError:
    raise RuntimeError(f"Gagal memuat model. Pastikan folder model ada di: {MODEL_PATH}")

factory = StopWordRemoverFactory()
SASTRAWI_STOPWORDS = set(factory.get_stop_words())

CUSTOM_STOPWORDS = {
    "joss", "spesial", "mantap", "mantul", "top", "sip", "jos",
    "puas", "keren", "oke", "okay", "siap", "setuju", "terjangkau",
    "sangat", "banget", "bgt", "sekali", "terlalu", "amat", "nih", "kok",
    "recommended", "recommend", "good", "great", "nice", "best", "thanks",
    "terimakasih", "makasih", "toko", "seller", "admin", "aplikasi", "beli",
    "pesan", "order", "bintang", "ulasan", "review", "kak", "gan", "sis", "ya", "yg",
}
STOPWORDS = SASTRAWI_STOPWORDS | CUSTOM_STOPWORDS

# ── NEGATION WORDS ─────────────────────────────────────────────────────────────
# Kata yang mengindikasikan bahwa kata SETELAHNYA BISA jadi keluhan/kekurangan,
# bukan pujian. Contoh: "kurang renyah", "tidak segar", "gak enak"
# PENTING: trigger ini hanya jadi GERBANG KEDUA -- kata setelahnya TETAP harus
# ada di whitelist kategori (_WORD_TO_CATEGORY) agar lolos. Tanpa syarat ini,
# kata umum/typo apapun setelah "kurang"/"tidak" akan ikut lolos (lihat bug
# yang ditemukan: "kurang tau", "kurang pankai", "kurang perlu" semuanya
# tertangkap padahal bukan keluhan produk).
NEGATION_TRIGGERS = {"kurang", "tidak", "gak", "ga", "bukan", "tanpa", "minim", "kekurangan"}

# ── INTENSIFIER NEGATIF ────────────────────────────────────────────────────────
# Kata yang SELALU bermakna negatif tanpa perlu negasi tambahan
NEGATIVE_STANDALONE = {
    "rusak", "robek", "penyok", "bocor", "pecah", "retak", "tumpah",
    "lambat", "lama", "telat", "terlambat", "lelet",
    "mahal", "kemahalan",
    "expired", "kadaluarsa", "basi", "apek", "kotor", "berjamur", "berbau",
    "palsu", "tiruan", "beda", "berbeda", "salah", "hancur", "melempem",
    "cuek", "kecewa", "marah", "kesal", "menyengat",
    "buruk", "ampas", "kasar", "hambar",
}

# ── KATEGORISASI ────────────────────────────────────────────────────────────────
# Hanya kata yang LOLOS sebagai keluhan (lihat is_complaint_word) yang akan
# dipetakan ke kategori ini. Kategori dipakai untuk PENGELOMPOKAN tampilan,
# bukan untuk filter awal.
#
# Kata sifat netral/positif (bagus, enak, fresh, cocok, rapi, sedap, aman, dst)
# DITAMBAHKAN di sini secara sengaja -- bukan supaya mereka lolos begitu saja,
# tapi supaya KETIKA mereka muncul lewat jalur negasi ("kurang bagus",
# "kurang fresh", "tidak rapi"), hasilnya jatuh ke kategori bermakna
# ("Kualitas Tidak Sesuai") bukan "lainnya".
CATEGORY_MAPS = {
    "pengiriman": [
        "kirim", "kurir", "paket", "lambat", "lama", "ongkir",
        "sampe", "sampai", "ekspedisi", "resi", "antar", "telat",
        "terlambat", "lelet",
    ],
    "kemasan": [
        "kemas", "bungkus", "bocor", "tumpah", "plastik", "kotak",
        "dus", "segel", "pecah", "robek", "penyok", "basah", "rusak",
        "karton",
    ],
    "kualitas produk": [
        "rasa", "kualitas", "expired", "basi", "apek", "kotor", "berjamur",
        "berbau", "palsu", "tiruan", "beda", "berbeda", "sesuai", "hancur",
        "melempem", "salah", "kadaluarsa",
        # kata sifat netral/positif -- hanya bermakna keluhan saat didahului
        # negasi ("kurang enak", "tidak fresh", "tidak rapi")
        "enak", "bagus", "fresh", "cocok", "rapi", "rapih", "sedap",
        "renyah", "segar", "lengket", "licin",
    ],
    "harga": ["harga", "mahal", "kemahalan"],
    "pelayanan": [
        "pelayanan", "respon", "balas", "chat", "admin", "cuek",
        "ramah", "kecewa", "marah", "kesal", "menyengat",
    ],
}

_WORD_TO_CATEGORY: dict[str, str] = {}
for cat, words in CATEGORY_MAPS.items():
    for w in words:
        _WORD_TO_CATEGORY[w] = cat


def determine_category(word: str) -> str:
    """Exact match — bukan substring match. 'aroma' tidak match 'roma' dsb."""
    return _WORD_TO_CATEGORY.get(word, "lainnya")


def is_complaint_word(lemma: str, prev_lemma: str | None) -> bool:
    """
    Tentukan apakah sebuah kata (setelah lemmatisasi) benar-benar
    mengindikasikan KELUHAN, bukan deskripsi netral/positif, kata umum,
    atau typo yang tidak relevan.

    Dua jalur kata dianggap keluhan:
    1. Kata itu sendiri SELALU negatif (NEGATIVE_STANDALONE)
       contoh: "rusak", "lambat", "mahal" — tidak butuh konteks tambahan
    2. Kata itu didahului oleh negation trigger DAN kata itu sendiri
       ADA di whitelist kategori (_WORD_TO_CATEGORY)
       contoh: "kurang renyah" -> lolos KARENA "renyah" terdaftar di kategori
       Tanpa syarat whitelist ini, SEMUA kata setelah "kurang"/"tidak" akan
       lolos -- termasuk kata umum ("kurang tau", "kurang perlu") dan typo
       ("kurang pankai") yang bukan keluhan produk sama sekali. Ini adalah
       fix untuk bug di mana 48% hasil ekstraksi jatuh ke kategori "lainnya".
    """
    if lemma in NEGATIVE_STANDALONE:
        return True
    if prev_lemma in NEGATION_TRIGGERS and lemma in _WORD_TO_CATEGORY:
        return True
    return False


class KeywordProcessingError(Exception):
    def __init__(self, code: str, status_code: int, permanent: bool):
        super().__init__(code)
        self.code = code
        self.status_code = status_code
        self.permanent = permanent


def keyword_input_fingerprint(product_name, reviews) -> str:
    canonical = {
        "productName": product_name or "",
        "reviews": sorted(({
            "id": review["id"],
            "reviewText": review["reviewText"],
            "sentiment": review["sentiment"],
        } for review in reviews), key=lambda item: item["id"]),
    }
    encoded = json.dumps(canonical, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _lock_active_stage_claim(db, product_id: str, expected_fingerprint: str, stage_claim: dict) -> None:
    stage = db.execute(text('''
        SELECT s.id
        FROM "DatasetProcessingStage" s
        JOIN "Product" p
          ON p.id = s."subjectProductId"
         AND p."datasetId" = s."subjectDatasetId"
         AND p."userId" = s."ownerUserId"
        JOIN "Dataset" d
          ON d.id = p."datasetId"
         AND d."ownerUserId" = p."userId"
        JOIN "DatasetUploadRun" ur
          ON ur.id = s."uploadRunId"
         AND ur."datasetId" = s."triggerDatasetId"
         AND ur."ownerUserId" = s."ownerUserId"
        WHERE s.id = :stage_id
          AND s."stageType" = 'KEYWORD_SUMMARY'
          AND s."subjectProductId" = :product_id
          AND s."inputFingerprint" = :input_fingerprint
          AND s."retryCycle" = :retry_cycle
          AND s."attemptCount" = :attempt_number
          AND s."workerToken" = :worker_token
          AND s.status = 'PROCESSING'
          AND s."leaseExpiresAt" > clock_timestamp()
          AND s."triggerDatasetId" = s."subjectDatasetId"
          AND d.type = 'REVIEW'
          AND ur."datasetType" = 'REVIEW'
          AND ur.status = 'COMPLETED'
        FOR UPDATE OF s
    '''), {
        "stage_id": stage_claim["stage_id"],
        "product_id": product_id,
        "input_fingerprint": expected_fingerprint,
        "retry_cycle": stage_claim["retry_cycle"],
        "attempt_number": stage_claim["attempt_number"],
        "worker_token": stage_claim["worker_token"],
    }).fetchone()
    if not stage:
        raise KeywordProcessingError("stale_claim", 409, True)

    attempt = db.execute(text('''
        SELECT a.id
        FROM "DatasetProcessingStageAttempt" a
        WHERE a."stageId" = :stage_id
          AND a."retryCycle" = :retry_cycle
          AND a."attemptNumber" = :attempt_number
          AND a."workerToken" = :worker_token
          AND a.status = 'RUNNING'
        FOR UPDATE OF a
    '''), {
        "stage_id": stage_claim["stage_id"],
        "retry_cycle": stage_claim["retry_cycle"],
        "attempt_number": stage_claim["attempt_number"],
        "worker_token": stage_claim["worker_token"],
    }).fetchone()
    if not attempt:
        raise KeywordProcessingError("stale_claim", 409, True)


def update_keyword_summary(
    product_id: str,
    expected_fingerprint: str | None = None,
    stage_claim: dict | None = None,
):
    db = SessionLocal()
    try:
        db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:product_id, 9102))"), {"product_id": product_id})
        product_row = db.execute(
            text('''
                SELECT p.name, d.type FROM "Product" p
                JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
                WHERE p.id=:pid
            '''),
            {"pid": product_id},
        ).fetchone()
        if not product_row:
            raise KeywordProcessingError("product_not_found", 404, True)
        if product_row[1] != "REVIEW":
            raise KeywordProcessingError("review_product_required", 422, True)
        current_product_tokens = set()
        if product_row and product_row[0]:
            current_product_tokens = set(
                re.sub(r'[^a-z\s]', '', product_row[0].lower()).split()
            )

        dynamic_stopwords = STOPWORDS | current_product_tokens

        rows = db.execute(text("""
            SELECT id, "reviewText", sentiment FROM "Review"
            WHERE "productId" = :product_id AND "sentiment" IN ('negative', 'neutral')
            ORDER BY id
        """), {"product_id": product_id}).fetchall()

        fingerprint_reviews = [{"id": row[0], "reviewText": row[1], "sentiment": row[2]} for row in rows]
        actual_fingerprint = keyword_input_fingerprint(product_row[0], fingerprint_reviews)
        if expected_fingerprint and actual_fingerprint != expected_fingerprint:
            raise KeywordProcessingError("input_fingerprint_mismatch", 409, True)

        word_count: dict[str, int] = {}

        for row in rows:
            if not row or not row[1]:
                continue

            try:
                doc = nlp(row[1].lower())
            except Exception as error:
                raise KeywordProcessingError("keyword_dependency_unavailable", 503, False) from error
            tokens = list(doc)

            for i, token in enumerate(tokens):
                normalized = re.sub(r'[^a-z]', '', token.lemma_.strip())

                if len(normalized) <= 2:
                    continue
                if normalized in dynamic_stopwords:
                    continue

                # Ambil lemma kata SEBELUMNYA untuk cek negasi
                prev_lemma = None
                if i > 0:
                    prev_lemma = re.sub(r'[^a-z]', '', tokens[i - 1].lemma_.strip())

                # ── FILTER UTAMA — hanya kata yang benar-benar keluhan ────────
                if is_complaint_word(normalized, prev_lemma):
                    word_count[normalized] = word_count.get(normalized, 0) + 1

        top_words = sorted(word_count.items(), key=lambda x: -x[1])[:5]

        # Keep the Product advisory lock/input transaction, then fence the
        # durable stage and its active attempt immediately before persistence.
        # Retry/Core lock order is Stage -> Attempt; no path acquires Product
        # advisory lock while holding those row locks.
        if stage_claim is not None:
            if not expected_fingerprint:
                raise KeywordProcessingError("invalid_input_fingerprint", 422, True)
            _lock_active_stage_claim(db, product_id, expected_fingerprint, stage_claim)

        db.execute(
            text('DELETE FROM "KeywordSummary" WHERE "productId" = :product_id'),
            {"product_id": product_id},
        )

        for word, count in top_words:
            category = determine_category(word)
            db.execute(text("""
                INSERT INTO "KeywordSummary" (id, "productId", word, count, category)
                VALUES (gen_random_uuid(), :product_id, :word, :count, :category)
            """), {
                "product_id": product_id,
                "word":       word,
                "count":      count,
                "category":   category,
            })

        db.commit()
        print(f"🎯 Keluhan valid untuk {product_id}: {[w for w, _ in top_words]}")
        return True

    except KeywordProcessingError:
        db.rollback()
        raise
    except SQLAlchemyError as error:
        db.rollback()
        raise KeywordProcessingError("database_unavailable", 503, False) from error
    except Exception as error:
        db.rollback()
        raise KeywordProcessingError("keyword_processing_failed", 503, False) from error
    finally:
        db.close()


def update_all_products():
    db = SessionLocal()
    try:
        product_ids = db.execute(text('''
            SELECT p.id FROM "Product" p
            JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
            WHERE d.type='REVIEW'
        ''')).fetchall()
        results = []
        for (pid,) in product_ids:
            try:
                updated = update_keyword_summary(pid)
                results.append({"product_id": pid, "status": "success" if updated else "failed"})
            except Exception as e:
                print(f"❌ Gagal memperbarui keyword untuk {pid}: {e}")
                results.append({"product_id": pid, "status": "failed"})
        failed = sum(result["status"] == "failed" for result in results)
        print(f"✅ Keyword rebuild selesai: {len(results) - failed} berhasil, {failed} gagal.")
        return {
            "status": "partial" if failed else "success",
            "updated": len(results) - failed,
            "failed": failed,
            "results": results,
        }
    except Exception as e:
        print(f"❌ Error update_all_products: {e}")
        return {"status": "error", "updated": 0, "failed": 0, "results": []}
    finally:
        db.close()


def get_dominant_keyword(product_id: str):
    db = SessionLocal()
    try:
        row = db.execute(text("""
            SELECT category, SUM(count) as total_count
            FROM "KeywordSummary"
            WHERE "productId" = :product_id
            GROUP BY category
            ORDER BY total_count DESC, category ASC
            LIMIT 1
        """), {"product_id": product_id}).fetchone()
        # Karena yang kita butuhkan hanya kategorinya, return (None, category)
        return (None, row[0]) if row else (None, None)
    finally:
        db.close()
