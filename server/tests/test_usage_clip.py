"""Offline regression for GET /usage optional clip_trend=1 (HUD hour opt-in)."""
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
import db


HOUR = 3_600_000
MINUTE = 60_000
BASE = 1_797_386_400_000  # UTC 整点
FROM = BASE + 30 * MINUTE
TO = FROM + 24 * HOUR


def _record(rowid, started_at, tokens, source="codex"):
    return {
        "source": source,
        "local_rowid": rowid,
        "started_at": started_at,
        "model_id": "gpt-5-codex",
        "provider_id": "openai",
        "input_tokens": tokens,
        "output_tokens": 0,
        "cache_read_input_tokens": 0,
        "cache_creation_input_tokens": 0,
        "reasoning_tokens": 0,
        "computed_total_tokens": tokens,
        "service_tier": "fast" if source == "codex" else None,
    }


def _fast_sum(points):
    return sum(
        point.get("codex_modes", {}).get("fast", {}).get("total_tokens", 0)
        for point in points
    )


class UsageClipQuery(unittest.TestCase):
    def test_in_memory_hour_clip_and_default_modes(self):
        conn = sqlite3.connect(":memory:")
        conn.execute(
            """
            CREATE TABLE usage_records (
                device_id TEXT, source TEXT, started_at INTEGER,
                model_id TEXT, provider_id TEXT,
                input_tokens INTEGER DEFAULT 0,
                output_tokens INTEGER DEFAULT 0,
                cache_read_input_tokens INTEGER DEFAULT 0,
                cache_creation_input_tokens INTEGER DEFAULT 0,
                reasoning_tokens INTEGER DEFAULT 0,
                computed_total_tokens INTEGER DEFAULT 0,
                service_tier TEXT
            )
            """
        )
        rows = [
            ("remote-1", "codex", FROM - 1, 90, 90),
            ("remote-1", "codex", FROM, 10, 10),
            ("remote-1", "codex", TO - 1, 5, 5),
            ("remote-1", "codex", TO, 50, 50),
            ("remote-1", "zcode", FROM, 777, 777),
            ("remote-2", "codex", FROM, 888, 888),
        ]
        conn.executemany(
            """
            INSERT INTO usage_records
                (device_id, source, started_at, model_id, provider_id,
                 input_tokens, computed_total_tokens, service_tier)
            VALUES (?, ?, ?, 'gpt-5-codex', 'openai', ?, ?, 'fast')
            """,
            rows,
        )

        overall, by_model = db._query_overall_and_models(
            conn, FROM, TO, ["remote-1"], source="codex"
        )
        self.assertEqual(overall["total_tokens"], 15)
        self.assertEqual(overall["requests"], 2)
        self.assertEqual(sum(m["total_tokens"] for m in by_model), 15)

        clipped = db._query_trend(
            conn, FROM, TO, "hour", ["remote-1"], source="codex", clip_trend=True
        )
        self.assertEqual(len(clipped), 25)
        self.assertEqual(sum(p["total_tokens"] for p in clipped), 15)
        self.assertEqual(clipped[0]["total_tokens"], 10)
        self.assertEqual(clipped[-1]["total_tokens"], 5)
        self.assertEqual(_fast_sum(clipped), 15)
        self.assertEqual(clipped[0]["codex_modes"]["fast"]["total_tokens"], 10)
        self.assertEqual(clipped[-1]["codex_modes"]["fast"]["total_tokens"], 5)

        default = db._query_trend(
            conn, FROM, TO, "hour", ["remote-1"], source="codex"
        )
        self.assertEqual(len(default), 25)
        self.assertEqual(sum(p["total_tokens"] for p in default), 155)
        self.assertEqual(default[0]["total_tokens"], 100)
        self.assertEqual(default[-1]["total_tokens"], 55)
        self.assertEqual(_fast_sum(default), 155)

        aligned = db._query_trend(
            conn, BASE, BASE + 24 * HOUR, "hour", ["remote-1"],
            source="codex", clip_trend=True,
        )
        self.assertEqual(len(aligned), 24)
        self.assertEqual(sum(p["total_tokens"] for p in aligned), 100)
        self.assertEqual(aligned[0]["total_tokens"], 100)

        empty = db._query_trend(
            conn, FROM, FROM, "hour", ["remote-1"], source="codex", clip_trend=True
        )
        reverse = db._query_trend(
            conn, TO, FROM, "hour", ["remote-1"], source="codex", clip_trend=True
        )
        self.assertEqual(empty, [])
        self.assertEqual(reverse, [])

        day_default = db._query_trend(
            conn, FROM, TO, "day", ["remote-1"], source="codex"
        )
        day_clip = db._query_trend(
            conn, FROM, TO, "day", ["remote-1"], source="codex", clip_trend=True
        )
        self.assertEqual(day_clip, day_default)
        conn.close()


class UsageClipEndpoint(unittest.TestCase):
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
        reg = self.client.post("/register", json={
            "master_token": "fixture", "device_name": "offline"
        }).json
        self.device_id = reg["device_id"]
        self.headers = {"Authorization": "Bearer " + reg["device_token"]}
        records = [
            _record(1, FROM - 1, 90),
            _record(2, FROM, 10),
            _record(3, TO - 1, 5),
            _record(4, TO, 50),
            _record(1, FROM, 777, source="zcode"),
        ]
        db.insert_usage_records(self.device_id, records, BASE)

    def test_clip_trend_only_changes_hour_trend_and_codex_modes(self):
        base_url = (
            f"/usage?from_ms={FROM}&to_ms={TO}&bucket=hour"
            f"&devices={self.device_id}&source=codex"
        )
        default = self.client.get(base_url, headers=self.headers).json
        clipped = self.client.get(
            base_url + "&clip_trend=1", headers=self.headers
        ).json

        self.assertEqual(set(clipped.keys()), set(default.keys()))
        self.assertEqual(clipped["overall"], default["overall"])
        self.assertEqual(clipped["overall"]["total_tokens"], 15)
        self.assertEqual(clipped["codex_modes"], default["codex_modes"])
        self.assertEqual(clipped["codex_modes"]["fast"]["total_tokens"], 15)

        self.assertEqual(len(default["trend"]), 25)
        self.assertEqual(sum(p["total_tokens"] for p in default["trend"]), 155)
        self.assertEqual(_fast_sum(default["trend"]), 155)
        self.assertEqual(len(clipped["trend"]), 25)
        self.assertEqual(sum(p["total_tokens"] for p in clipped["trend"]), 15)
        self.assertEqual(_fast_sum(clipped["trend"]), 15)
        self.assertEqual(clipped["trend"][0]["total_tokens"], 10)
        self.assertEqual(clipped["trend"][-1]["total_tokens"], 5)

        day_url = base_url.replace("bucket=hour", "bucket=day")
        self.assertEqual(
            self.client.get(day_url + "&clip_trend=1", headers=self.headers).json,
            self.client.get(day_url, headers=self.headers).json,
        )
        for to_ms in (FROM, FROM - 1):
            empty = self.client.get(
                f"/usage?from_ms={FROM}&to_ms={to_ms}&bucket=hour"
                f"&devices={self.device_id}&source=codex&clip_trend=1",
                headers=self.headers,
            ).json
            self.assertEqual(empty["trend"], [])


if __name__ == "__main__":
    unittest.main()
