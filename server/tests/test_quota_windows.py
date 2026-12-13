"""Exercise the sync contract on a temporary SQLite database, with no network."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
import db


class QuotaWindows(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for change in (
            patch.object(db, "DATA_DIR", root),
            patch.object(db, "DB_PATH", root / "test.db"),
            patch.object(app, "MASTER_TOKEN", "fixture"),
        ):
            change.start()
            self.addCleanup(change.stop)
        db.init_db()
        self.client = app.app.test_client()
        registered = self.client.post("/register", json={
            "master_token": "fixture", "device_name": "offline"
        })
        self.headers = {"Authorization": "Bearer " + registered.json["device_token"]}

    def send(self, *snapshots):
        response = self.client.post("/sync", headers=self.headers, json={
            "records": [], "agent_quota_snapshots": list(snapshots),
        })
        self.assertEqual(response.status_code, 200)
        return response.json

    def test_protocol_requires_both_windows(self):
        for source, key in (("codex", "codex_30d"), ("cursor", "cursor_total")):
            with patch.dict(db.AGENT_QUOTA_WINDOWS, {source: db.AGENT_QUOTA_WINDOWS[source] - {key}}):
                self.assertEqual(self.send()["proto"], 11)
        self.assertEqual(self.send()["proto"], 12)

    def test_retry_and_upgrade_preserve_individual_windows(self):
        codex = {"source": "codex", "ts": 1, "windows": [
            {"key": "hour5", "used_pct": 15},
            {"key": "codex_30d", "used_pct": 0, "reset_at": 1893456000000},
            {"key": "cursor_total", "used_pct": 99},
        ]}
        cursor = {"source": "cursor", "ts": 2, "windows": [
            {"key": "cursor_total", "used_pct": 100},
            {"key": "codex_30d", "used_pct": 99},
        ]}
        missing = {"source": "cursor", "ts": 3, "windows": [{"key": "cursor_total"}]}
        with patch.dict(db.AGENT_QUOTA_WINDOWS, {"codex": {"hour5", "weekly"}}):
            self.assertEqual(self.send(codex)["accepted_agent_quota_snapshots"], 1)
        self.assertEqual(self.send(codex, cursor, missing)["accepted_agent_quota_snapshots"], 2)
        self.assertEqual(self.send(codex, cursor)["accepted_agent_quota_snapshots"], 0)
        snapshots = self.client.get("/agent-quota-snapshots", headers=self.headers).json["snapshots"]
        self.assertEqual(len(snapshots), 2)
        self.assertEqual(
            {(s["source"], w["key"]): (w["used_pct"], w["reset_at"])
             for s in snapshots for w in s["windows"]},
            {("codex", "hour5"): (15, None), ("codex", "codex_30d"): (0, 1893456000000),
             ("cursor", "cursor_total"): (100, None)},
        )
