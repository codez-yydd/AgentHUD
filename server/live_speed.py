"""Ephemeral output rates. Never insert samples into the historical sync tables."""
import asyncio
import json
import math
import re
import threading
import time

import db
from auth import hash_token

MAX_BYTES = 64 * 1024
ACTIVE_TTL = 4
IDLE_TTL = 15


def number(value, maximum=1e9):
    if type(value) not in (int, float) or not 0 <= value <= maximum or not math.isfinite(value):
        raise ValueError("invalid number")
    return value


def count(value):
    if type(value) is not int:
        raise ValueError("invalid count")
    return number(value, 1_000_000)


def activity_keys(frame, field, total):
    keys = frame.get(field, [])
    if not isinstance(keys, list) or len(keys) > min(512, total):
        raise ValueError("invalid activity count")
    if any(not isinstance(k, str) or not re.fullmatch("[0-9a-f]{32}", k) for k in keys):
        raise ValueError("invalid activity digest")
    if len(set(keys)) != len(keys):
        raise ValueError("duplicate activity digest")
    return keys


def rate_parts(model, measured, estimated):
    # Optional in v1. Never forward raw ids, event times or extra fields.
    parts = model.get("parts", [])
    if not isinstance(parts, list):
        raise ValueError("invalid rate parts")
    if not parts:
        return []
    clean_parts = []
    totals = [0.0, 0.0]
    for part in parts:
        if not isinstance(part, dict) or type(part.get("estimated")) is not bool:
            raise ValueError("invalid rate contribution")
        value = number(part.get("tps"))
        if value <= 0:
            raise ValueError("empty rate contribution")
        cost = part.get("cost")
        item = dict(tps=value, estimated=part["estimated"],
                    cost=number(cost) if cost is not None else None)
        for field in ("id", "origin", "receipt"):
            if field in part:
                key = part[field]
                if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{32}", key):
                    raise ValueError("invalid request digest")
                item[field] = key
        totals[int(item["estimated"])] += value
        clean_parts.append(item)
    if not all(math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-12)
               for a, b in zip(totals, (measured, estimated))):
        raise ValueError("rate breakdown differs from model totals")
    return clean_parts


def clean(frame):
    if not isinstance(frame, dict) or not isinstance(frame.get("models"), list) or len(frame["models"]) > 64:
        raise ValueError("invalid models")
    sessions, streams = count(frame.get("sessions")), count(frame.get("streams"))
    stream_keys = activity_keys(frame, "streamKeys", streams)
    assigned = set()
    models = []
    seen = set()
    for m in frame["models"]:
        if not isinstance(m, dict):
            raise ValueError("invalid model")
        key = (m.get("source"), m.get("modelId"))
        if any(not isinstance(s, str) or not s.strip() or len(s.encode()) > 256 for s in key):
            raise ValueError("invalid model name")
        if key in seen:
            raise ValueError("duplicate model")
        seen.add(key)
        indices = m.get("streamIndices", [])
        if not isinstance(indices, list) or len(indices) > count(m.get("streams")):
            raise ValueError("invalid model stream count")
        for i in indices:
            if type(i) is not int or not 0 <= i < len(stream_keys) or i in assigned:
                raise ValueError("invalid model stream index")
            assigned.add(i)
        measured, estimated = number(m.get("measured")), number(m.get("estimated"))
        models.append(dict(source=key[0], modelId=key[1], streamIndices=indices,
                           parts=rate_parts(m, measured, estimated),
                           measured=measured, estimated=estimated,
                           streams=count(m.get("streams")), sessions=count(m.get("sessions"))))
    if models and all(m["parts"] for m in models) and frame.get("cost") is not None:
        costs = [p["cost"] for m in models for p in m["parts"]]
        if None in costs or not math.isclose(sum(costs), number(frame["cost"]),
                                              rel_tol=1e-9, abs_tol=1e-12):
            raise ValueError("rate cost differs from frame total")
    return dict(models=models, sessions=sessions, streams=streams,
                sessionKeys=activity_keys(frame, "sessionKeys", sessions),
                streamKeys=stream_keys,
                samples=count(frame.get("samples")), latencySum=number(frame.get("latencySum"), 1e12),
                latencyMin=number(frame["latencyMin"]) if frame.get("latencyMin") is not None else None,
                cost=number(frame["cost"]) if frame.get("cost") is not None else None)


class LiveRates:
    def __init__(self):
        self.entries = {}
        # Retain sequence watermarks only, never expired model data. A delayed
        # upload must not replace a newer process or revive a stale snapshot.
        self.watermarks = {}
        self.lock = threading.Lock()

    def update(self, device, data):
        if not isinstance(data, dict) or data.get("deviceId") != device:
            raise ValueError("device mismatch")
        seq = count_sequence(data.get("seq"))
        run = data.get("run")
        if not isinstance(run, str) or not 1 <= len(run) <= 64:
            raise ValueError("invalid run")
        frame = clean(data["frame"]) if data.get("frame") is not None else None
        with self.lock:
            now = time.monotonic()
            previous = self.watermarks.get(device)
            retired = ()
            if previous and previous[2] > now:
                active, last, _, retired = previous
                if run in retired or (run == active and seq <= last):
                    return
                if run != active:
                    retired = (*retired[-7:], active)
            self.watermarks[device] = (run, seq, now + 60, retired)
            ttl = ACTIVE_TTL if frame and (frame["models"] or frame["sessions"] or frame["streams"]) else IDLE_TTL
            self.entries[device] = (run, seq, now + ttl, frame)

    def snapshot(self, device):
        # Device names and revocations come from the authenticated registry.
        # Avoid /devices' historical record counts on this hot path.
        conn = db.get_conn()
        try:
            names = dict(conn.execute("SELECT device_id, device_name FROM devices").fetchall())
        finally:
            conn.close()
        with self.lock:
            now = time.monotonic()
            peers = []
            for key, (_, _, until, _) in list(self.watermarks.items()):
                if until <= now or key not in names:
                    del self.watermarks[key]
            for key, (_, _, expires, frame) in list(self.entries.items()):
                if expires <= now or key not in names:
                    del self.entries[key]
                elif key != device and frame is not None:
                    peers.append(dict(id=key, name=names[key][:96], frame=frame,
                                      ttlMs=int((expires - now)*1000)))
            return dict(version=1, deviceId=device, websocket=False, peers=peers)


def count_sequence(value):
    if type(value) is not int or not 0 <= value <= 2**63-1:
        raise ValueError("invalid sequence")
    return value


rates = LiveRates()


async def _session(scope, receive, send):
    """Authenticate before the upgrade. WebSockets never occupy Flask workers."""
    if (await receive())["type"] != "websocket.connect":
        return
    headers = [v for k, v in scope["headers"] if k.lower() == b"authorization"]
    if (scope["path"] != "/live/speed/ws" or len(headers) != 1
            or not headers[0].startswith(b"Bearer ")):
        await send({"type": "websocket.close", "code": 1008})
        return
    token_hash = hash_token(headers[0][7:].strip().decode("latin-1"))
    loop = asyncio.get_running_loop()
    device = await loop.run_in_executor(None, db.find_device_by_token_hash, token_hash)
    if not device:
        await send({"type": "websocket.close", "code": 1008})
        return
    await send({"type": "websocket.accept"})
    next_send = time.monotonic()
    deadline = next_send + IDLE_TTL
    try:
        while time.monotonic() < deadline:
            if time.monotonic() >= next_send:
                if await loop.run_in_executor(None, db.find_device_by_token_hash, token_hash) != device:
                    break
                payload = await loop.run_in_executor(None, rates.snapshot, device)
                payload["websocket"] = True
                await asyncio.wait_for(send({
                    "type": "websocket.send", "text": json.dumps(payload, ensure_ascii=False)
                }), 2)
                next_send = time.monotonic() + .5
            try:
                event = await asyncio.wait_for(receive(), max(.001, next_send - time.monotonic()))
            except asyncio.TimeoutError:
                continue
            if event["type"] == "websocket.disconnect":
                return
            raw = event.get("text")
            if raw is None:
                raw = event.get("bytes")
            rates.update(device, json.loads(raw))
            deadline = time.monotonic() + IDLE_TTL
    except (ValueError, TypeError, RecursionError):
        await send({"type": "websocket.close", "code": 1008})
        return
    except (OSError, asyncio.TimeoutError):
        return
    await send({"type": "websocket.close", "code": 1000})


def shared_server(wsgi_app, host, port):
    """Build a single listener. Import the ASGI stack only when starting it."""
    from a2wsgi import WSGIMiddleware
    from hypercorn.asyncio import serve
    from hypercorn.config import Config

    def http(environ, start_response):
        environ["agenthud.websocket"] = True
        # ASGI supplies the end-of-body marker even for chunked uploads.
        if not environ.get("CONTENT_LENGTH"):
            environ["wsgi.input_terminated"] = True
        return wsgi_app(environ, start_response)

    flask_http = WSGIMiddleware(http, workers=16)

    async def dispatch(scope, receive, send):
        if scope["type"] == "websocket":
            await _session(scope, receive, send)
        else:
            await flask_http(scope, receive, send)

    config = Config()
    config.bind = [f"{host}:{port}"]
    config.read_timeout = 60
    config.websocket_max_message_size = MAX_BYTES
    return serve(dispatch, config)
