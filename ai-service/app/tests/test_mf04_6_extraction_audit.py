"""Narrow tests for MF04.6 read-only extraction audit and manifest."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pandas as pd

AI_SERVICE_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = AI_SERVICE_ROOT / "scripts" / "run_mf04_6_zero_fill_policy_audit.py"
OUTPUT_DIR = AI_SERVICE_ROOT / "backtesting_results" / "mf04_6_zero_fill_policy_v1"


def load_audit_module():
    spec = importlib.util.spec_from_file_location("mf04_6_audit", SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def test_explicit_iso_date_parsing_rejects_ambiguous_dates():
    module = load_audit_module()
    parsed = module.parse_iso_dates(
        pd.Series(["2017-01-15", "15/01/2017", "2018-02-30", ""])
    )
    assert parsed.iloc[0].strftime("%Y-%m-%d") == "2017-01-15"
    assert parsed.iloc[1:].isna().all()


def test_product_key_uniqueness_in_manifest():
    manifest = json.loads((OUTPUT_DIR / "source_manifest.json").read_text(encoding="utf-8"))
    products = pd.read_csv(OUTPUT_DIR / "product_manifest.csv", dtype={"product_id": str})
    assert len(products) == 40
    assert products["product_id"].nunique() == 40
    assert set(products["product_id"]) == set(
        pd.read_csv(
            AI_SERVICE_ROOT / "data" / "olist_dataset_final.csv",
            usecols=["product"],
            dtype={"product": str},
        )["product"].str.strip().unique()
    )
    assert manifest["observed_baseline"]["distinct_products"] == 40


def test_deterministic_product_selection_tie_break():
    module = load_audit_module()
    result = module.select_candidate_products([
        {
            "product_key": "key-a",
            "product_id": "product-b",
            "dataset_id": "dataset-2",
            "dataset_created_at": "2026-01-02T00:00:00+00:00",
            "sales_count": 10,
        },
        {
            "product_key": "key-a",
            "product_id": "product-a",
            "dataset_id": "dataset-1",
            "dataset_created_at": "2026-01-01T00:00:00+00:00",
            "sales_count": 10,
        },
        {
            "product_key": "key-b",
            "product_id": "product-empty",
            "dataset_id": "dataset-1",
            "dataset_created_at": "2026-01-01T00:00:00+00:00",
            "sales_count": 0,
        },
    ])
    assert result["selected"]["key-a"]["product_id"] == "product-a"
    assert "key-b" not in result["selected"]
    assert any(
        item["product_key"] == "key-b" and item["selection_reason"] == "no_non_empty_sales_candidate"
        for item in result["ignored"]
    )


def test_daily_fingerprint_stability_and_sensitivity():
    module = load_audit_module()
    base = pd.DataFrame({
        "ds": pd.to_datetime(["2024-01-02", "2024-01-01", "2024-01-03"]),
        "y": [2.0, 1.0, 0.0],
    })
    reordered = base.iloc[[2, 0, 1]].reset_index(drop=True)
    changed = base.copy()
    changed.loc[changed["ds"] == pd.Timestamp("2024-01-02"), "y"] = 3.0
    fp1 = module.canonical_daily_fingerprint(base)
    fp2 = module.canonical_daily_fingerprint(reordered)
    fp3 = module.canonical_daily_fingerprint(changed)
    assert fp1 == fp2
    assert fp1 != fp3


def test_weekly_partial_period_behavior_and_quantity_reconciliation():
    manifest = json.loads((OUTPUT_DIR / "source_manifest.json").read_text(encoding="utf-8"))
    products = pd.read_csv(OUTPUT_DIR / "product_manifest.csv")
    primary = pd.read_csv(OUTPUT_DIR / "weekly_audit_primary.csv")
    secondary = pd.read_csv(OUTPUT_DIR / "weekly_audit_secondary.csv")

    assert len(products) == 40
    assert int(products["raw_sales_records"].sum()) == 4394
    assert float(products["daily_quantity"].sum()) == 7455.0
    assert float(products["weekly_secondary_quantity"].sum()) == 7455.0
    assert float(primary["weekly_quantity"].sum()) == 7319.0
    assert float(primary["excluded_boundary_quantity"].sum()) == 136.0
    assert float(primary["weekly_quantity"].sum() + primary["excluded_boundary_quantity"].sum()) == 7455.0
    assert int(primary["weekly_records"].sum()) == 2163
    assert int(secondary["weekly_records"].sum()) == 2233
    assert int(secondary["weekly_records"].sum() - primary["weekly_records"].sum()) == 70
    assert manifest["preprocessing_checks"]["weekly_primary_status"] == "PASS"
    assert manifest["preprocessing_checks"]["weekly_secondary_status"] == "PASS"


def test_daily_calendar_and_active_zero_split():
    daily = pd.read_csv(OUTPUT_DIR / "daily_audit.csv")
    products = pd.read_csv(OUTPUT_DIR / "product_manifest.csv")
    assert len(daily) == 40
    assert int(daily["calendar_days"].sum()) == 15388
    assert int(daily["active_days"].sum()) == 4394
    assert int(daily["zero_filled_days"].sum()) == 10994
    assert (daily["active_days"] + daily["zero_filled_days"] == daily["calendar_days"]).all()
    assert daily["effective_end_date"].max() == "2018-08-27"
    assert (daily["global_watermark"] == "2018-08-27").all()
    assert (daily["effective_end_date"] == products["effective_end_date"]).all()


def test_manifest_schema_and_required_fields():
    module = load_audit_module()
    manifest = json.loads((OUTPUT_DIR / "source_manifest.json").read_text(encoding="utf-8"))
    missing = [field for field in module.REQUIRED_MANIFEST_FIELDS if field not in manifest]
    assert missing == []
    assert manifest["csv_verification_status"] == "PASS"
    assert manifest["db_verification_status"] == "NOT_RUN"
    assert manifest["policy_ab_benchmark_run"] is False
    assert manifest["source_sha256"] == module.EXPECTED_SHA256
    assert manifest["aggregate_counts"]["daily"]["daily_records"] == 15388
    assert manifest["aggregate_counts"]["weekly_primary"]["weekly_records"] == 2163
    assert manifest["aggregate_counts"]["weekly_secondary"]["weekly_records"] == 2233
    assert (OUTPUT_DIR / "db_reconciliation.csv").exists() is False
