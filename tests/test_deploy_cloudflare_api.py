import importlib.util
import io
import pathlib
import unittest
import urllib.error
from unittest import mock


ROOT = pathlib.Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "deploy_cloudflare_api",
    ROOT / "scripts" / "deploy-cloudflare-api.py",
)
DEPLOY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DEPLOY)


class Response:
    def __init__(self, body: bytes):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        return self.body


class CloudflareRetryTests(unittest.TestCase):
    def test_retries_transient_503_and_then_succeeds(self):
        transient = urllib.error.HTTPError(
            "https://api.cloudflare.test",
            503,
            "Service unavailable",
            {},
            io.BytesIO(b"upstream reset"),
        )
        success = Response(b'{"success":true,"result":{"ok":true}}')
        with mock.patch.object(DEPLOY.urllib.request, "urlopen", side_effect=[transient, success]) as urlopen:
            with mock.patch.object(DEPLOY.time, "sleep") as sleep:
                result = DEPLOY.api_request("https://api.cloudflare.test", "token", max_attempts=2)
        self.assertTrue(result["result"]["ok"])
        self.assertEqual(urlopen.call_count, 2)
        sleep.assert_called_once()

    def test_does_not_retry_a_permanent_400(self):
        permanent = urllib.error.HTTPError(
            "https://api.cloudflare.test",
            400,
            "Bad request",
            {},
            io.BytesIO(b'{"errors":[{"code":10021,"message":"invalid"}]}'),
        )
        with mock.patch.object(DEPLOY.urllib.request, "urlopen", side_effect=permanent) as urlopen:
            with self.assertRaisesRegex(RuntimeError, "HTTP 400"):
                DEPLOY.api_request("https://api.cloudflare.test", "token", max_attempts=5)
        self.assertEqual(urlopen.call_count, 1)

    def test_retries_cloudflare_error_10002(self):
        temporary = Response(b'{"success":false,"errors":[{"code":10002,"message":"unknown"}]}')
        success = Response(b'{"success":true,"result":{}}')
        with mock.patch.object(DEPLOY.urllib.request, "urlopen", side_effect=[temporary, success]) as urlopen:
            with mock.patch.object(DEPLOY.time, "sleep"):
                result = DEPLOY.api_request("https://api.cloudflare.test", "token", max_attempts=2)
        self.assertTrue(result["success"])
        self.assertEqual(urlopen.call_count, 2)


if __name__ == "__main__":
    unittest.main()
