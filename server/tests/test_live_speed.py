"""No production credentials or usage records are used by these tests."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
import db
import live_speed


class Realtime(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for change in (
            patch.object(db, "DATA_DIR", root),
            patch.object(db, "DB_PATH", root / "test.db"),
            patch.object(app, "MASTER_TOKEN", "fixture"),
            patch.object(live_speed, "rates", live_speed.LiveRates()),
        ):
            change.start()
            self.addCleanup(change.stop)
        db.init_db()
        self.client = app.app.test_client()
        self.devices = [self.client.post("/register", json={
            "master_token": "fixture", "device_name": name
        }).json for name in ("PC", "Laptop", "Spare")]

    def send(self, i, seq, speed=0, device=None, remove=False):
        d = self.devices[i]
        frame = {
            "models": [dict(source="codex", modelId="gpt", measured=speed,
                            estimated=0, streams=1, sessions=1, provider="PRIVATE")] if speed else [],
            "sessions": int(bool(speed)), "streams": int(bool(speed)),
            "samples": 0, "latencySum": 0, "prompt": "PRIVATE",
        }
        return self.client.post("/live/speed", json={
            "deviceId": device or d["device_id"], "seq": seq, "run": "test",
            "frame": None if remove else frame,
        }, headers={"Authorization": "Bearer " + d["device_token"]})

    def test_activity_without_tokens_and_legacy(self):
        frame = dict(models=[], sessions=1, streams=0, samples=0, latencySum=0)
        self.assertEqual(live_speed.clean(frame)["sessionKeys"], [])
        for invalid in (["raw-session-id"], ["a"*32]*2, "a"*32, [None], ["A"*32]):
            with self.assertRaises(ValueError):
                live_speed.clean(dict(frame, sessions=2, sessionKeys=invalid))
        with self.assertRaises(ValueError):
            live_speed.clean(dict(frame, streamKeys=["a"*32]))
        d = self.devices[0]["device_id"]
        with patch("live_speed.time.monotonic", return_value=100):
            live_speed.rates.update(d, dict(deviceId=d, seq=1, run="x",
                frame=dict(frame, sessionKeys=["b"*32])))
            self.assertEqual(self.send(1, 1).json["peers"][0]["frame"]["sessionKeys"], ["b"*32])
        with patch("live_speed.time.monotonic", return_value=105):
            self.assertEqual(self.send(1, 2).json["peers"], [])

    def test_rate_contributions_are_bounded_and_private(self):
        part = dict(id="a"*32, origin="b"*32, receipt="c"*32, tps=12.5, estimated=False,
                    cost=0.0001, session="private", prompt="private")
        model = dict(source="codex", modelId="gpt", measured=12.5, estimated=0,
                     streams=0, sessions=1, parts=[part])
        frame = dict(models=[model], sessions=1, streams=0, samples=0, latencySum=0,
                     cost=0.0001)
        result = live_speed.clean(frame)
        self.assertNotIn("private", str(result))
        self.assertEqual(result["models"][0]["parts"][0]["id"], "a"*32)
        self.assertEqual(result["models"][0]["parts"][0]["receipt"], "c"*32)
        for field, bad in (("receipt", "raw-id"), ("id", "raw-id"), ("origin", 123), ("tps", 30),
                           ("tps", float("nan")), ("cost", -1), ("cost", 0.1),
                           ("estimated", 0), ("estimated", True)):
            with self.subTest(field=field, bad=bad), self.assertRaises(ValueError):
                live_speed.clean(dict(frame, models=[dict(model, parts=[dict(part, **{field: bad})])]))
        # Older clients still send only totals.
        model.pop("parts")
        self.assertEqual(live_speed.clean(frame)["models"][0]["parts"], [])

    def test_model_stream_indices(self):
        model = dict(source="codex", modelId="m", measured=0, estimated=2,
                     streams=2, sessions=1, streamIndices=[0, 1])
        frame = dict(models=[model], sessions=1, streams=2, samples=0, latencySum=0,
                     streamKeys=["a"*32, "b"*32])
        self.assertEqual(live_speed.clean(frame)["models"][0]["streamIndices"], [0, 1])
        for bad in ([0, 0], [-1], [2], [True], ["raw"], None):
            with self.assertRaises(ValueError):
                live_speed.clean(dict(frame, models=[dict(model, streamIndices=bad)]))
        with self.assertRaises(ValueError):
            live_speed.clean(dict(frame, models=[model, dict(model, modelId="other")]))

    def test_identity_and_validation(self):
        self.assertEqual(self.client.post("/live/speed", json={}).status_code, 401)
        self.assertEqual(self.send(0, 1, 20, self.devices[1]["device_id"]).status_code, 400)
        for invalid in (-5, "1", True, float("nan"), float("inf")):
            self.assertEqual(self.send(0, 1, invalid).status_code, 400)
        self.assertEqual(self.send(1, 2).json["peers"], [])

    def test_replacement_no_echo_or_history(self):
        before = db.list_devices()
        for seq, speed in [(1, 85), (1, 85), (3, 100), (2, 200)]:
            self.assertEqual(self.send(0, seq, speed).json["peers"], [])
        view = self.send(1, 1, 120)
        self.assertNotIn("PRIVATE", view.text)
        self.assertEqual(len(view.json["peers"]), 1)
        self.assertEqual(view.json["peers"][0]["frame"]["models"][0]["measured"], 100)
        self.assertEqual(len(self.send(2, 1).json["peers"]), 2)
        self.assertEqual(db.list_devices(), before)
        self.send(0, 4, 0)
        self.assertEqual(self.send(1, 2).json["peers"][0]["frame"]["models"], [])
        self.send(0, 5, remove=True)
        self.assertEqual(len(self.send(1, 3).json["peers"]), 1)

    def test_delayed_frame_after_expiry_or_restart(self):
        device = self.devices[0]["device_id"]
        rates = live_speed.rates
        def update(run, seq, n):
            rates.update(device, dict(deviceId=device, run=run, seq=seq,
                frame=dict(models=[], sessions=n, streams=0, samples=0, latencySum=0)))
        with patch("live_speed.time.monotonic", return_value=100):
            update("first", 9, 1)
        with patch("live_speed.time.monotonic", return_value=105):
            self.assertEqual(rates.snapshot("peer")["peers"], [])
            update("first", 8, 3)
            self.assertEqual(rates.snapshot("peer")["peers"], [])
            update("first", 10, 2)
            update("second", 1, 4)
            update("first", 11, 9)
            self.assertEqual(rates.snapshot("peer")["peers"][0]["frame"]["sessions"], 4)
            update("second", 2, 5)
            self.assertEqual(rates.snapshot("peer")["peers"][0]["frame"]["sessions"], 5)

    def test_expiry_and_revoke(self):
        with patch("live_speed.time.monotonic", return_value=50):
            self.send(0, 1, 85)
            self.send(1, 1, 0)
        with patch("live_speed.time.monotonic", return_value=55):
            peers = self.send(2, 1).json["peers"]
            self.assertEqual([p["name"] for p in peers], ["Laptop"])
            db.revoke_device(self.devices[1]["device_id"])
            self.assertEqual(self.send(2, 2).json["peers"], [])
            self.assertEqual(self.send(1, 2).status_code, 401)

    def test_interleaved_historical_upload_is_still_idempotent(self):
        record = dict(source="codex", local_rowid=123, model_id="gpt", provider_id="openai",
                      started_at=1700000000000, input_tokens=20, output_tokens=80,
                      cache_read_input_tokens=0, cache_creation_input_tokens=0,
                      reasoning_tokens=0, computed_total_tokens=100)
        headers = {"Authorization": "Bearer " + self.devices[0]["device_token"]}
        for index in range(3):
            self.send(0, index, 85)
            result = self.client.post("/sync", json={"records": [record], "last_rowid": 123}, headers=headers)
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json["max_rowid"], 123)
            self.assertEqual(result.json["accepted"], int(index == 0))
            self.assertEqual(len(self.send(1, index, 120).json["peers"]), 1)
        conn = db.get_conn()
        try:
            totals = conn.execute("SELECT COUNT(*), SUM(computed_total_tokens) FROM usage_records").fetchone()
            self.assertEqual(tuple(totals), (1, 100))
        finally:
            conn.close()

    def test_history_independent(self):
        self.send(0, 1, 85)
        live_speed.rates = live_speed.LiveRates()
        self.assertEqual(self.send(1, 1).json["peers"], [])
        self.assertEqual(self.client.get("/health").status_code, 200)
