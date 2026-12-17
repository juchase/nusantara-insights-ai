"""Rebuild canonical Insights for a user's lowest-confidence SALES products."""

import argparse

from sqlalchemy import text

from app.services.canonical_insight_generator import CanonicalInsightError, SqlAlchemyInsightRepository
from app.services.forecasting_v2.saved_forecast_context import load_saved_forecast_context
from app.services.keyword_service import update_keyword_summary
from app.services.product_mapping_service import resolve_validated_product_mapping
from app.utils.db import SessionLocal
from rebuild_product import generate_insight_for_product


def get_lowest_confidence_products(user_id: str, limit: int = 10, product_id: str | None = None):
    """Read only SALES products belonging to the requested owner."""
    db = SessionLocal()
    try:
        rows = db.execute(text("""
            SELECT i."productId", p.name, i.confidence
            FROM "Insight" i
            JOIN "Product" p ON i."productId" = p.id
            JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
            WHERE p."userId" = :user_id
              AND d.type = 'SALES'
              AND (:product_id IS NULL OR p.id = :product_id)
            ORDER BY i.confidence ASC, i."productId" ASC
            LIMIT :limit
        """), {"user_id": user_id, "product_id": product_id, "limit": limit}).fetchall()
        return rows
    finally:
        db.close()


def _validate_cli_context(scope: str, product_id: str | None, product_mapping_id: str | None):
    if scope not in {"SALES_ONLY", "MAPPED_COMBINED"}:
        raise ValueError("Scope Insight tidak didukung.")
    if scope == "SALES_ONLY" and product_mapping_id:
        raise ValueError("SALES_ONLY tidak menerima productMappingId.")
    if scope == "MAPPED_COMBINED" and (not product_id or not product_mapping_id):
        raise ValueError(
            "MAPPED_COMBINED memerlukan --product-id dan --product-mapping-id agar konteks mapping eksplisit."
        )


def _require_saved_forecast(db, sales_product_id: str, frequency: str):
    """Fail before refreshing any mapped keyword snapshot when no saved forecast exists."""
    try:
        forecast = load_saved_forecast_context(db, sales_product_id, frequency)
    except ValueError as exc:
        raise CanonicalInsightError("INVALID_FREQUENCY", str(exc), 400) from exc
    except LookupError as exc:
        raise CanonicalInsightError("FORECAST_UNAVAILABLE", str(exc), 409) from exc
    if (
        not isinstance(forecast, dict)
        or forecast.get("product_id") != sales_product_id
        or forecast.get("freq") != frequency
        or forecast.get("status") != "success"
    ):
        raise CanonicalInsightError(
            "FORECAST_CONTEXT_MISMATCH", "Saved forecast tidak cocok dengan Product atau frequency.", 409
        )
    return forecast


def _require_processed_sales_dataset(db, sales_product_id: str, owner_user_id: str):
    """Use the canonical owner-scoped Product/Dataset lookup before side effects."""
    product = SqlAlchemyInsightRepository().get_sales_product(db, sales_product_id, owner_user_id)
    if (
        product
        and product[3] == "SALES"
        and (
            len(product) < 9
            or product[7] not in {"PROCESSED", "PARTIAL"}
            or (product[7] == "PARTIAL" and (product[8] or 0) <= 0)
        )
    ):
        raise CanonicalInsightError(
            "SALES_DATASET_NOT_READY", "Dataset SALES harus PROCESSED atau PARTIAL dengan baris diterima", 409
        )


def rebuild_low_confidence_products(
    user_id: str,
    *,
    limit: int = 10,
    frequency: str = "D",
    scope: str = "SALES_ONLY",
    product_id: str | None = None,
    product_mapping_id: str | None = None,
):
    """Use the canonical generator; never infer a mapping or create a forecast."""
    _validate_cli_context(scope, product_id, product_mapping_id)
    if frequency not in {"D", "W"}:
        raise ValueError("Frequency harus D atau W.")

    products = get_lowest_confidence_products(user_id, limit=limit, product_id=product_id)
    if not products:
        print("Tidak ada Insight SALES yang sesuai untuk evaluasi.")
        return {"succeeded": [], "failed": []}

    print(
        f"Memulai rebuild canonical untuk {len(products)} produk SALES "
        f"ber-confidence terendah ({scope}/{frequency})."
    )
    db = SessionLocal()
    succeeded = []
    failed = []
    try:
        for index, (sales_product_id, name, previous_confidence) in enumerate(products, start=1):
            print(
                f"[{index}/{len(products)}] {name} "
                f"(confidence sebelumnya: {previous_confidence})"
            )
            try:
                selected_mapping_id = None
                if scope == "MAPPED_COMBINED":
                    resolution = resolve_validated_product_mapping(
                        db,
                        sales_product_id,
                        user_id,
                        product_mapping_id=product_mapping_id,
                    )
                    if resolution.status == "AMBIGUOUS":
                        raise CanonicalInsightError(
                            "AMBIGUOUS_MAPPING", "ProductMapping ambigu; proses dihentikan.", 409
                        )
                    if resolution.status != "RESOLVED" or resolution.mapping is None:
                        raise CanonicalInsightError(
                            "MAPPING_NOT_FOUND", "ProductMapping tidak valid untuk produk dan owner ini.", 404
                        )
                    _require_processed_sales_dataset(db, sales_product_id, user_id)
                    _require_saved_forecast(db, sales_product_id, frequency)
                    selected_mapping_id = resolution.mapping.mapping_id
                    # KeywordSummary belongs to the mapped REVIEW Product, not the SALES Product.
                    update_keyword_summary(resolution.mapping.review_product_id)

                result = generate_insight_for_product(
                    sales_product_id,
                    db,
                    frequency=frequency,
                    scope=scope,
                    product_mapping_id=selected_mapping_id,
                    owner_user_id=user_id,
                )
                db.commit()
                succeeded.append(result)
                print(
                    f"Insight {result.insight_id} tersimpan "
                    f"(confidence baru: {result.response.get('confidence')}, "
                    f"{result.scope}/{result.frequency})."
                )
            except CanonicalInsightError as exc:
                db.rollback()
                failed.append((sales_product_id, exc.code))
                print(f"Rebuild gagal untuk {sales_product_id}: {exc.code} - {exc}")
            except Exception as exc:
                db.rollback()
                failed.append((sales_product_id, type(exc).__name__))
                print(f"Rebuild gagal untuk {sales_product_id}: {type(exc).__name__}.")
        print(f"Selesai: {len(succeeded)} berhasil, {len(failed)} gagal.")
        return {"succeeded": succeeded, "failed": failed}
    finally:
        db.close()


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Rebuild canonical Insight untuk produk SALES ber-confidence terendah"
    )
    parser.add_argument("user_id")
    parser.add_argument("--limit", type=int, default=10)
    parser.add_argument("--frequency", choices=("D", "W"), default="D")
    parser.add_argument("--scope", choices=("SALES_ONLY", "MAPPED_COMBINED"), default="SALES_ONLY")
    parser.add_argument("--product-id")
    parser.add_argument("--product-mapping-id")
    args = parser.parse_args(argv)
    if args.limit < 1:
        parser.error("--limit harus minimal 1")
    try:
        result = rebuild_low_confidence_products(
            args.user_id,
            limit=args.limit,
            frequency=args.frequency,
            scope=args.scope,
            product_id=args.product_id,
            product_mapping_id=args.product_mapping_id,
        )
    except ValueError as exc:
        parser.error(str(exc))
    if result["failed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
