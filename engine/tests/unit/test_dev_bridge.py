"""tools/dev_bridge.py (DEV ONLY): WebSocket framing, the deny-by-default guard and one real
round trip with the engine (hello → restart → hello), plus /media byte ranges."""

from __future__ import annotations

import argparse
import base64
import http.client
import importlib.util
import io
import json
import os
import socket
import struct
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
_spec = importlib.util.spec_from_file_location("dev_bridge", ROOT / "tools" / "dev_bridge.py")
db = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(db)

MASK = b"\x11\x22\x33\x44"


def client_frame(payload: bytes, opcode: int = 0x1, fin: bool = True) -> bytes:
    """A masked client → server frame, as a browser sends it."""
    n = len(payload)
    head = bytes([(0x80 if fin else 0) | opcode])
    if n < 126:
        head += bytes([0x80 | n])
    elif n < 1 << 16:
        head += bytes([0x80 | 126]) + struct.pack(">H", n)
    else:
        head += bytes([0x80 | 127]) + struct.pack(">Q", n)
    return head + MASK + bytes(b ^ MASK[i % 4] for i, b in enumerate(payload))


def test_accept_matches_rfc6455_sample():
    assert db.ws_accept("dGhlIHNhbXBsZSBub25jZQ==") == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="


@pytest.mark.parametrize("n", [0, 5, 125, 126, 300, 65535, 70000])
def test_server_frame_round_trip(n):
    payload = os.urandom(n)
    assert db.ws_read(io.BytesIO(db.ws_frame(payload))) == (0x1, payload)


def test_reads_masked_fragmented_message():
    raw = client_frame(b"hello ", fin=False) + client_frame(b"x" * 300, opcode=0x0)
    assert db.ws_read(io.BytesIO(raw)) == (0x1, b"hello " + b"x" * 300)


def test_truncated_frame_is_eof():
    assert db.ws_read(io.BytesIO(client_frame(b"abcdef")[:-2])) is None
    assert db.ws_read(io.BytesIO(b"")) is None


# --- end to end ------------------------------------------------------------------------------------
@pytest.fixture
def bridge(tmp_path):
    data, media = tmp_path / "data", tmp_path / "media"
    data.mkdir()
    media.mkdir()
    args = argparse.Namespace(data_dir=str(data), profiles_dir=None, pick_video=str(media / "v.mp4"),
                              pick_folder=str(media), media_root=[str(media)], allow_origin=[],
                              port=0, python=sys.executable)
    engine = db.EngineProc(args)
    engine.start()
    srv = ThreadingHTTPServer(("127.0.0.1", 0), db.make_handler(engine, args))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv.server_address[1], media
    srv.shutdown()
    srv.server_close()
    engine.stop()


def http_get(port, path, headers=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    c.request("GET", path, headers=headers or {})
    r = c.getresponse()
    body = r.read()
    c.close()
    return r, body


class WsClient:
    def __init__(self, port: int) -> None:
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=30)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET /engine HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
                           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                           "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        self.r = self.sock.makefile("rb")
        status = self.r.readline().decode()
        headers = {}
        while (line := self.r.readline().decode().strip()):
            k, _, v = line.partition(":")
            headers[k.strip().lower()] = v.strip()
        assert " 101 " in status
        assert headers["sec-websocket-accept"] == db.ws_accept(key)

    def send(self, obj) -> None:
        self.sock.sendall(client_frame(json.dumps(obj).encode()))

    def until(self, pred, limit=200):
        for _ in range(limit):
            msg = db.ws_read(self.r)
            assert msg is not None, "socket closed"
            obj = json.loads(msg[1])
            if pred(obj):
                return obj
        raise AssertionError("message not seen")

    def close(self) -> None:
        self.sock.sendall(client_frame(b"\x03\xe8", opcode=0x8))
        self.sock.close()


def test_round_trip_restart_and_media(bridge):
    port, media = bridge
    ws = WsClient(port)
    # Like the Tauri core: no "started" for the engine this connection found, so the app says hello once.
    ws.send({"v": 1, "id": "t1", "cmd": "hello", "args": {"app_version": "test"}})
    first = ws.until(lambda m: m.get("id") == "t1" or "_bridge" in m)
    assert first.get("id") == "t1" and first["ok"] is True, first

    ws.send({"_bridge": "restart"})
    assert ws.until(lambda m: m.get("_bridge") == "exit")["code"] == 0
    ws.until(lambda m: m.get("_bridge") == "started")
    ws.send({"v": 1, "id": "t2", "cmd": "hello", "args": {}})
    assert ws.until(lambda m: m.get("id") == "t2")["ok"] is True
    ws.close()

    blob = bytes(range(256)) * 4
    f = media / "a.bin"
    f.write_bytes(blob)
    q = "/media?path=" + str(f)
    r, body = http_get(port, q, {"Range": "bytes=10-19"})
    assert (r.status, body, r.getheader("Content-Range")) == (206, blob[10:20], f"bytes 10-19/{len(blob)}")
    r, body = http_get(port, q, {"Range": "bytes=-4"})
    assert (r.status, body) == (206, blob[-4:])
    r, body = http_get(port, q)
    assert (r.status, body) == (200, blob)
    r, _ = http_get(port, q, {"Range": f"bytes={len(blob)}-"})
    assert r.status == 416
    r, _ = http_get(port, "/media?path=" + str(ROOT / "README.md"))
    assert r.status == 403                                     # outside the allowed folders
    r, body = http_get(port, "/dev/pick?kind=folder")
    assert json.loads(body) == {"path": str(media)}


def test_guard_denies_other_hosts_and_origins(bridge):
    port, _ = bridge
    r, _ = http_get(port, "/health", {"Host": f"evil.example:{port}"})
    assert r.status == 403                                     # DNS-rebinding guard
    r, _ = http_get(port, "/health", {"Origin": "https://evil.example"})
    assert r.status == 403
    r, _ = http_get(port, "/health", {"Origin": "http://localhost:5173"})
    assert (r.status, r.getheader("Access-Control-Allow-Origin")) == (200, "http://localhost:5173")
    r, _ = http_get(port, "/health")
    assert (r.status, r.getheader("Access-Control-Allow-Origin")) == (200, None)
