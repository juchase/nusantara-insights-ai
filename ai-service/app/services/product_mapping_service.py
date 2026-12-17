from dataclasses import dataclass
from typing import Literal

from sqlalchemy import text


@dataclass(frozen=True)
class ValidatedProductMapping:
    mapping_id: str
    owner_user_id: str
    review_product_id: str
    sales_product_id: str
    review_dataset_id: str
    sales_dataset_id: str
    version: int
    validated_at: object


MappingResolutionStatus = Literal["NOT_FOUND", "RESOLVED", "AMBIGUOUS"]


@dataclass(frozen=True)
class ProductMappingResolution:
    status: MappingResolutionStatus
    mapping: ValidatedProductMapping | None = None


class AmbiguousProductMappingError(RuntimeError):
    """Raised when a caller needs one mapping but several valid contexts exist."""


_VALIDATED_MAPPING_QUERY = text('''
    SELECT m.id, m."ownerUserId", m."reviewProductId", m."salesProductId",
           m."reviewDatasetId", m."salesDatasetId", m.version,
           m."lastValidatedAt", m."lastValidatedByUserId",
           sp."userId", sp."datasetId", sd."ownerUserId", sd.type, sd.status, sd."rowsAccepted",
           rp."userId", rp."datasetId", rd."ownerUserId", rd.type, rd.status, rd."rowsAccepted"
    FROM "ProductMapping" m
    JOIN "Product" sp ON sp.id=m."salesProductId"
    JOIN "Dataset" sd ON sd.id=sp."datasetId"
    JOIN "Product" rp ON rp.id=m."reviewProductId"
    JOIN "Dataset" rd ON rd.id=rp."datasetId"
    WHERE m."salesProductId"=:sales_product_id
      AND m.status='VALIDATED'
      AND m."lastValidatedAt" IS NOT NULL
      AND m."lastValidatedByUserId" IS NOT NULL
      AND (:owner_user_id IS NULL OR m."ownerUserId"=:owner_user_id)
      AND (:product_mapping_id IS NULL OR m.id=:product_mapping_id)
      AND (:review_dataset_id IS NULL OR m."reviewDatasetId"=:review_dataset_id)
      AND (:sales_dataset_id IS NULL OR m."salesDatasetId"=:sales_dataset_id)
      AND m."ownerUserId"=sp."userId"
      AND m."ownerUserId"=rp."userId"
      AND m."salesDatasetId"=sd.id
      AND m."reviewDatasetId"=rd.id
      AND sd."ownerUserId"=sp."userId"
      AND rd."ownerUserId"=rp."userId"
      AND sd.type='SALES'
      AND rd.type='REVIEW'
      AND sd.status IN ('PROCESSED', 'PARTIAL')
      AND (sd.status='PROCESSED' OR sd."rowsAccepted">0)
      AND rd.status IN ('PROCESSED', 'PARTIAL')
      AND (rd.status='PROCESSED' OR rd."rowsAccepted">0)
    LIMIT 2
''')


def resolve_validated_product_mapping(
    db,
    sales_product_id: str,
    owner_user_id: str | None = None,
    *,
    product_mapping_id: str | None = None,
    review_dataset_id: str | None = None,
    sales_dataset_id: str | None = None,
) -> ProductMappingResolution:
    """Resolve zero, one, or multiple valid mappings without hiding ambiguity.

    A mapping ID or a complete Dataset pair may narrow the context. Dataset IDs
    must be supplied together; combining either context form further narrows it.
    """
    if (review_dataset_id is None) != (sales_dataset_id is None):
        raise ValueError("review_dataset_id and sales_dataset_id must be supplied together")
    for name, value in (
        ("product_mapping_id", product_mapping_id),
        ("review_dataset_id", review_dataset_id),
        ("sales_dataset_id", sales_dataset_id),
    ):
        if value is not None and (not isinstance(value, str) or not value.strip()):
            raise ValueError(f"{name} must be a non-empty string when supplied")
    if not isinstance(sales_product_id, str) or not sales_product_id.strip():
        return ProductMappingResolution(status="NOT_FOUND")

    rows = db.execute(
        _VALIDATED_MAPPING_QUERY,
        {
            "sales_product_id": sales_product_id,
            "owner_user_id": owner_user_id,
            "product_mapping_id": product_mapping_id,
            "review_dataset_id": review_dataset_id,
            "sales_dataset_id": sales_dataset_id,
        },
    ).fetchall()
    if len(rows) > 1:
        return ProductMappingResolution(status="AMBIGUOUS")
    if not rows or len(rows[0]) != 21:
        return ProductMappingResolution(status="NOT_FOUND")

    row = rows[0]
    (
        mapping_id, mapping_owner, review_product_id, mapped_sales_product_id,
        review_dataset_id, sales_dataset_id, version, validated_at, validator_id,
        sales_owner, sales_product_dataset, sales_dataset_owner, sales_type, sales_status, sales_rows_accepted,
        review_owner, review_product_dataset, review_dataset_owner, review_type, review_status, review_rows_accepted,
    ) = row
    if not all((mapping_id, mapping_owner, review_product_id, mapped_sales_product_id,
                review_dataset_id, sales_dataset_id, version, validated_at, validator_id)):
        return ProductMappingResolution(status="NOT_FOUND")
    if mapped_sales_product_id != sales_product_id:
        return ProductMappingResolution(status="NOT_FOUND")
    if mapping_owner != sales_owner or mapping_owner != review_owner:
        return ProductMappingResolution(status="NOT_FOUND")
    if owner_user_id is not None and mapping_owner != owner_user_id:
        return ProductMappingResolution(status="NOT_FOUND")
    if sales_product_dataset != sales_dataset_id or review_product_dataset != review_dataset_id:
        return ProductMappingResolution(status="NOT_FOUND")
    if sales_dataset_owner != mapping_owner or review_dataset_owner != mapping_owner:
        return ProductMappingResolution(status="NOT_FOUND")
    if sales_type != "SALES" or review_type != "REVIEW":
        return ProductMappingResolution(status="NOT_FOUND")
    if sales_status not in {"PROCESSED", "PARTIAL"} or review_status not in {"PROCESSED", "PARTIAL"}:
        return ProductMappingResolution(status="NOT_FOUND")
    if (sales_status == "PARTIAL" and (sales_rows_accepted or 0) <= 0) or (
        review_status == "PARTIAL" and (review_rows_accepted or 0) <= 0
    ):
        return ProductMappingResolution(status="NOT_FOUND")

    return ProductMappingResolution(
        status="RESOLVED",
        mapping=ValidatedProductMapping(
            mapping_id=str(mapping_id),
            owner_user_id=str(mapping_owner),
            review_product_id=str(review_product_id),
            sales_product_id=str(mapped_sales_product_id),
            review_dataset_id=str(review_dataset_id),
            sales_dataset_id=str(sales_dataset_id),
            version=int(version),
            validated_at=validated_at,
        ),
    )


def insight_scope_for_mapping_resolution(resolution: ProductMappingResolution) -> str:
    """Choose Insight scope only when mapping resolution is unambiguous."""
    if resolution.status == "AMBIGUOUS":
        raise AmbiguousProductMappingError("More than one validated ProductMapping matches this context")
    if resolution.status == "RESOLVED" and resolution.mapping is not None:
        return "MAPPED_COMBINED"
    if resolution.status == "NOT_FOUND" and resolution.mapping is None:
        return "SALES_ONLY"
    raise ValueError("Invalid ProductMapping resolution state")
