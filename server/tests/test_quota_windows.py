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

    def test_protocol_requires_all_windows(self):
        for source, key in (("codex", "codex_30d"), ("cursor", "cursor_total")):
            with patch.dict(db.AGENT_QUOTA_WINDOWS, {source: db.AGENT_QUOTA_WINDOWS[source] - {key}}):
                self.assertEqual(self.send()["proto"], 11)
        for key in ("weekly", "credits", "monthly"):
            with patch.dict(db.AGENT_QUOTA_WINDOWS, {"grok": db.AGENT_QUOTA_WINDOWS["grok"] - {key}}):
                self.assertEqual(self.send()["proto"], 12)
        for key in ("hour5", "weekly", "monthly", "credits"):
            windows = db.AGENT_QUOTA_WINDOWS["alibabatoken"] - {key}
            with patch.dict(db.AGENT_QUOTA_WINDOWS, {"alibabatoken": windows}):
                self.assertEqual(self.send()["proto"], 13)
        for key in ("sub_credits", "topup_credits", "credits", "hour5", "weekly"):
            with patch.dict(db.AGENT_QUOTA_WINDOWS, {"stepfun": db.AGENT_QUOTA_WINDOWS["stepfun"] - {key}}):
                self.assertEqual(self.send()["proto"], 14)
        self.assertEqual(self.send()["proto"], 15)

    def test_stepfun_rate_and_credit_plans_survive_upgrade_and_retry(self):
        def reading(ts, *windows):
            return {"source": "stepfun", "label": "Sample", "ts": ts, "plan_name": "Sample",
                    "windows": [{"key": key, "used_pct": pct} for key, pct in windows]}

        rate = reading(1, ("hour5", 0), ("weekly", 100))
        credits = reading(2, ("credits", 25))
        separate = reading(3, ("sub_credits", 10), ("topup_credits", 20))
        with patch.dict(db.AGENT_QUOTA_WINDOWS, {"stepfun": {"sub_credits", "topup_credits"}}):
            self.assertEqual(self.send(rate, separate)["proto"], 14)
        self.assertEqual(self.send(rate, credits, separate)["accepted_agent_quota_snapshots"], 3)
        self.assertEqual(self.send(rate, credits, separate)["accepted_agent_quota_snapshots"], 0)
        snapshots = self.client.get("/agent-quota-snapshots?source=stepfun",
                                    headers=self.headers).json["snapshots"]
        self.assertEqual(len(snapshots), 3)
        self.assertEqual({s["ts"]: {w["key"]: w["used_pct"] for w in s["windows"]} for s in snapshots},
                         {1: {"hour5": 0, "weekly": 100}, 2: {"credits": 25},
                          3: {"sub_credits": 10, "topup_credits": 20}})

    def test_personal_windows_replace_empty_legacy_reading_on_replay(self):
        source = "alibabatoken"
        personal = {"source": source, "ts": 42, "label": "A", "plan_name": "Standard",
                    "windows": [{"key": key, "used_pct": pct, "reset_at": 1893456000000}
                                for key, pct in [("hour5", 0), ("weekly", 0.5), ("monthly", 25)]]}
        team = {"source": source, "ts": 42, "label": "B",
                "windows": [{"key": "credits", "used_pct": 80}]}
        with patch.dict(db.AGENT_QUOTA_WINDOWS, {source: {"credits"}}):
            self.assertEqual(self.send(personal, team)["proto"], 13)
        self.assertEqual(self.send(personal)["accepted_agent_quota_snapshots"], 3)
        self.assertEqual(self.send(personal, team)["accepted_agent_quota_snapshots"], 0)
        snapshots = self.client.get("/agent-quota-snapshots?source=" + source,
                                    headers=self.headers).json["snapshots"]
        self.assertEqual(len(snapshots), 2)
        by_label = {s["label"]: s["windows"] for s in snapshots}
        self.assertCountEqual(by_label["A"], personal["windows"])
        self.assertEqual([w["key"] for w in by_label["B"]], ["credits"])

    def test_grok_credits_and_weekly_retry(self):
        rows = [{"source": "grok", "ts": ts, "label": "Grok CLI",
                 "windows": [{"key": key, "used_pct": pct, "reset_at": 1893456000000}]}
                for ts, key, pct in [(1, "weekly", 0.5), (2, "credits", 0), (3, "monthly", 40)]]
        self.assertEqual(self.send(*rows)["accepted_agent_quota_snapshots"], 3)
        self.assertEqual(self.send(*rows)["accepted_agent_quota_snapshots"], 0)
        snapshots = self.client.get("/agent-quota-snapshots?source=grok",
                                    headers=self.headers).json["snapshots"]
        self.assertEqual({s["ts"]: s["windows"] for s in snapshots},
                         {s["ts"]: s["windows"] for s in rows})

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

    def test_same_second_provider_aliases_survive_retries_and_device_filters(self):
        def quota(label, percent):
            return {"source": "minimax", "ts": 1234, "label": label,
                    "windows": [{"key": "interval", "used_pct": percent}]}

        rows = [quota("工作", 15), quota("工作 (2)", 79),
                {"source": "minimax", "ts": 1234, "label": "工作 (3)",
                 "windows": [], "message": "expired"}]
        self.assertEqual(self.send(*rows)["accepted_agent_quota_snapshots"], 3)
        self.assertEqual(self.send(*reversed(rows))["accepted_agent_quota_snapshots"], 0)
        other = self.client.post("/register", json={
            "master_token": "fixture", "device_name": "second"
        }).json
        res = self.client.post("/sync", headers={
            "Authorization": "Bearer " + other["device_token"]
        }, json={"records": [], "agent_quota_snapshots": [quota("工作", 0)]})
        self.assertEqual(res.json["accepted_agent_quota_snapshots"], 1)
        endpoint = "/agent-quota-snapshots?source=minimax"
        snapshots = self.client.get(endpoint, headers=self.headers).json["snapshots"]
        self.assertEqual(len(snapshots), 4)
        self.assertEqual(len({r["device_id"] for r in snapshots}), 2)
        self.assertEqual(sorted((r["label"], w["used_pct"]) for r in snapshots
                                for w in r["windows"]),
                         [("工作", 0), ("工作", 15), ("工作 (2)", 79)])
        self.assertEqual([(r["label"], r["message"]) for r in snapshots if r["message"]],
                         [("工作 (3)", "expired")])
        filtered = self.client.get(endpoint + "&devices=" + other["device_id"],
                                   headers=self.headers).json["snapshots"]
        self.assertEqual([row["label"] for row in filtered], ["工作"])
        self.assertEqual(filtered[0]["windows"][0]["used_pct"], 0)
