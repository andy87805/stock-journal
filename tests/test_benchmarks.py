import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sync"))
from snapshot_sync import blocking_imports, fetch_benchmarks


class BenchmarkTests(unittest.TestCase):
    def test_currency_and_identity_must_match(self):
        def response(request, timeout):
            symbol = "0050.TW" if "0050.TW" in request.full_url else "SPY"
            currency = "USD"  # Deliberately wrong for the Taiwan fund.
            return io.BytesIO(json.dumps({"chart": {"result": [{"meta": {
                "symbol": symbol, "currency": currency, "regularMarketPrice": 100,
                "regularMarketTime": 1789617600}}]}}).encode())
        with patch("snapshot_sync.urlopen", side_effect=response):
            result = fetch_benchmarks()
        self.assertEqual(list(result), ["SPY"])
        self.assertEqual(result["SPY"]["returnType"], "price-only")

    def test_source_failure_does_not_fabricate_points(self):
        with patch("snapshot_sync.urlopen", side_effect=OSError("offline")):
            self.assertEqual(fetch_benchmarks(), {})



class ImportStateTests(unittest.TestCase):
    def test_runs_that_failed_before_writing_do_not_block_snapshots(self):
        self.assertFalse(blocking_imports([{"status": "interrupted"}]))
        self.assertTrue(blocking_imports([{"status": "interrupted", "audit": {"newRecords": 3}}]))
        self.assertTrue(blocking_imports([{"status": "running"}]))
        self.assertFalse(blocking_imports([{"status": "completed"}]))


if __name__ == "__main__":
    unittest.main()
