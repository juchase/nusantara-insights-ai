#!/usr/bin/env python3
"""MF04.6 read-only source audit and manifest generation.

This script is an audit-only entry point. It does not run Policy A/B
backtesting, modify production forecasting behavior, or write to any database.
"""
from __future__ import annotations

import csv
import hashlib
import json
import os
import platform
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.services.backtesting.data_loader import load_all_sales  # noqa: E402
from app.services.backtesting.preprocessing import (  # noqa: E402
    prepare_daily_data,
    prepare_weekly_data,
)
from app.services.forecasting_v2.prediction_repository import (  # noqa: E402
    prepare_daily_history,
)

DATASET_PATH = ROOT / "data" / "olist_dataset_final.csv"
OUTPUT_DIR = ROOT / "backtesting_results" / "mf04_6_zero_fill_policy_v1"
EXPECTED_SHA256 = "85ed0610bcf841909efa0b8ba8be6699c9a8c6110f5ea5f0950cee55eb7401ef"
EXPECTED_BASELINE = {
    "sha256": EXPECTED_SHA256,
    "file_size_bytes": 536517,
    "csv_data_rows": 7221,
    "non_null_sales_records": 4394,
    "distinct_products": 40,
    "total_quantity": 7455.0,
    "first_transaction_date": "2017-01-15",
    "last_transaction_date": "2018-08-27",
}
WATERMARK = "2018-08-27"
EXPECTED_DAILY = {
    "products": 40,
    "daily_records": 15388,
    "active_days": 4394,
    "zero_filled_days": 10994,
    "daily_quantity": 7455.0,
    "effective_end_max": "2018-08-27",
}
EXPECTED_WEEKLY_PRIMARY = {
    "products": 40,
    "weekly_records": 2163,
    "weekly_quantity": 7319.0,
}
EXPECTED_WEEKLY_SECONDARY = {
    "products": 40,
    "weekly_records": 2233,
    "weekly_quantity": 7455.0,
}
REQUIRED_MANIFEST_FIELDS = [
    "experiment_id",
    "manifest_schema_version",
    "audit_timestamp_utc",
    "source_path",
    "source_file_size_bytes",
    "source_sha256",
    "expected_baseline",
    "observed_baseline",
    "csv_verification_status",
    "db_verification_status",
    "watermark",
    "date_parsing_format",
    "product_key_mapping_rule",
    "daily_preprocessing_rule",
    "weekly_primary_rule",
    "weekly_secondary_rule",
    "partial_week_behavior",
    "aggregate_counts",
    "per_product_manifest_file",
    "limitations",
    "known_discrepancies",
    "code_provenance",
]


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def parse_iso_dates(series: pd.Series) -> pd.Series:
    """Parse the canonical Olist date column explicitly as YYYY-MM-DD."""
    return pd.to_datetime(series, format="%Y-%m-%d", errors="coerce").dt.normalize()


def canonical_daily_fingerprint(frame: pd.DataFrame) -> str:
    """Stable SHA-256 of sorted (YYYY-MM-DD, integer-or-exact-quantity) rows."""
    if not {"ds", "y"}.issubset(frame.columns):
        raise ValueError("Fingerprint requires ds and y columns")
    ordered = frame[["ds", "y"]].copy()
    ordered["ds"] = pd.to_datetime(ordered["ds"], errors="raise").dt.normalize()
    ordered = ordered.sort_values("ds")
    lines: list[str] = []
    for ds, value in zip(ordered["ds"], ordered["y"]):
        numeric = float(value)
        if not np.isfinite(numeric):
            raise ValueError("Non-finite daily quantity")
        if abs(numeric - round(numeric)) < 1e-9:
            quantity = str(int(round(numeric)))
        else:
            quantity = format(numeric, ".12g")
        lines.append(f"{ds.strftime('%Y-%m-%d')},{quantity}")
    payload = "\n".join(lines).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def select_candidate_products(candidates: list[dict[str, Any]]) -> dict[str, Any]:
    """Choose one non-empty candidate per product key deterministically.

    Tie-break rule: sorted by (dataset_created_at, dataset_id, product_id)
    ascending, then select the first candidate with sales_count > 0.
    """
    by_key: dict[str, list[dict[str, Any]]] = {}
    for item in candidates:
        by_key.setdefault(str(item["product_key"]), []).append(dict(item))
    selected: dict[str, dict[str, Any]] = {}
    ignored: list[dict[str, Any]] = []
    for key in sorted(by_key):
        ordered = sorted(
            by_key[key],
            key=lambda row: (
                str(row.get("dataset_created_at") or ""),
                str(row.get("dataset_id") or ""),
                str(row.get("product_id") or ""),
            ),
        )
        chosen = next((row for row in ordered if int(row.get("sales_count", 0)) > 0), None)
        if chosen is None:
            for row in ordered:
                ignored.append({
                    **row,
                    "selection_reason": "no_non_empty_sales_candidate",
                })
            continue
        selected[key] = {
            **chosen,
            "selection_reason": "first_non_empty_by_dataset_created_at_dataset_id_product_id",
        }
        for row in ordered:
            if row is chosen:
                continue
            ignored.append({
                **row,
                "selection_reason": (
                    "deterministic_tie_break_lower_priority"
                    if int(row.get("sales_count", 0)) > 0
                    else "empty_sales"
                ),
            })
    return {"selected": selected, "ignored": ignored}


def read_raw_csv() -> tuple[pd.DataFrame, dict[str, Any]]:
    with DATASET_PATH.open("r", encoding="utf-8", newline="") as handle:
        records = list(csv.reader(handle))
    physical_lines = len(DATASET_PATH.read_bytes().splitlines())
    frame = pd.read_csv(DATASET_PATH, dtype={"product": str})
    return frame, {
        "csv_record_count_including_header": len(records),
        "csv_data_record_count_csv_reader": len(records) - 1,
        "csv_physical_line_count": physical_lines,
    }


def verify_csv_source() -> tuple[pd.DataFrame, dict[str, Any], dict[str, Any], dict[str, Any]]:
    raw, physical = read_raw_csv()
    raw_checks: dict[str, Any] = {}
    raw_checks["source_path"] = str(DATASET_PATH)
    raw_checks["file_size_bytes"] = DATASET_PATH.stat().st_size
    raw_checks["sha256"] = sha256_file(DATASET_PATH)
    raw_checks["parsed_data_rows"] = int(len(raw))
    raw_checks.update(physical)

    raw["product"] = raw["product"].astype(str).str.strip()
    raw_checks["null_or_blank_product_keys"] = int(
        raw["product"].isna().sum() + raw["product"].eq("").sum()
    )
    raw_checks["distinct_product_keys_all_rows"] = int(raw["product"].nunique())
    raw_checks["product_key_length_counts"] = {
        str(k): int(v) for k, v in raw["product"].str.len().value_counts().sort_index().items()
    }

    date_raw = raw["date"]
    date_blank = date_raw.isna() | date_raw.astype(str).str.strip().eq("")
    parsed_dates = parse_iso_dates(date_raw)
    raw_checks["null_date_count"] = int(date_blank.sum())
    raw_checks["invalid_date_count"] = int((~date_blank & parsed_dates.isna()).sum())
    raw_checks["valid_date_count"] = int(parsed_dates.notna().sum())

    sales_raw = raw["sales"]
    sales_blank = sales_raw.isna() | sales_raw.astype(str).str.strip().eq("")
    sales_numeric = pd.to_numeric(sales_raw, errors="coerce")
    sales_invalid = ~sales_blank & sales_numeric.isna()
    sales_valid_numeric = sales_numeric.where(~sales_blank, np.nan)
    raw_checks["null_sales_count"] = int(sales_blank.sum())
    raw_checks["non_null_sales_records"] = int((~sales_blank).sum())
    raw_checks["invalid_quantity_count"] = int(sales_invalid.sum())
    raw_checks["negative_quantity_count"] = int((sales_valid_numeric < 0).sum())
    raw_checks["non_integer_quantity_count"] = int(
        ((sales_valid_numeric % 1).abs() > 1e-9).sum()
    )

    raw_checks["exact_duplicate_rows"] = int(raw.duplicated().sum())
    raw_checks["duplicate_product_date_all_rows"] = int(
        raw.duplicated(["product", "date"]).sum()
    )
    sales_mask = ~sales_blank
    sales_rows = raw.loc[sales_mask].copy()
    sales_rows["date_parsed"] = parsed_dates.loc[sales_mask]
    sales_rows["quantity_numeric"] = pd.to_numeric(sales_rows["sales"], errors="coerce")
    sales_rows["product"] = sales_rows["product"].astype(str).str.strip()
    raw_checks["duplicate_product_date_sales_rows"] = int(
        sales_rows.duplicated(["product", "date"]).sum()
    )
    raw_checks["duplicate_exact_sales_rows"] = int(
        sales_rows.duplicated(["product", "date", "sales"]).sum()
    )

    valid_sales = sales_rows.loc[
        sales_rows["date_parsed"].notna()
        & sales_rows["quantity_numeric"].notna()
        & sales_rows["quantity_numeric"].ge(0)
        & sales_rows["product"].ne("")
    ].copy()
    raw_checks["valid_sales_rules_rows"] = int(len(valid_sales))
    raw_checks["valid_distinct_products"] = int(valid_sales["product"].nunique())
    raw_checks["valid_total_quantity"] = float(valid_sales["quantity_numeric"].sum())
    raw_checks["first_transaction_date"] = (
        valid_sales["date_parsed"].min().strftime("%Y-%m-%d")
        if len(valid_sales)
        else None
    )
    raw_checks["last_transaction_date"] = (
        valid_sales["date_parsed"].max().strftime("%Y-%m-%d")
        if len(valid_sales)
        else None
    )

    expected_checks = {
        "sha256": raw_checks["sha256"] == EXPECTED_BASELINE["sha256"],
        "file_size_bytes": raw_checks["file_size_bytes"] == EXPECTED_BASELINE["file_size_bytes"],
        "csv_data_rows": raw_checks["parsed_data_rows"] == EXPECTED_BASELINE["csv_data_rows"],
        "non_null_sales_records": raw_checks["non_null_sales_records"]
        == EXPECTED_BASELINE["non_null_sales_records"],
        "distinct_products": raw_checks["valid_distinct_products"]
        == EXPECTED_BASELINE["distinct_products"],
        "total_quantity": raw_checks["valid_total_quantity"]
        == EXPECTED_BASELINE["total_quantity"],
        "first_transaction_date": raw_checks["first_transaction_date"]
        == EXPECTED_BASELINE["first_transaction_date"],
        "last_transaction_date": raw_checks["last_transaction_date"]
        == EXPECTED_BASELINE["last_transaction_date"],
        "no_invalid_dates": raw_checks["invalid_date_count"] == 0,
        "no_invalid_quantities": raw_checks["invalid_quantity_count"] == 0,
        "no_negative_quantities": raw_checks["negative_quantity_count"] == 0,
        "no_non_integer_quantities": raw_checks["non_integer_quantity_count"] == 0,
        "no_duplicate_sales_product_date": raw_checks["duplicate_product_date_sales_rows"] == 0,
    }
    csv_status = "PASS" if all(expected_checks.values()) else "FAIL"
    comparison = {
        "expected": EXPECTED_BASELINE,
        "observed": {
            "sha256": raw_checks["sha256"],
            "file_size_bytes": raw_checks["file_size_bytes"],
            "csv_data_rows": raw_checks["parsed_data_rows"],
            "non_null_sales_records": raw_checks["non_null_sales_records"],
            "distinct_products": raw_checks["valid_distinct_products"],
            "total_quantity": raw_checks["valid_total_quantity"],
            "first_transaction_date": raw_checks["first_transaction_date"],
            "last_transaction_date": raw_checks["last_transaction_date"],
        },
        "checks": expected_checks,
        "status": csv_status,
    }

    # Compare explicit audit parsing with the existing loader output.
    loader_sales = load_all_sales()
    explicit_sales = valid_sales.rename(
        columns={"product": "product_id", "date_parsed": "ds", "quantity_numeric": "y"}
    )[["product_id", "ds", "y"]].copy()
    explicit_sales["product_id"] = explicit_sales["product_id"].astype(str)
    explicit_sales["y"] = explicit_sales["y"].astype(float)
    explicit_sales = explicit_sales.sort_values(["product_id", "ds"]).reset_index(drop=True)
    loader_compare = {
        "loader_rows": int(len(loader_sales)),
        "explicit_rows": int(len(explicit_sales)),
        "rows_equal": bool(
            len(loader_sales) == len(explicit_sales)
            and loader_sales["product_id"].equals(explicit_sales["product_id"])
            and loader_sales["ds"].equals(explicit_sales["ds"])
            and np.allclose(loader_sales["y"].to_numpy(), explicit_sales["y"].to_numpy())
        ),
    }
    return raw, raw_checks, comparison, loader_compare


def build_preprocessing_audit() -> dict[str, Any]:
    sales = load_all_sales()
    # Option A: per-product calendar ending at each product's last transaction.
    daily = prepare_daily_data(sales)
    primary = prepare_weekly_data(daily, include_partial_weeks=False)
    secondary = prepare_weekly_data(daily, include_partial_weeks=True)

    daily_product_rows: list[dict[str, Any]] = []
    product_rows: list[dict[str, Any]] = []
    ignored_weeks: list[dict[str, Any]] = []
    all_product_ids = sorted(sales["product_id"].unique().tolist())

    for product_id in all_product_ids:
        raw_group = sales.loc[sales["product_id"] == product_id]
        day_group = daily.loc[daily["product_id"] == product_id].sort_values("ds").reset_index(drop=True)
        primary_group = primary.loc[primary["product_id"] == product_id].sort_values("ds").reset_index(drop=True)
        secondary_group = secondary.loc[secondary["product_id"] == product_id].sort_values("ds").reset_index(drop=True)

        if day_group.empty:
            continue
        first_date = day_group["ds"].min()
        effective_end = day_group["ds"].max()
        active_days = int((day_group["y"] > 0).sum())
        calendar_days = int(len(day_group))
        zero_days = calendar_days - active_days
        daily_qty = float(day_group["y"].sum())
        daily_fp = canonical_daily_fingerprint(day_group)
        daily_product_rows.append({
            "product_id": product_id,
            "active_days": active_days,
            "calendar_days": calendar_days,
            "zero_filled_days": zero_days,
            "total_quantity": daily_qty,
            "first_transaction_date": first_date.strftime("%Y-%m-%d"),
            "effective_end_date": effective_end.strftime("%Y-%m-%d"),
            "global_watermark": WATERMARK,
            "daily_fingerprint_sha256": daily_fp,
        })

        secondary_map = {
            row.ds.strftime("%Y-%m-%d"): float(row.y)
            for row in secondary_group.itertuples(index=False)
        }
        primary_dates = {row.ds.strftime("%Y-%m-%d") for row in primary_group.itertuples(index=False)}
        excluded = []
        for week_start, qty in secondary_map.items():
            if week_start not in primary_dates:
                excluded.append((week_start, qty))
                ignored_weeks.append({
                    "product_id": product_id,
                    "week_start": week_start,
                    "quantity": qty,
                    "first_transaction_date": first_date.strftime("%Y-%m-%d"),
                    "last_transaction_date": effective_end.strftime("%Y-%m-%d"),
                })
        excluded.sort()
        excluded_text = ";".join(f"{week}:qty={int(qty) if qty.is_integer() else qty}" for week, qty in excluded)
        excluded_qty = float(sum(qty for _, qty in excluded))

        product_rows.append({
            "product_id": product_id,
            "raw_sales_records": int(len(raw_group)),
            "daily_records": calendar_days,
            "daily_active_days": active_days,
            "daily_zero_filled_days": zero_days,
            "daily_quantity": daily_qty,
            "weekly_primary_records": int(len(primary_group)),
            "weekly_primary_quantity": float(primary_group["y"].sum()),
            "weekly_secondary_records": int(len(secondary_group)),
            "weekly_secondary_quantity": float(secondary_group["y"].sum()),
            "first_transaction_date": first_date.strftime("%Y-%m-%d"),
            "effective_end_date": effective_end.strftime("%Y-%m-%d"),
            "global_watermark": WATERMARK,
            "daily_fingerprint_sha256": daily_fp,
            "excluded_boundary_weeks": excluded_text,
            "excluded_boundary_quantity": excluded_qty,
        })

    daily_audit = pd.DataFrame(daily_product_rows)
    product_manifest = pd.DataFrame(product_rows)

    # Per-product weekly audit tables with boundary-week explanations.
    weekly_primary_rows: list[dict[str, Any]] = []
    weekly_secondary_rows: list[dict[str, Any]] = []
    for product_id in all_product_ids:
        day_group = daily.loc[daily["product_id"] == product_id].sort_values("ds")
        primary_group = primary.loc[primary["product_id"] == product_id].sort_values("ds")
        secondary_group = secondary.loc[secondary["product_id"] == product_id].sort_values("ds")
        if day_group.empty:
            continue
        first_date = day_group["ds"].min()
        last_date = day_group["ds"].max()
        exclusions = [row for row in ignored_weeks if row["product_id"] == product_id]
        exclusions_text = ";".join(
            f"{row['week_start']}:qty={int(row['quantity']) if float(row['quantity']).is_integer() else row['quantity']}"
            for row in sorted(exclusions, key=lambda item: item["week_start"])
        )
        excluded_qty = float(sum(row["quantity"] for row in exclusions))

        first_week = first_date - pd.Timedelta(days=first_date.weekday())
        last_week = last_date - pd.Timedelta(days=last_date.weekday())
        first_partial = first_date.weekday() != 0
        last_partial = last_date.weekday() != 6
        partial_parts = []
        if first_partial:
            first_qty = float(day_group.loc[day_group["ds"] <= first_week + pd.Timedelta(days=6), "y"].sum())
            partial_parts.append(f"{first_week.strftime('%Y-%m-%d')}:first:qty={int(first_qty)}")
        if last_partial:
            if last_week == first_week and first_partial:
                pass  # single partial week already recorded
            else:
                last_qty = float(day_group.loc[
                    (day_group["ds"] >= last_week) & (day_group["ds"] <= last_date),
                    "y",
                ].sum())
                partial_parts.append(f"{last_week.strftime('%Y-%m-%d')}:last:qty={int(last_qty)}")

        weekly_primary_rows.append({
            "product_id": product_id,
            "weekly_records": int(len(primary_group)),
            "weekly_quantity": float(primary_group["y"].sum()),
            "first_week": primary_group["ds"].min().strftime("%Y-%m-%d") if len(primary_group) else "",
            "last_week": primary_group["ds"].max().strftime("%Y-%m-%d") if len(primary_group) else "",
            "excluded_boundary_week_count": int(len(exclusions)),
            "excluded_boundary_quantity": excluded_qty,
            "excluded_boundary_weeks": exclusions_text,
        })
        weekly_secondary_rows.append({
            "product_id": product_id,
            "weekly_records": int(len(secondary_group)),
            "weekly_quantity": float(secondary_group["y"].sum()),
            "first_week": secondary_group["ds"].min().strftime("%Y-%m-%d"),
            "last_week": secondary_group["ds"].max().strftime("%Y-%m-%d"),
            "partial_boundary_week_count": int(len(partial_parts)),
            "partial_boundary_weeks": ";".join(partial_parts),
        })

    weekly_primary_audit = pd.DataFrame(weekly_primary_rows)
    weekly_secondary_audit = pd.DataFrame(weekly_secondary_rows)

    daily_aggregate = {
        "products": int(daily["product_id"].nunique()),
        "daily_records": int(len(daily)),
        "active_days": int((daily["y"] > 0).sum()),
        "zero_filled_days": int((daily["y"] == 0).sum()),
        "daily_quantity": float(daily["y"].sum()),
        "effective_end_max": daily["ds"].max().strftime("%Y-%m-%d"),
    }
    primary_aggregate = {
        "products": int(primary["product_id"].nunique()),
        "weekly_records": int(len(primary)),
        "weekly_quantity": float(primary["y"].sum()),
    }
    secondary_aggregate = {
        "products": int(secondary["product_id"].nunique()),
        "weekly_records": int(len(secondary)),
        "weekly_quantity": float(secondary["y"].sum()),
    }
    excluded_week_count = int(len(secondary) - len(primary))
    excluded_week_quantity = float(secondary["y"].sum() - primary["y"].sum())

    daily_checks = {
        "products": daily_aggregate["products"] == EXPECTED_DAILY["products"],
        "daily_records": daily_aggregate["daily_records"] == EXPECTED_DAILY["daily_records"],
        "active_days": daily_aggregate["active_days"] == EXPECTED_DAILY["active_days"],
        "zero_filled_days": daily_aggregate["zero_filled_days"] == EXPECTED_DAILY["zero_filled_days"],
        "daily_quantity": daily_aggregate["daily_quantity"] == EXPECTED_DAILY["daily_quantity"],
        "effective_end_max": daily_aggregate["effective_end_max"] == EXPECTED_DAILY["effective_end_max"],
        "daily_quantity_equals_raw": daily_aggregate["daily_quantity"] == EXPECTED_BASELINE["total_quantity"],
    }
    primary_checks = {
        "products": primary_aggregate["products"] == EXPECTED_WEEKLY_PRIMARY["products"],
        "weekly_records": primary_aggregate["weekly_records"] == EXPECTED_WEEKLY_PRIMARY["weekly_records"],
        "weekly_quantity": primary_aggregate["weekly_quantity"] == EXPECTED_WEEKLY_PRIMARY["weekly_quantity"],
    }
    secondary_checks = {
        "products": secondary_aggregate["products"] == EXPECTED_WEEKLY_SECONDARY["products"],
        "weekly_records": secondary_aggregate["weekly_records"] == EXPECTED_WEEKLY_SECONDARY["weekly_records"],
        "weekly_quantity": secondary_aggregate["weekly_quantity"] == EXPECTED_WEEKLY_SECONDARY["weekly_quantity"],
        "weekly_quantity_equals_raw": secondary_aggregate["weekly_quantity"]
        == EXPECTED_BASELINE["total_quantity"],
    }
    return {
        "daily_frame": daily,
        "primary_frame": primary,
        "secondary_frame": secondary,
        "product_manifest": product_manifest,
        "daily_audit": daily_audit,
        "weekly_primary_audit": weekly_primary_audit,
        "weekly_secondary_audit": weekly_secondary_audit,
        "daily_aggregate": daily_aggregate,
        "primary_aggregate": primary_aggregate,
        "secondary_aggregate": secondary_aggregate,
        "excluded_week_count": excluded_week_count,
        "excluded_week_quantity": excluded_week_quantity,
        "daily_checks": daily_checks,
        "primary_checks": primary_checks,
        "secondary_checks": secondary_checks,
        "daily_status": "PASS" if all(daily_checks.values()) else "FAIL",
        "primary_status": "PASS" if all(primary_checks.values()) else "FAIL",
        "secondary_status": "PASS" if all(secondary_checks.values()) else "FAIL",
    }


def maybe_run_db_verification(csv_daily: pd.DataFrame) -> dict[str, Any]:
    """Run optional read-only DB audit only when explicitly configured."""
    url = os.environ.get("MF04_AUDIT_DATABASE_URL")
    if not url:
        return {
            "status": "NOT_RUN",
            "reason": "MF04_AUDIT_DATABASE_URL is not set; no database connection attempted.",
            "rows": [],
        }
    try:
        from sqlalchemy import create_engine, text
    except Exception as exc:  # pragma: no cover - environment dependent
        return {
            "status": "FAIL",
            "reason": f"SQLAlchemy unavailable: {type(exc).__name__}",
            "rows": [],
        }
    try:
        engine = create_engine(url, pool_pre_ping=False)
        with engine.connect() as conn:
            trans = conn.begin()
            try:
                conn.exec_driver_sql("SET TRANSACTION READ ONLY")
                conn.exec_driver_sql("SET LOCAL statement_timeout = '15000ms'")
                dataset_rows = conn.execute(text("""
                    SELECT d.id, d.source, d.type, d.status, d."createdAt"
                    FROM "Dataset" d
                    WHERE d.source = 'LEGACY_MIGRATION' AND d.type = 'SALES'
                    ORDER BY d."createdAt", d.id
                """)).mappings().all()
                product_rows = conn.execute(text("""
                    SELECT p.id AS product_id, p."datasetId" AS dataset_id,
                           p."externalProductKey" AS external_product_key,
                           p.name AS product_name, p."createdAt" AS product_created_at,
                           d."createdAt" AS dataset_created_at,
                           (SELECT COUNT(*) FROM "Sales" s WHERE s."productId" = p.id) AS sales_count
                    FROM "Product" p
                    JOIN "Dataset" d ON d.id = p."datasetId" AND d."ownerUserId" = p."userId"
                    WHERE d.source = 'LEGACY_MIGRATION' AND d.type = 'SALES'
                    ORDER BY d."createdAt", d.id, p.id
                """)).mappings().all()
                ledger_rows = conn.execute(text("""
                    SELECT "sourceProductId", "targetProductId", role, "datasetId"
                    FROM "LegacyProductMigration"
                    WHERE role = 'SALES'
                """)).mappings().all()
            finally:
                # Always finish the read-only transaction without committing.
                trans.rollback()

        csv_keys = set(csv_daily["product_id"].astype(str))
        ledger_by_target = {
            str(row["targetProductId"]): str(row["sourceProductId"])
            for row in ledger_rows
        }
        candidates: list[dict[str, Any]] = []
        mapping_ambiguous: list[str] = []
        for row in product_rows:
            product_id = str(row["product_id"])
            ext_key = str(row["externalProductKey"]) if row["externalProductKey"] else None
            ledger_source = ledger_by_target.get(product_id)
            matches = sorted({k for k in (product_id, ext_key, ledger_source) if k in csv_keys})
            if len(matches) > 1:
                mapping_ambiguous.append(f"{product_id}: multiple keys {matches}")
                continue
            if not matches:
                continue
            key = matches[0]
            candidates.append({
                "product_key": key,
                "product_id": product_id,
                "external_product_key": ext_key,
                "dataset_id": str(row["datasetId"]),
                "dataset_created_at": row["dataset_created_at"].isoformat()
                if hasattr(row["dataset_created_at"], "isoformat")
                else str(row["dataset_created_at"]),
                "product_created_at": row["product_created_at"].isoformat()
                if hasattr(row["product_created_at"], "isoformat")
                else str(row["product_created_at"]),
                "sales_count": int(row["sales_count"]),
            })
        if mapping_ambiguous:
            return {
                "status": "FAIL",
                "reason": "Ambiguous product key mapping; DB matching stopped.",
                "mapping_errors": mapping_ambiguous,
                "rows": [],
            }
        selected = select_candidate_products(candidates)
        selected_map = selected["selected"]
        rows_out: list[dict[str, Any]] = []
        mismatches: list[str] = []
        engine = create_engine(url, pool_pre_ping=False)
        with engine.connect() as conn:
            trans = conn.begin()
            try:
                conn.exec_driver_sql("SET TRANSACTION READ ONLY")
                conn.exec_driver_sql("SET LOCAL statement_timeout = '15000ms'")
                for key in sorted(csv_keys):
                    csv_product = csv_daily.loc[csv_daily["product_id"] == key].sort_values("ds")
                    if csv_product.empty:
                        mismatches.append(f"{key}: missing from CSV daily audit")
                        continue
                    choice = selected_map.get(key)
                    if choice is None:
                        mismatches.append(f"{key}: no non-empty DB candidate")
                        continue
                    db_rows = conn.execute(
                        text("""
                            SELECT DATE(s."date") AS ds, SUM(s."quantity") AS y
                            FROM "Sales" s
                            WHERE s."productId" = :pid
                            GROUP BY DATE(s."date")
                            ORDER BY ds
                        """),
                        {"pid": choice["product_id"]},
                    ).mappings().all()
                    db_daily = pd.DataFrame(
                        [(row["ds"], float(row["y"])) for row in db_rows],
                        columns=["ds", "y"],
                    )
                    if not db_daily.empty:
                        db_daily["ds"] = pd.to_datetime(db_daily["ds"]).dt.normalize()
                        db_full = prepare_daily_history(
                            db_daily,
                            data_through_date=None,
                        )
                        # Compare against the CSV per-product calendar.
                        csv_start = csv_product["ds"].min()
                        csv_end = csv_product["ds"].max()
                        db_full = db_full.loc[
                            (db_full["ds"] >= csv_start) & (db_full["ds"] <= csv_end)
                        ].reset_index(drop=True)
                        db_fp = canonical_daily_fingerprint(db_full)
                        csv_fp = canonical_daily_fingerprint(csv_product)
                        match = (
                            db_fp == csv_fp
                            and int((db_full["y"] > 0).sum()) == int((csv_product["y"] > 0).sum())
                            and len(db_full) == len(csv_product)
                            and float(db_full["y"].sum()) == float(csv_product["y"].sum())
                        )
                    else:
                        db_fp = ""
                        csv_fp = canonical_daily_fingerprint(csv_product)
                        match = False
                    rows_out.append({
                        "product_key": key,
                        "selected_product_id": choice["product_id"],
                        "selected_dataset_id": choice["dataset_id"],
                        "selection_reason": choice["selection_reason"],
                        "ignored_candidates_count": sum(
                            1 for item in selected["ignored"] if str(item.get("product_key")) == key
                        ),
                        "db_active_days": int((db_full["y"] > 0).sum()) if not db_daily.empty else 0,
                        "csv_active_days": int((csv_product["y"] > 0).sum()),
                        "db_calendar_days": int(len(db_full)) if not db_daily.empty else 0,
                        "csv_calendar_days": int(len(csv_product)),
                        "db_quantity": float(db_full["y"].sum()) if not db_daily.empty else 0.0,
                        "csv_quantity": float(csv_product["y"].sum()),
                        "db_first_date": db_full["ds"].min().strftime("%Y-%m-%d") if not db_daily.empty else "",
                        "csv_first_date": csv_product["ds"].min().strftime("%Y-%m-%d"),
                        "db_last_date": db_full["ds"].max().strftime("%Y-%m-%d") if not db_daily.empty else "",
                        "csv_last_date": csv_product["ds"].max().strftime("%Y-%m-%d"),
                        "db_daily_fingerprint_sha256": db_fp,
                        "csv_daily_fingerprint_sha256": csv_fp,
                        "match": bool(match),
                    })
                    if not match:
                        mismatches.append(f"{key}: daily series mismatch")
            finally:
                trans.rollback()
        status = "PASS" if rows_out and not mismatches and len(selected_map) == len(csv_keys) else "FAIL"
        return {
            "status": status,
            "reason": "Read-only DB verification completed.",
            "rows": rows_out,
            "ignored_candidates": selected["ignored"],
            "mismatches": mismatches,
            "dataset_count": len(dataset_rows),
        }
    except Exception as exc:
        return {
            "status": "FAIL",
            "reason": f"Read-only DB audit failed: {type(exc).__name__}",
            "rows": [],
        }


def write_manifest(
    raw_checks: dict[str, Any],
    csv_comparison: dict[str, Any],
    loader_compare: dict[str, Any],
    audit: dict[str, Any],
    db_result: dict[str, Any],
) -> None:
    if OUTPUT_DIR.exists():
        raise FileExistsError(
            f"Refusing to overwrite existing experiment directory: {OUTPUT_DIR}"
        )
    OUTPUT_DIR.mkdir(parents=True, exist_ok=False)

    product_manifest = audit["product_manifest"]
    daily_audit = audit["daily_audit"]
    primary_audit = audit["weekly_primary_audit"]
    secondary_audit = audit["weekly_secondary_audit"]

    product_manifest.to_csv(OUTPUT_DIR / "product_manifest.csv", index=False)
    daily_audit.to_csv(OUTPUT_DIR / "daily_audit.csv", index=False)
    primary_audit.to_csv(OUTPUT_DIR / "weekly_audit_primary.csv", index=False)
    secondary_audit.to_csv(OUTPUT_DIR / "weekly_audit_secondary.csv", index=False)
    if db_result.get("rows") and db_result["status"] in {"PASS", "FAIL"}:
        pd.DataFrame(db_result["rows"]).to_csv(
            OUTPUT_DIR / "db_reconciliation.csv", index=False
        )

    script_path = Path(__file__).resolve()
    code_provenance = {
        "audit_script_path": str(script_path),
        "audit_script_sha256": sha256_file(script_path),
        "python_version": platform.python_version(),
        "pandas_version": pd.__version__,
        "numpy_version": np.__version__,
        "existing_modules": {
            "data_loader.py": {
                "path": "ai-service/app/services/backtesting/data_loader.py",
                "sha256": sha256_file(ROOT / "app/services/backtesting/data_loader.py"),
            },
            "preprocessing.py": {
                "path": "ai-service/app/services/backtesting/preprocessing.py",
                "sha256": sha256_file(ROOT / "app/services/backtesting/preprocessing.py"),
            },
            "prediction_repository.py": {
                "path": "ai-service/app/services/forecasting_v2/prediction_repository.py",
                "sha256": sha256_file(
                    ROOT / "app/services/forecasting_v2/prediction_repository.py"
                ),
            },
        },
    }

    known_discrepancies = []
    if db_result["status"] == "NOT_RUN":
        known_discrepancies.append(
            "Database verification NOT_RUN because MF04_AUDIT_DATABASE_URL was not set; no DB connection attempted."
        )
    if not loader_compare["rows_equal"]:
        known_discrepancies.append(
            "Explicit CSV sales parse and existing load_all_sales() output differ."
        )
    if audit["excluded_week_quantity"] != 0:
        known_discrepancies.append(
            "Primary weekly excludes partial boundary weeks: "
            f"{audit['excluded_week_count']} week rows and {audit['excluded_week_quantity']} quantity excluded; "
            "secondary diagnostic retains them."
        )
    known_discrepancies.append(
        "Existing legacy audit_report.json weekly count (2,230) corresponds to old W-MON resample partial-bin behavior and is not used as the MF04.6 primary weekly output."
    )

    manifest = {
        "experiment_id": "MF04.6_zero_fill_policy",
        "manifest_schema_version": "1.0",
        "audit_timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "source_path": str(DATASET_PATH),
        "source_file_size_bytes": raw_checks["file_size_bytes"],
        "source_sha256": raw_checks["sha256"],
        "expected_baseline": EXPECTED_BASELINE,
        "observed_baseline": csv_comparison["observed"],
        "csv_verification_status": csv_comparison["status"],
        "csv_verification_checks": csv_comparison["checks"],
        "csv_loader_reconciliation": loader_compare,
        "csv_row_diagnostics": {
            "csv_record_count_including_header": raw_checks[
                "csv_record_count_including_header"
            ],
            "csv_data_record_count_csv_reader": raw_checks[
                "csv_data_record_count_csv_reader"
            ],
            "csv_physical_line_count": raw_checks["csv_physical_line_count"],
            "parsed_data_rows": raw_checks["parsed_data_rows"],
            "null_date_count": raw_checks["null_date_count"],
            "invalid_date_count": raw_checks["invalid_date_count"],
            "null_sales_count": raw_checks["null_sales_count"],
            "invalid_quantity_count": raw_checks["invalid_quantity_count"],
            "negative_quantity_count": raw_checks["negative_quantity_count"],
            "non_integer_quantity_count": raw_checks["non_integer_quantity_count"],
            "exact_duplicate_rows": raw_checks["exact_duplicate_rows"],
            "duplicate_product_date_all_rows": raw_checks[
                "duplicate_product_date_all_rows"
            ],
            "duplicate_product_date_sales_rows": raw_checks[
                "duplicate_product_date_sales_rows"
            ],
            "duplicate_exact_sales_rows": raw_checks["duplicate_exact_sales_rows"],
            "null_or_blank_product_keys": raw_checks["null_or_blank_product_keys"],
            "product_key_length_counts": raw_checks["product_key_length_counts"],
        },
        "db_verification_status": db_result["status"],
        "db_verification_reason": db_result.get("reason"),
        "db_verification": {
            "status": db_result["status"],
            "reason": db_result.get("reason"),
            "rows": db_result.get("rows", []),
            "ignored_candidates": db_result.get("ignored_candidates", []),
            "mismatches": db_result.get("mismatches", []),
        },
        "watermark": WATERMARK,
        "watermark_scope": (
            "Global dataset watermark recorded as 2018-08-27. Option A baseline audit uses "
            "per-product daily calendar ending at each product's last transaction date; "
            "no scalar global watermark extension was applied."
        ),
        "date_parsing_format": "%Y-%m-%d",
        "product_key_mapping_rule": (
            "Canonical CSV product key is the exact 32-character Olist product hash in the "
            "`product` column. DB mapping (when DB audit runs) must use verified exact identifiers "
            "(LegacyProductMigration source/target IDs, Product.id, or externalProductKey), never "
            "display-name prefix. One non-empty candidate per key is selected deterministically "
            "by ascending (Dataset.createdAt, Dataset.id, Product.id); duplicate copies are not aggregated."
        ),
        "daily_preprocessing_rule": (
            "Existing prepare_daily_history()/prepare_daily_data() semantics: aggregate quantity by "
            "product and UTC date, zero-fill internal missing days from first valid transaction to "
            "each product's last transaction (Option A), clip negative values, sum duplicate dates. "
            "Global watermark is recorded separately and is not applied as a scalar extension."
        ),
        "weekly_primary_rule": (
            "Existing aggregate_weekly_history(include_partial_weeks=False): ISO Monday-Sunday "
            "weeks labeled by Monday; drop partial first week when first transaction is not Monday "
            "and partial last week when last transaction is not Sunday; zero-fill missing full weeks."
        ),
        "weekly_secondary_rule": (
            "Diagnostic only: aggregate_weekly_history(include_partial_weeks=True); retain boundary "
            "partial weeks using only observed daily quantities in range."
        ),
        "partial_week_behavior": {
            "primary": "excluded at product boundary when first transaction is not Monday or last transaction is not Sunday",
            "secondary": "included diagnostic with observed quantities only",
            "primary_excluded_week_rows": audit["excluded_week_count"],
            "primary_excluded_quantity": audit["excluded_week_quantity"],
            "per_product_exclusions_file": "weekly_audit_primary.csv",
        },
        "aggregate_counts": {
            "raw_sales_records": raw_checks["non_null_sales_records"],
            "raw_total_quantity": raw_checks["valid_total_quantity"],
            "products": raw_checks["valid_distinct_products"],
            "daily": audit["daily_aggregate"],
            "weekly_primary": audit["primary_aggregate"],
            "weekly_secondary": audit["secondary_aggregate"],
        },
        "preprocessing_checks": {
            "daily_status": audit["daily_status"],
            "daily_checks": audit["daily_checks"],
            "weekly_primary_status": audit["primary_status"],
            "weekly_primary_checks": audit["primary_checks"],
            "weekly_secondary_status": audit["secondary_status"],
            "weekly_secondary_checks": audit["secondary_checks"],
            "expected_daily": EXPECTED_DAILY,
            "expected_weekly_primary": EXPECTED_WEEKLY_PRIMARY,
            "expected_weekly_secondary": EXPECTED_WEEKLY_SECONDARY,
        },
        "per_product_manifest_file": "product_manifest.csv",
        "artifact_files": [
            "source_manifest.json",
            "product_manifest.csv",
            "daily_audit.csv",
            "weekly_audit_primary.csv",
            "weekly_audit_secondary.csv",
            "audit_report.md",
        ]
        + (["db_reconciliation.csv"] if db_result.get("rows") else []),
        "daily_fingerprint_algorithm": (
            "SHA-256 over UTF-8 lines `YYYY-MM-DD,quantity` sorted by date, quantity rendered "
            "as integer when integral else .12g"
        ),
        "limitations": [
            "Audit is baseline extraction only; Policy A/B benchmark was not run.",
            "Option A per-product calendar ending at last transaction differs from production dataset-level scalar watermark extension; this is intentional for the approved baseline audit.",
            "Database verification is NOT_RUN unless MF04_AUDIT_DATABASE_URL is explicitly provided.",
        ],
        "known_discrepancies": known_discrepancies,
        "policy_ab_benchmark_run": False,
        "code_provenance": code_provenance,
    }
    missing = [field for field in REQUIRED_MANIFEST_FIELDS if field not in manifest]
    if missing:
        raise ValueError(f"Manifest missing required fields: {missing}")
    (OUTPUT_DIR / "source_manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    report_lines = [
        "# MF04.6 — Read-only Data Extraction Audit & Manifest Report",
        "",
        f"- Generated (UTC): `{manifest['audit_timestamp_utc']}`",
        f"- Experiment ID: `{manifest['experiment_id']}`",
        f"- Manifest schema version: `{manifest['manifest_schema_version']}`",
        f"- Output directory: `{OUTPUT_DIR}`",
        "- Policy A/B benchmark executed: **NO**",
        "",
        "## 1. Source CSV Verification",
        "",
        f"- Path: `{DATASET_PATH}`",
        f"- Size: `{raw_checks['file_size_bytes']}` bytes",
        f"- SHA-256: `{raw_checks['sha256']}`",
        f"- CSV data rows: `{raw_checks['parsed_data_rows']}`",
        f"- Non-null Sales records: `{raw_checks['non_null_sales_records']}`",
        f"- Distinct products: `{raw_checks['valid_distinct_products']}`",
        f"- Total raw quantity: `{raw_checks['valid_total_quantity']}`",
        f"- First transaction: `{raw_checks['first_transaction_date']}`",
        f"- Last transaction: `{raw_checks['last_transaction_date']}`",
        f"- Null dates: `{raw_checks['null_date_count']}`; invalid dates: `{raw_checks['invalid_date_count']}`",
        f"- Null Sales cells: `{raw_checks['null_sales_count']}`; invalid quantity cells: `{raw_checks['invalid_quantity_count']}`; negative quantity cells: `{raw_checks['negative_quantity_count']}`; non-integer quantity cells: `{raw_checks['non_integer_quantity_count']}`",
        f"- Exact duplicate rows: `{raw_checks['exact_duplicate_rows']}`; duplicate product/date among Sales rows: `{raw_checks['duplicate_product_date_sales_rows']}`",
        f"- CSV verification status: **{csv_comparison['status']}**",
        "",
        "## 2. Database Verification",
        "",
        f"- Status: **{db_result['status']}**",
        f"- Reason: {db_result.get('reason')}",
        "- No database writes or production queries were performed.",
        "",
        "## 3. Daily Preprocessing Audit (Option A)",
        "",
        f"- Global watermark recorded: `{WATERMARK}` (not applied as scalar extension).",
        f"- Daily status: **{audit['daily_status']}**",
        f"- Products: `{audit['daily_aggregate']['products']}`",
        f"- Daily records: `{audit['daily_aggregate']['daily_records']}` (expected 15,388)",
        f"- Active days: `{audit['daily_aggregate']['active_days']}`",
        f"- Zero-filled days: `{audit['daily_aggregate']['zero_filled_days']}`",
        f"- Daily quantity: `{audit['daily_aggregate']['daily_quantity']}`",
        f"- Max effective end date: `{audit['daily_aggregate']['effective_end_max']}`",
        f"- Loader vs explicit CSV rows equal: `{loader_compare['rows_equal']}`",
        "",
        "## 4. Weekly Preprocessing Audit",
        "",
        "### Primary (`include_partial_weeks=False`)",
        "",
        f"- Status: **{audit['primary_status']}**",
        f"- Weekly records: `{audit['primary_aggregate']['weekly_records']}` (expected 2,163)",
        f"- Weekly quantity: `{audit['primary_aggregate']['weekly_quantity']}` (expected 7,319)",
        f"- Excluded partial boundary weeks: `{audit['excluded_week_count']}` rows; excluded quantity: `{audit['excluded_week_quantity']}`",
        "",
        "### Secondary Diagnostic (`include_partial_weeks=True`)",
        "",
        f"- Status: **{audit['secondary_status']}**",
        f"- Weekly records: `{audit['secondary_aggregate']['weekly_records']}` (expected 2,233)",
        f"- Weekly quantity: `{audit['secondary_aggregate']['weekly_quantity']}` (expected 7,455)",
        "",
        "Boundary-week rule: primary drops a product's first partial ISO week when its first transaction is not Monday, and drops its last partial ISO week when its last transaction is not Sunday. Exact per-product excluded week starts and quantities are recorded in `weekly_audit_primary.csv` (`excluded_boundary_weeks`, `excluded_boundary_quantity`). Secondary retains these partial weeks using observed quantities only.",
        "",
        "## 5. Discrepancies and Limitations",
        "",
    ]
    for item in known_discrepancies:
        report_lines.append(f"- {item}")
    report_lines.extend([
        "",
        "## 6. Artifacts",
        "",
        "- `source_manifest.json`",
        "- `product_manifest.csv`",
        "- `daily_audit.csv`",
        "- `weekly_audit_primary.csv`",
        "- `weekly_audit_secondary.csv`",
        "- `audit_report.md`",
    ])
    if db_result.get("rows"):
        report_lines.append("- `db_reconciliation.csv`")
    report_lines.append("")
    (OUTPUT_DIR / "audit_report.md").write_text(
        "\n".join(report_lines),
        encoding="utf-8",
    )


def main() -> int:
    if OUTPUT_DIR.exists():
        print(f"ERROR: output directory already exists: {OUTPUT_DIR}", file=sys.stderr)
        return 2
    raw, raw_checks, csv_comparison, loader_compare = verify_csv_source()
    audit = build_preprocessing_audit()
    db_result = maybe_run_db_verification(audit["daily_frame"])
    write_manifest(raw_checks, csv_comparison, loader_compare, audit, db_result)
    print("CSV status:", csv_comparison["status"])
    print("Daily status:", audit["daily_status"], audit["daily_aggregate"])
    print("Weekly primary status:", audit["primary_status"], audit["primary_aggregate"])
    print("Weekly secondary status:", audit["secondary_status"], audit["secondary_aggregate"])
    print("DB status:", db_result["status"], db_result.get("reason"))
    print("Output:", OUTPUT_DIR)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
