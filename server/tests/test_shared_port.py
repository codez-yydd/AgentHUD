"""Exercise the real shared HTTP and WebSocket listener with temporary credentials."""
import http.client
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest


@unittest.skipUnless(importlib.util.find_spec("hypercorn") and importlib.util.find_spec("a2wsgi"),
                     "HTTP-only installation")
class SharedPort(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        Path(tmp.name, "master.token").write_text("test-only")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        server = subprocess.Popen(
            [sys.executable, "-B", "app.py"], cwd=Path(__file__).resolve().parents[1],
            env=dict(os.environ, HOST="127.0.0.1", PORT=str(self.port), DATA_DIR=tmp.name),
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        self.addCleanup(server.communicate, timeout=10)
        self.addCleanup(server.terminate)
        for _ in range(100):
            if server.poll() is not None:
                self.fail(server.stderr.read().decode(errors="replace"))
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=.2):
                    return
            except OSError:
                time.sleep(.05)
        self.fail("server did not start")

    def post(self, path, data, token=""):
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            client.request("POST", path, json.dumps(data), {
                "Content-Type": "application/json", "Authorization": "Bearer " + token,
            })
            response = client.getresponse()
            self.assertEqual(response.status, 200)
            return json.loads(response.read())
        finally:
            client.close()

    def websocket(self, token):
        from wsproto import WSConnection, ConnectionType
        from wsproto.events import Request
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        self.addCleanup(sock.close)
        ws = WSConnection(ConnectionType.CLIENT)
        sock.sendall(ws.send(Request(
            host=f"127.0.0.1:{self.port}", target="/live/speed/ws",
            extra_headers=[(b"authorization", b"Bearer " + token.encode())],
        )))

        def events():
            while True:
                data = sock.recv(65536)
                if not data:
                    return
                ws.receive_data(data)
                yield from ws.events()

        return sock, ws, events()

    def test_upgrade_auth_live_and_history_on_one_port(self):
        from wsproto.events import AcceptConnection, RejectConnection, TextMessage
        a, b = [self.post("/register", {"master_token": "test-only", "device_name": name})
                for name in ("Desktop", "Laptop")]
        _, _, invalid = self.websocket("wrong")
        self.assertIsInstance(next(invalid), RejectConnection)
        sock, ws, events = self.websocket(a["device_token"])
        self.assertIsInstance(next(events), AcceptConnection)
        frame = dict(models=[], sessions=1, sessionKeys=["a"*32], streams=0, samples=0, latencySum=0)
        update = dict(deviceId=a["device_id"], run="test", seq=1, frame=frame)
        sock.sendall(ws.send(TextMessage(data=json.dumps(update))))
        record = dict(source="codex", local_rowid=7, model_id="gpt", provider_id="openai",
                      started_at=1700000000000, input_tokens=20, output_tokens=80,
                      cache_read_input_tokens=0, cache_creation_input_tokens=0,
                      reasoning_tokens=0, computed_total_tokens=100)
        for accepted in (1, 0):
            result = self.post("/sync", {"records": [record], "last_rowid": 7}, b["device_token"])
            self.assertEqual((result["accepted"], result["max_rowid"]), (accepted, 7))
        for seq in range(1, 21):
            model = dict(source="codex", modelId="gpt", measured=11, estimated=0,
                         streams=1, sessions=1, streamIndices=[0],
                         parts=[dict(id="c"*32, tps=11, estimated=False, cost=0.00011)])
            other = dict(update, deviceId=b["device_id"], seq=seq,
                         frame=dict(frame, models=[model], streams=1, streamKeys=["b"*32], cost=0.00011))
            result = self.post("/live/speed", other, b["device_token"])
            self.assertTrue(result["websocket"])
            if result["peers"]:
                break
            time.sleep(.05)
        self.assertEqual([p["id"] for p in result["peers"]], [a["device_id"]])
        for _ in range(8):
            event = next(events)
            self.assertIsInstance(event, TextMessage)
            peers = json.loads(event.data)["peers"]
            if peers:
                break
        self.assertEqual([p["id"] for p in peers], [b["device_id"]])
        self.assertEqual(peers[0]["frame"]["sessionKeys"], ["a"*32])
        self.assertEqual(peers[0]["frame"]["models"][0]["streamIndices"], [0])
        self.assertEqual(peers[0]["frame"]["models"][0]["parts"], model["parts"])
        self.assertEqual(peers[0]["frame"]["streamKeys"], ["b"*32])
        self.assertEqual(result["peers"][0]["frame"]["sessionKeys"], ["a"*32])
