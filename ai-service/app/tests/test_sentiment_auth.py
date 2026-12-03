import os
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routes import sentiment
from app.security.internal_auth import build_internal_callback_url


TEST_SECRET = "test-only-internal-secret"
test_app = FastAPI()
test_app.include_router(sentiment.router)


class SentimentAuthenticationTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(test_app)

    def test_internal_callback_url_requires_https_or_loopback_http(self):
        self.assertEqual(
            build_internal_callback_url("https://web.example.test/base", "/api/notifications"),
            "https://web.example.test/base/api/notifications",
        )
        self.assertEqual(
            build_internal_callback_url("http://[::1]:3000", "/api/notifications"),
            "http://[::1]:3000/api/notifications",
        )
        self.assertIsNone(build_internal_callback_url("http://192.168.1.2:3000", "/api/notifications"))
        self.assertIsNone(build_internal_callback_url("https://user:pass@web.example.test", "/api/notifications"))
        self.assertIsNone(build_internal_callback_url("https://web.example.test/?", "/api/notifications"))

    def test_request_without_internal_secret_is_rejected(self):
        with patch.dict(os.environ, {"INTERNAL_API_SECRET": TEST_SECRET}):
            response = self.client.post("/analyze", json={"text": "layanannya bagus"})

        self.assertEqual(response.status_code, 401)
        self.assertNotIn(TEST_SECRET, response.text)

    def test_request_with_empty_internal_secret_is_rejected(self):
        with patch.dict(os.environ, {"INTERNAL_API_SECRET": TEST_SECRET}):
            response = self.client.post(
                "/analyze",
                json={"text": "layanannya bagus"},
                headers={"x-internal-api-secret": ""},
            )

        self.assertEqual(response.status_code, 401)
        self.assertNotIn(TEST_SECRET, response.text)

    def test_request_with_wrong_internal_secret_is_rejected(self):
        with patch.dict(os.environ, {"INTERNAL_API_SECRET": TEST_SECRET}):
            response = self.client.post(
                "/analyze",
                json={"text": "layanannya bagus"},
                headers={"x-internal-api-secret": "wrong-secret"},
            )

        self.assertEqual(response.status_code, 401)
        self.assertNotIn(TEST_SECRET, response.text)

    @patch("app.routes.sentiment.predict_sentiment", return_value="positive")
    def test_valid_internal_secret_processes_text_without_trusting_body_identity(self, predict):
        with patch.dict(os.environ, {"INTERNAL_API_SECRET": TEST_SECRET}):
            response = self.client.post(
                "/analyze",
                json={"text": "layanannya bagus", "userId": "forged-user"},
                headers={"x-internal-api-secret": TEST_SECRET},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"sentiment": "positive"})
        predict.assert_called_once_with("layanannya bagus")
        self.assertNotIn(TEST_SECRET, response.text)


if __name__ == "__main__":
    unittest.main()
