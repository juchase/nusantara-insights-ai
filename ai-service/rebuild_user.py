"""CLI adapter for rebuilding Insights for a user's SALES products."""

import argparse

from sqlalchemy import text

from app.utils.db import SessionLocal
from rebuild_product import generate_insight_for_product


def rebuild_user(user_id: str, *, frequency: str = "D", scope: str | None = None):
    db = SessionLocal()
    results = []
    failures = []
    try:
        products = db.execute(
            text('''
                SELECT p.id FROM "Product" p
                JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
                WHERE p."userId"=:user_id AND d.type='SALES'
                ORDER BY p.id
            '''),
            {"user_id": user_id},
        ).fetchall()
        for (product_id,) in products:
            try:
                result = generate_insight_for_product(
                    product_id,
                    db,
                    frequency=frequency,
                    scope=scope,
                    owner_user_id=user_id,
                )
                db.commit()
                results.append(result)
                print(f"Insight {result.insight_id} tersimpan untuk {result.product_name} ({result.scope}/{result.frequency}).")
            except Exception as exc:
                db.rollback()
                failures.append((product_id, str(exc)))
                print(f"Rebuild Insight gagal untuk {product_id}: {exc}")
        return {"succeeded": results, "failed": failures}
    finally:
        db.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Rebuild Insight untuk produk SALES milik user")
    parser.add_argument("user_id")
    parser.add_argument("--frequency", choices=("D", "W"), default="D")
    parser.add_argument("--scope", choices=("SALES_ONLY",), help="Bulk rebuild dapat dipaksa ke SALES_ONLY; mapping gabungan ambigu harus dijalankan per Product.")
    args = parser.parse_args(argv)
    result = rebuild_user(args.user_id, frequency=args.frequency, scope=args.scope)
    print(f"Selesai: {len(result['succeeded'])} berhasil, {len(result['failed'])} gagal.")
    if result["failed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
