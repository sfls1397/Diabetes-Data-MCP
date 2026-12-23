import contextlib
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import urllib.error

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sync"))
import failure_diagnostics as diagnostics
import sync_from_nightscout as sync

CANARY = "fixture-private-response-with-credentials-and-health-payload"


class DiagnosticsTests(unittest.TestCase):
    def record(self, output, stage, category):
        self.assertNotIn(CANARY, output)
        record = json.loads(output)
        self.assertEqual(set(record), {"timestamp", "stage", "category"})
        self.assertRegex(record["timestamp"], r"^\d{4}-\d\d-\d\dT.*Z$")
        self.assertEqual(record["stage"], stage)
        self.assertEqual(record["category"], category)

    def test_fixed_categories_and_no_exception_serialization(self):
        class Unprintable(Exception):
            def __str__(self):
                raise AssertionError("must never serialize")

        cases = [(TimeoutError(CANARY), "timeout"),
                 (urllib.error.URLError(TimeoutError(CANARY)), "timeout"),
                 (socket.timeout(CANARY), "timeout"),
                 (urllib.error.URLError(socket.timeout(CANARY)), "timeout"),
                 (urllib.error.URLError(CANARY), "transport"),
                 (sqlite3.OperationalError(CANARY), "db"),
                 (ValueError(CANARY), "parse"), (Unprintable(), "unknown")]
        for status, category in [(401, "auth"), (403, "auth"), (404, "http_4xx"),
                                 (503, "http_5xx"), (302, "http_other")]:
            cases.append((urllib.error.HTTPError(CANARY, status, CANARY, {}, None), category))
        for error, category in cases:
            self.record(diagnostics.diagnostic(error, stage="Nightscout fetch"), "Nightscout fetch", category)
        self.record(diagnostics.diagnostic(stage=CANARY, kind=CANARY), "unknown", "unknown")

    def test_real_fetch_and_parse_boundaries(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = CANARY.encode()
        with patch.object(sync, "ensure_auth", return_value=("https://fixture.invalid", CANARY)), \
             patch.object(sync, "api_secret_header", return_value=CANARY), \
             patch.object(sync.urllib.request, "urlopen", return_value=response):
            with self.assertRaises(ValueError) as result:
                sync.ns_get("/fixture")
        self.record(diagnostics.diagnostic(result.exception), "Nightscout parse", "parse")

    def test_startup_configuration_and_missing_runtime_fail_privately(self):
        root = Path(__file__).resolve().parents[1]
        result = subprocess.run([sys.executable, str(root / "sync/sync_from_nightscout.py")],
                                env={**os.environ, "DIABETES_SYNC_PAGE": CANARY}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.record(result.stderr, "startup", "parse")
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run(["sh", str(root / "tconnectsync/diabetes-tconnectsync")],
                                    env={**os.environ, "DIABETES_TCONNECTSYNC_HOME": directory},
                                    capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.record(result.stderr, "startup", "unknown")
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "venv/bin/tconnectsync"
            binary.parent.mkdir(parents=True)
            binary.write_text("#!/bin/sh\n")
            binary.chmod(0o700)
            (binary.parent / "security").symlink_to("/usr/bin/false")
            secrets = dict.fromkeys(["TCONNECT_EMAIL", "TCONNECT_PASSWORD", "PUMP_SERIAL_NUMBER", "NS_SECRET"], CANARY)
            result = subprocess.run(["sh", str(root / "tconnectsync/diabetes-tconnectsync")],
                                    env={**os.environ, **secrets, "DIABETES_TCONNECTSYNC_HOME": directory,
                                         "PATH": f"{binary.parent}:/usr/bin:/bin"},
                                    capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.record(result.stderr, "startup", "unknown")

    def test_recovered_pagination_error_keeps_existing_success_behavior(self):
        connection = sqlite3.connect(":memory:")
        connection.row_factory = sqlite3.Row
        sync.init_db(connection)
        output = io.StringIO()
        error = urllib.error.HTTPError(CANARY, 503, CANARY, {}, None)
        calls = []

        @diagnostics.staged("Nightscout fetch")
        def fetch(_):
            calls.append(True)
            if len(calls) == 1:
                return [{"date": 1, "sgv": 100}]
            raise error

        with patch.object(sync, "PAGE", 1), patch.object(sync, "ns_get", fetch):
            with contextlib.redirect_stderr(output):
                self.assertEqual(sync.page_entries(connection), 1)
        self.record(output.getvalue(), "Nightscout fetch", "http_5xx")
        connection.close()


if __name__ == "__main__":
    unittest.main()
