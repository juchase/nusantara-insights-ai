"""CLI adapter for rebuilding one Insight from an already-saved forecast."""

import argparse

from sqlalchemy import text

from app.utils.db import SessionLocal
from app.services.canonical_insight_generator import (
    InsightGenerationInput,
    generate_canonical_insight,
    resolve_adapter_mapping_context,
)


def generate_insight_for_product(
    product_id: str,
    db,
    *,
    frequency: str = "D",
    scope: str | None = None,
    product_mapping_id: str | None = None,
    owner_user_id: str | None = None,
):
    product = db.execute(
        text('''
            SELECT p."userId" FROM "Product" p
            JOIN "Dataset" d ON d.id=p."datasetId" AND d."ownerUserId"=p."userId"
            WHERE p.id=:product_id AND d.type='SALES'
        '''),
        {"product_id": product_id},
    ).fetchone()
    if not product:
        raise ValueError("Sales Product tidak ditemukan")
    verified_owner_id = product[0]
    if owner_user_id is not None and owner_user_id != verified_owner_id:
        raise ValueError("Sales Product bukan milik user yang diminta")

    selected_scope, selected_mapping_id = resolve_adapter_mapping_context(
        db,
        product_id,
        verified_owner_id,
        scope,
        product_mapping_id,
    )
    return generate_canonical_insight(
        db,
        InsightGenerationInput(
            sales_product_id=product_id,
            frequency=frequency,
            scope=selected_scope,
            owner_user_id=verified_owner_id,
            product_mapping_id=selected_mapping_id,
        ),
    )


def rebuild_product(product_id: str, *, frequency: str = "D", scope: str | None = None, product_mapping_id: str | None = None):
    db = SessionLocal()
    try:
        result = generate_insight_for_product(
            product_id,
            db,
            frequency=frequency,
            scope=scope,
            product_mapping_id=product_mapping_id,
        )
        db.commit()
        print(f"Insight {result.insight_id} tersimpan untuk {result.product_name} ({result.scope}/{result.frequency}).")
        return result
    except Exception as exc:
        db.rollback()
        print(f"Rebuild Insight gagal: {exc}")
        raise
    finally:
        db.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Rebuild Insight dari saved forecast")
    parser.add_argument("product_id")
    parser.add_argument("--frequency", choices=("D", "W"), default="D")
    parser.add_argument("--scope", choices=("SALES_ONLY", "MAPPED_COMBINED"))
    parser.add_argument("--product-mapping-id")
    args = parser.parse_args(argv)
    rebuild_product(
        args.product_id,
        frequency=args.frequency,
        scope=args.scope,
        product_mapping_id=args.product_mapping_id,
    )


if __name__ == "__main__":
    main()
