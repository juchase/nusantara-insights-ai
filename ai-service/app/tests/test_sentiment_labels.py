import unittest

from app.utils.sentiment_labels import normalize_sentiment_label


class SentimentLabelTests(unittest.TestCase):
    def test_canonical_labels_are_preserved(self):
        for label in ("positive", "negative", "neutral"):
            with self.subTest(label=label):
                self.assertEqual(normalize_sentiment_label(label), label)

    def test_legacy_model_label_is_normalized_to_neutral(self):
        self.assertEqual(normalize_sentiment_label("netral"), "neutral")

    def test_unknown_or_malformed_labels_are_rejected(self):
        for label in ("unknown", "", "positive ", None, {"sentiment": "neutral"}):
            with self.subTest(label=label):
                with self.assertRaises(ValueError):
                    normalize_sentiment_label(label)

if __name__ == "__main__":
    unittest.main()
