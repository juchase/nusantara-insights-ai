#!/usr/bin/env python3
"""Read-only diagnostic of adaptive model candidates for one product.

Run from ai-service/:
  python scripts/diagnose_p07_selection.py --input data/p07_history.json --frequency both

Input accepts an API history JSON containing `sales: [{date, quantity}, ...]`,
`history: [{ds, y}, ...]`, or a plain numeric list. This script does not
connect to PostgreSQL, call APIs, persist model selection, or generate forecasts.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from pathlib import Path
from typing import Any

# Allow execution from ai-service/scripts without requiring package installation.
PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import pandas as pd

from app.services.forecasting_v2.adaptive_selection.validation import (
    evaluate_candidates_with_diagnostics,
)
from app.services.forecasting_v2.prediction_repository import aggregate_weekly_history


def parse_date(value: Any) -> pd.Timestamp:
    parsed = pd.to_datetime(value, utc=True, errors="raise")
    return parsed.tz_convert(None).normalize()


def load_daily_history(path: Path) -> pd.DataFrame:
    payload = json.loads(path.read_text(encoding="utf-8-sig"))
    if isinstance(payload, list):
        rows = payload
    elif isinstance(payload, dict) and isinstance(payload.get("sales"), list):
        rows = payload["sales"]
    elif isinstance(payload, dict) and isinstance(payload.get("history"), list):
        rows = payload["history"]
    else:
        raise ValueError("Format input tidak dikenali. Harus ada key `sales` atau `history`.")

    normalized = []
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            raise ValueError(f"Baris {index} bukan object.")
        raw_date = row.get("date", row.get("ds"))
        raw_value = row.get("quantity", row.get("y", row.get("sales")))
        if raw_date is None or raw_value is None:
            raise ValueError(f"Baris {index} harus memiliki date/ds dan quantity/y/sales.")
        value = float(raw_value)
        if not math.isfinite(value) or value < 0:
            raise ValueError(f"Nilai demand tidak valid pada baris {index}: {raw_value!r}")
        normalized.append((parse_date(raw_date), value))

    frame = pd.DataFrame(normalized, columns=["ds", "y"])
    if frame.empty:
        raise ValueError("Histori kosong.")
    # Match repository preprocessing: normalize dates and sum duplicate dates.
    frame = frame.groupby("ds", as_index=False)["y"].sum().sort_values("ds")
    full_dates = pd.date_range(frame["ds"].min(), frame["ds"].max(), freq="D")
    frame = (frame.set_index("ds").reindex(full_dates, fill_value=0)
             .rename_axis("ds").reset_index())
    return frame


def evaluate_frequency(history: pd.DataFrame, frequency: str) -> tuple[dict, list[dict]]:
    series = history if frequency == "D" else aggregate_weekly_history(history)
    values = series["y"].to_numpy(dtype=float)
    best, ranked, reason, diagnostics = evaluate_candidates_with_diagnostics(values, frequency)
    rows = []
    for item in diagnostics:
        rows.append({
            "frequency": frequency,
            "candidate": item.get("candidate_name"),
            "status": item.get("evaluation_status"),
            "pooled_mae": item.get("pooled_mae"),
            "pooled_rmse": item.get("pooled_rmse"),
            "pooled_wape": item.get("pooled_wape"),
            "n_predictions": item.get("n_predictions"),
            "fold_mae": json.dumps(item.get("fold_mae", [])),
            "beats_naive_all_folds": item.get("beats_naive_all_folds"),
            "rejection_reason": item.get("rejection_reason"),
            "failure_reason": item.get("failure_reason"),
        })
    result = {
        "frequency": frequency,
        "data_points": int(len(values)),
        "start_date": str(series["ds"].iloc[0].date()) if len(series) else None,
        "end_date": str(series["ds"].iloc[-1].date()) if len(series) else None,
        "selected_model": best.model_name if best else "naive",
        "selection_reason": reason,
        "candidate_count": len(diagnostics),
        "successful_candidates": sum(r.get("evaluation_status") == "success" for r in diagnostics),
        "failed_candidates": sum(r.get("evaluation_status") == "failed" for r in diagnostics),
        "naive_fold_mae": next((r.get("fold_mae") for r in diagnostics if r.get("candidate_name") == "naive"), None),
    }
    return result, rows


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit-only P07 adaptive-selection diagnostics")
    parser.add_argument("--input", required=True, type=Path, help="JSON export of the product history API")
    parser.add_argument("--frequency", choices=["D", "W", "both"], default="both")
    parser.add_argument("--output-dir", type=Path, default=Path("artifacts/p07-selection-diagnostics"))
    args = parser.parse_args()

    history = load_daily_history(args.input)
    frequencies = ["D", "W"] if args.frequency == "both" else [args.frequency]
    summaries, all_rows = [], []
    for frequency in frequencies:
        print(f"\nEvaluating {frequency}: input points={len(history)}")
        summary, rows = evaluate_frequency(history, frequency)
        summaries.append(summary)
        all_rows.extend(rows)
        print(f"  points={summary['data_points']} | selected={summary['selected_model']} | reason={summary['selection_reason']}")
        print(f"  candidates: {summary['successful_candidates']} success, {summary['failed_candidates']} failed")

    args.output_dir.mkdir(parents=True, exist_ok=True)
    (args.output_dir / "summary.json").write_text(json.dumps({
        "input_file": str(args.input),
        "history_rows_after_daily_normalization": int(len(history)),
        "daily_start": str(history["ds"].iloc[0].date()),
        "daily_end": str(history["ds"].iloc[-1].date()),
        "zero_sales_days": int((history["y"] == 0).sum()),
        "total_sales": float(history["y"].sum()),
        "results": summaries,
        "read_only": True,
        "note": "Candidate diagnostics only; no database writes or production selection changes.",
    }, indent=2), encoding="utf-8")
    with (args.output_dir / "candidate_metrics.csv").open("w", newline="", encoding="utf-8-sig") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(all_rows[0].keys()) if all_rows else ["frequency", "candidate"])
        writer.writeheader()
        writer.writerows(all_rows)

    print(f"\nDone. Reports: {args.output_dir.resolve()}")
    print("Files: summary.json, candidate_metrics.csv")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise
