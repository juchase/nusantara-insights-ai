"""Train and evaluate the MF-03 TF-IDF + LinearSVC sentiment pipeline."""

import hashlib
import json
import platform
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import joblib
import pandas as pd
import sklearn
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics import accuracy_score, classification_report, confusion_matrix
from sklearn.model_selection import StratifiedGroupKFold
from sklearn.svm import LinearSVC

AI_SERVICE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AI_SERVICE_DIR))

from app.config.model_paths import SENTIMENT_MODEL_PATH, SENTIMENT_VECTORIZER_PATH
from app.utils.preprocess import clean_text
from app.utils.sentiment_labels import normalize_sentiment_label


PIPELINE_VERSION = "mf03-sentiment-eval-v1"
DATASET_PATH = AI_SERVICE_DIR / "dataset" / "output" / "ulasan_nusantara.csv"
CLASS_LABELS = ("positive", "negative", "neutral")
SPLIT_RANDOM_STATE = 42
SPLIT_FOLDS = 5
TEST_FOLD_INDEX = 0


def _label_distribution(labels):
    counts = Counter(labels)
    return {label: counts.get(label, 0) for label in CLASS_LABELS}


def _dataset_audit(frame):
    exact_groups = frame.groupby("review_text", dropna=False)
    normalized_groups = frame.groupby("clean", dropna=False)
    exact_duplicates = exact_groups.filter(lambda rows: len(rows) > 1)
    exact_conflicts = exact_groups["sentiment_label"].nunique()
    normalized_duplicates = normalized_groups.filter(lambda rows: len(rows) > 1)
    normalized_conflicts = normalized_groups["sentiment_label"].nunique()

    return {
        "rows": int(len(frame)),
        "empty_text_rows": int((frame["review_text"].isna() | frame["clean"].eq("")).sum()),
        "empty_label_rows": int(frame["sentiment_label"].isna().sum()),
        "class_distribution": _label_distribution(frame["sentiment_label"]),
        "exact_duplicate_groups": int((exact_groups.size() > 1).sum()),
        "rows_in_exact_duplicate_groups": int(len(exact_duplicates)),
        "exact_duplicate_label_conflict_groups": int((exact_conflicts > 1).sum()),
        "normalized_duplicate_groups": int((normalized_groups.size() > 1).sum()),
        "rows_in_normalized_duplicate_groups": int(len(normalized_duplicates)),
        "normalized_label_conflict_groups": int((normalized_conflicts > 1).sum()),
    }


def main():
    if not DATASET_PATH.is_file():
        raise FileNotFoundError(f"Sentiment training dataset is missing: {DATASET_PATH}")

    dataset_bytes = DATASET_PATH.read_bytes()
    dataset_sha256 = hashlib.sha256(dataset_bytes).hexdigest()
    frame = pd.read_csv(DATASET_PATH, dtype={"review_text": "string", "sentiment_label": "string"})
    required_columns = {"review_text", "sentiment_label"}
    missing_columns = required_columns.difference(frame.columns)
    if missing_columns:
        raise ValueError(f"Dataset is missing required columns: {sorted(missing_columns)}")

    frame["clean"] = frame["review_text"].fillna("").astype(str).map(clean_text)
    if frame["clean"].eq("").any() or frame["sentiment_label"].isna().any():
        raise ValueError("Dataset contains empty review text or missing sentiment labels")

    # Accept legacy prepared CSVs while training and saving only canonical classes.
    frame["sentiment_label"] = frame["sentiment_label"].map(normalize_sentiment_label)
    if set(frame["sentiment_label"].unique()) != set(CLASS_LABELS):
        raise ValueError("Dataset must contain positive, negative, and neutral labels")

    dataset_audit = _dataset_audit(frame)
    splitter = StratifiedGroupKFold(
        n_splits=SPLIT_FOLDS,
        shuffle=True,
        random_state=SPLIT_RANDOM_STATE,
    )
    # Reviews with identical normalized text stay in one split; there is no
    # row-level fallback because that would reintroduce duplicate leakage.
    train_indices, test_indices = next(
        splitter.split(frame["clean"], frame["sentiment_label"], groups=frame["clean"])
    )
    train_frame = frame.iloc[train_indices]
    test_frame = frame.iloc[test_indices]
    train_groups = set(train_frame["clean"])
    test_groups = set(test_frame["clean"])
    if train_groups.intersection(test_groups):
        raise RuntimeError("Normalized duplicate text leaked across train and test splits")

    training_started = datetime.now(timezone.utc)
    monotonic_start = time.perf_counter()

    vectorizer = TfidfVectorizer(
        ngram_range=(1, 2),
        min_df=2,
        max_df=0.9,
        sublinear_tf=True,
    )
    train_features = vectorizer.fit_transform(train_frame["clean"])
    test_features = vectorizer.transform(test_frame["clean"])

    model = LinearSVC(C=1.0, max_iter=2000, random_state=42)
    model.fit(train_features, train_frame["sentiment_label"])
    predictions = model.predict(test_features)

    completed_at = datetime.now(timezone.utc)
    duration_seconds = time.perf_counter() - monotonic_start
    report = classification_report(
        test_frame["sentiment_label"],
        predictions,
        labels=CLASS_LABELS,
        output_dict=True,
        zero_division=0,
    )
    accuracy = accuracy_score(test_frame["sentiment_label"], predictions)
    matrix = confusion_matrix(
        test_frame["sentiment_label"], predictions, labels=CLASS_LABELS
    )

    train_started_token = training_started.strftime("%Y%m%dT%H%M%S%fZ")
    model_dir = Path(SENTIMENT_MODEL_PATH).parent
    model_dir.mkdir(parents=True, exist_ok=True)
    evaluation_path = model_dir / (
        f"sentiment_evaluation_{train_started_token}_{dataset_sha256[:12]}.json"
    )
    artifact = {
        "pipeline_version": PIPELINE_VERSION,
        "dataset": {
            "file": DATASET_PATH.relative_to(AI_SERVICE_DIR).as_posix(),
            "sha256": dataset_sha256,
            "provenance": "PRDECT-ID_Dataset.csv prepared by dataset/prepare_datasets.py",
            "neutral_label_definition": (
                "Proxy label derived from Customer Rating == 3; it is not an independent "
                "human neutral annotation."
            ),
            "audit": dataset_audit,
        },
        "split": {
            "strategy": "StratifiedGroupKFold; normalized identical review text kept together",
            "n_splits": SPLIT_FOLDS,
            "selected_fold_index": TEST_FOLD_INDEX,
            "random_state": SPLIT_RANDOM_STATE,
            "train_samples": int(len(train_frame)),
            "test_samples": int(len(test_frame)),
            "train_class_distribution": _label_distribution(train_frame["sentiment_label"]),
            "test_class_distribution": _label_distribution(test_frame["sentiment_label"]),
            "train_test_normalized_text_overlap": 0,
        },
        "model": {
            "estimator": "LinearSVC",
            "parameters": {"C": 1.0, "max_iter": 2000, "random_state": 42},
            "vectorizer": {
                "estimator": "TfidfVectorizer",
                "parameters": {
                    "ngram_range": [1, 2],
                    "min_df": 2,
                    "max_df": 0.9,
                    "sublinear_tf": True,
                },
            },
            "preprocessing": "app.utils.preprocess.clean_text (lowercase and whitespace normalization)",
            "class_order": list(CLASS_LABELS),
        },
        "evaluation": {
            "accuracy": float(accuracy),
            "classification_report": report,
            "confusion_matrix": matrix.tolist(),
            "confusion_matrix_class_order": list(CLASS_LABELS),
        },
        "training": {
            "started_at_utc": training_started.isoformat(),
            "completed_at_utc": completed_at.isoformat(),
            "duration_seconds": round(duration_seconds, 6),
            "python_version": platform.python_version(),
            "scikit_learn_version": sklearn.__version__,
            "pandas_version": pd.__version__,
        },
    }

    evaluation_path.write_text(
        json.dumps(artifact, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
    )
    joblib.dump(model, SENTIMENT_MODEL_PATH)
    joblib.dump(vectorizer, SENTIMENT_VECTORIZER_PATH)

    print(f"Accuracy: {accuracy:.4f}")
    print(f"Evaluation artifact: {evaluation_path}")
    print(f"Dataset SHA-256: {dataset_sha256}")


if __name__ == "__main__":
    main()
