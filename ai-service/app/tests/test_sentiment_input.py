import os
import unittest
from pathlib import Path
from unittest.mock import patch

import pandas as pd
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sklearn.model_selection import StratifiedGroupKFold

from app.routes import sentiment
from app.services import sentiment_service
from app.utils.sentiment_input import MAX_SENTIMENT_TEXT_LENGTH, validate_sentiment_text
from app.utils.sentiment_labels import normalize_sentiment_label
from app.utils.preprocess import clean_text


TEST_SECRET = "test-only-sentiment-secret"
test_app = FastAPI()
test_app.include_router(sentiment.router)


def _held_out_neutral_text():
    ai_service_dir = Path(__file__).resolve().parents[2]
    dataset_path = ai_service_dir / "dataset" / "output" / "ulasan_nusantara.csv"
    frame = pd.read_csv(dataset_path, dtype={"review_text": "string", "sentiment_label": "string"})
    frame["clean"] = frame["review_text"].fillna("").astype(str).map(clean_text)
    frame["label"] = frame["sentiment_label"].map(normalize_sentiment_label)
    _, test_indices = next(
        StratifiedGroupKFold(n_splits=5, shuffle=True, random_state=42).split(
            frame["clean"], frame["label"], groups=frame["clean"]
        )
    )

    rule_phrases = ("tidak_ada_masalah", "tidak_sesuai", "pengiriman sangat lama", "biasa saja")
    for index in test_indices:
        row = frame.iloc[index]
        if row["label"] != "neutral" or any(phrase in row["clean"] for phrase in rule_phrases):
            continue
        if normalize_sentiment_label(
            sentiment_service.model.predict(sentiment_service.vectorizer.transform([row["clean"]]))[0]
        ) == "neutral":
            return str(row["review_text"])
    raise AssertionError("Active model has no correctly predicted neutral example in the held-out fold")


class SentimentInputUnitTests(unittest.TestCase):
    def test_text_validation_uses_string_type_trim_and_shared_limit(self):
        self.assertEqual(validate_sentiment_text("  ulasan bagus  "), "ulasan bagus")
        self.assertEqual(validate_sentiment_text("x" * MAX_SENTIMENT_TEXT_LENGTH), "x" * MAX_SENTIMENT_TEXT_LENGTH)
        with self.assertRaises(ValueError):
            validate_sentiment_text(" \t\n ")
        with self.assertRaises(ValueError):
            validate_sentiment_text(42)
        with self.assertRaises(ValueError):
            validate_sentiment_text("\ud800")
        with self.assertRaises(ValueError):
            validate_sentiment_text("\ufeff")

    def test_text_length_matches_javascript_utf16_units(self):
        with self.assertRaises(ValueError):
            validate_sentiment_text("😀" * (MAX_SENTIMENT_TEXT_LENGTH // 2 + 1))


class SentimentEndpointTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(test_app)

    def _post(self, **kwargs):
        headers = kwargs.pop("headers", {})
        headers.setdefault("x-internal-api-secret", TEST_SECRET)
        with patch.dict(os.environ, {"INTERNAL_API_SECRET": TEST_SECRET}):
            return self.client.post(
                "/analyze",
                headers=headers,
                **kwargs,
            )

    def test_empty_missing_wrong_type_and_malformed_inputs_are_rejected(self):
        with patch("app.routes.sentiment.predict_sentiment") as predict:
            for body in ({"text": ""}, {"text": "  "}, {"text": 7}, {}, []):
                response = self._post(json=body)
                self.assertEqual(response.status_code, 400)
                self.assertNotIn("sentiment", response.json())

            malformed = self._post(
                content=b'{"text":',
                headers={"content-type": "application/json"},
            )
            self.assertEqual(malformed.status_code, 400)
            predict.assert_not_called()

    def test_too_long_text_is_rejected_without_echoing_input(self):
        long_text = "x" * (MAX_SENTIMENT_TEXT_LENGTH + 1)
        with patch("app.routes.sentiment.predict_sentiment") as predict:
            response = self._post(json={"text": long_text})
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.json()["detail"]["code"], "SENTIMENT_INPUT_TOO_LONG")
        self.assertNotIn(long_text, response.text)
        predict.assert_not_called()

    def test_exact_limit_is_accepted_and_trimmed_before_inference(self):
        with patch("app.routes.sentiment.predict_sentiment", return_value="neutral") as predict:
            response = self._post(json={"text": "x" * MAX_SENTIMENT_TEXT_LENGTH})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"sentiment": "neutral"})
        predict.assert_called_once_with("x" * MAX_SENTIMENT_TEXT_LENGTH)

    def test_invalid_model_output_is_service_error_not_neutral(self):
        with patch("app.routes.sentiment.predict_sentiment", side_effect=ValueError("unsupported model class")):
            response = self._post(json={"text": "valid review"})
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.headers.get("x-sentiment-error-code"), "invalid_model_output")
        self.assertNotIn("sentiment", response.json())
        self.assertNotIn("unsupported model class", response.text)

    def test_active_model_and_vectorizer_infer_all_canonical_classes(self):
        examples = {
            "positive": "Produk ini sangat bagus kualitasnya dan saya puas dengan pembelian ini",
            "negative": "Barangnya sangat buruk, kualitas mengecewakan dan saya tidak puas",
            "neutral": _held_out_neutral_text(),
        }
        for expected, text in examples.items():
            with self.subTest(expected=expected):
                response = self._post(json={"text": text})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {"sentiment": expected})


if __name__ == "__main__":
    unittest.main()
