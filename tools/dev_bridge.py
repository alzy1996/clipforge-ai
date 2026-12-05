"""DEV ONLY: lets the browser build of the app talk to the real engine on a dev / cloud computer.

The shipped app never uses this: there the Tauri core starts the engine and pipes JSON lines
(docs/02 §3). This bridge does the same for a plain browser, so the screens can be checked and
screenshotted against real engine replies (docs/04 step 3). Standard library only.

    python tools/dev_bridge.py --data-dir D [--profiles-dir P] [--pick-video F] [--pick-folder DIR]
                               [--media-root DIR ...] [--port 8792] [--python PY]

Endpoints (127.0.0.1 only):
- ws://127.0.0.1:8792/engine   one text frame = one protocol JSON line, both ways.
    server → client: engine stdout lines, {"_bridge":"started"}, {"_bridge":"exit","code":N}
    client → server: protocol lines (to engine stdin), {"_bridge":"restart"}
    Like the Tauri core, "started" means a restart: a client that connects sends hello by itself and
    is not told "started" for the engine it found (or that its connection started), so it says hello once.
- GET  /media?path=<abs>        file bytes with HTTP Range (only under the data dir / --media-root)
- GET  /dev/pick?kind=video|folder → {"path": ...}   (the --pick-* values; no file dialog here)
- POST /dev/open {path}         → {"ok": true}      (logged only)

Deny by default: only Host 127.0.0.1 / localhost on this port, and only the vite dev / preview
origins (plus --allow-origin) from a browser. Never expose this bridge beyond the dev machine.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import mimetypes
import os
import struct
import subprocess
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
ENGINE_DIR = Path(__file__).resolve().parents[1] / "engine"


def log(msg: str) -> None:
    print(f"[dev_bridge] {msg}", file=sys.stderr, flush=True)


# --- WebSocket (RFC 6455, the small subset a browser client needs) ------------------------------
def ws_accept(key: str) -> str:
    return base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()


def ws_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    """One unmasked server frame (FIN set)."""
    n = len(payload)
    head = bytes([0x80 | opcode])
    if n < 126:
        head += bytes([n])
    elif n < 1 << 16:
        head += bytes([126]) + struct.pack(">H", n)
    else:
        head += bytes([127]) + struct.pack(">Q", n)
    return head + payload


def _unmask(data: bytes, mask: bytes) -> bytes:
    """XOR with the 4-byte mask as one big integer per payload (docs/05 §8.8): a byte loop took seconds
    for a 700 KB export.put in dev and e2e."""
    n = len(data)
    if not n:
        return b""
    key = (mask * (n // 4 + 1))[:n]
    return (int.from_bytes(data, "little") ^ int.from_bytes(key, "little")).to_bytes(n, "little")


def ws_read(rfile) -> tuple[int, bytes] | None:
    """Read one (possibly fragmented) client message → (opcode, payload); None on EOF."""
    chunks: list[bytes] = []
    first_op = None
    while True:
        h = rfile.read(2)
        if len(h) < 2:
            return None
        fin, op = h[0] & 0x80, h[0] & 0x0F
        masked, n = h[1] & 0x80, h[1] & 0x7F
        if n == 126:
            n = struct.unpack(">H", rfile.read(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", rfile.read(8))[0]
        mask = rfile.read(4) if masked else b"\0\0\0\0"
        raw = rfile.read(n)
        if len(raw) < n:
            return None
        data = _unmask(raw, mask) if masked else raw
        if op >= 0x8:                       # control frames are never fragmented
            return op, bytes(data)
        if first_op is None:
            first_op = op
        chunks.append(bytes(data))
        if fin:
            return first_op, b"".join(chunks)


class Client:
    def __init__(self, wfile) -> None:
        self.wfile = wfile
        self.lock = threading.Lock()
        self.alive = True

    def send_text(self, text: str) -> None:
        self.send(ws_frame(text.encode("utf-8")))

    def send(self, frame: bytes) -> None:
        if not self.alive:
            return
        try:
            with self.lock:
                self.wfile.write(frame)
                self.wfile.flush()
        except OSError:
            self.alive = False


# --- the engine child -----------------------------------------------------------------------------
class EngineProc:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()
        self.clients: set[Client] = set()
        self.clients_lock = threading.Lock()
        self.stderr = open(Path(args.data_dir) / "dev_bridge_engine.stderr.log", "ab")

    def broadcast(self, text: str) -> None:
        with self.clients_lock:
            clients = list(self.clients)
        for c in clients:
            c.send_text(text)

    def start(self) -> None:
        with self.lock:
            if self.proc and self.proc.poll() is None:
                return
            cmd = [self.args.python, "-m", "clipforge_engine", "--data-dir", self.args.data_dir]
            if self.args.profiles_dir:
                cmd += ["--profiles-dir", self.args.profiles_dir]
            self.proc = subprocess.Popen(cmd, cwd=ENGINE_DIR, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=self.stderr, bufsize=0)
            log(f"engine started, pid {self.proc.pid}")
            threading.Thread(target=self._pump, args=(self.proc,), daemon=True).start()
        self.broadcast(json.dumps({"_bridge": "started"}))

    def _pump(self, proc: subprocess.Popen) -> None:
        assert proc.stdout is not None
        for raw in iter(proc.stdout.readline, b""):
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            if line:
                self.broadcast(line)
        code = proc.wait()
        log(f"engine exited with {code}")
        self.broadcast(json.dumps({"_bridge": "exit", "code": code}))

    def send(self, line: str) -> None:
        with self.lock:
            p = self.proc
        if not p or p.poll() is not None or p.stdin is None:
            log("dropped a line: engine not running")
            return
        try:
            p.stdin.write(line.encode("utf-8") + b"\n")
            p.stdin.flush()
        except OSError as e:
            log(f"write to engine failed: {e}")

    def restart(self) -> None:
        with self.lock:
            p = self.proc
        if p and p.poll() is None:
            try:
                assert p.stdin is not None
                p.stdin.close()                  # stdin EOF → the engine stops within 2 s (docs/02 §3)
                p.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                p.kill()
        self.start()

    def stop(self) -> None:
        with self.lock:
            p = self.proc
        if p and p.poll() is None:
            try:
                assert p.stdin is not None
                p.stdin.close()
                p.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                p.kill()
        self.stderr.close()


# --- HTTP ---------------------------------------------------------------------------------------------
DEV_ORIGINS = ("http://localhost:5173", "http://127.0.0.1:5173",   # vite dev
               "http://localhost:4173", "http://127.0.0.1:4173")   # vite preview


def make_handler(engine: EngineProc, args: argparse.Namespace):
    roots = [Path(r).resolve() for r in [args.data_dir, *args.media_root]]
    origins = set(DEV_ORIGINS) | set(args.allow_origin)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *a) -> None:  # quiet: only errors are interesting
            pass

        def _guard(self) -> bool:
            """Deny by default: Host must be this machine (DNS-rebinding guard), and a browser
            Origin must be the app's dev server. Non-browser clients send no Origin."""
            port = self.server.server_address[1]
            host_ok = self.headers.get("Host", "") in (f"127.0.0.1:{port}", f"localhost:{port}")
            origin = self.headers.get("Origin")
            if host_ok and (origin is None or origin in origins):
                return True
            body = b'{"error": "forbidden"}'
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return False

        def _cors(self) -> None:
            origin = self.headers.get("Origin")
            if origin in origins:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")

        def _json(self, code: int, obj) -> None:
            body = json.dumps(obj).encode()
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self) -> None:
            if not self._guard():
                return
            self.send_response(204)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            if not self._guard():
                return
            u = urllib.parse.urlparse(self.path)
            q = urllib.parse.parse_qs(u.query)
            if u.path == "/engine" and self.headers.get("Upgrade", "").lower() == "websocket":
                return self._websocket()
            if u.path == "/media":
                return self._media(q.get("path", [""])[0])
            if u.path == "/dev/pick":
                kind = q.get("kind", [""])[0]
                return self._json(200, {"path": args.pick_video if kind == "video" else
                                        args.pick_folder if kind == "folder" else None})
            if u.path == "/health":
                return self._json(200, {"ok": True})
            self._json(404, {"error": "not found"})

        def do_POST(self) -> None:
            if not self._guard():
                return
            u = urllib.parse.urlparse(self.path)
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n) if n else b"{}"
            if u.path == "/dev/open":
                try:
                    log(f"open requested: {json.loads(body).get('path')}")
                except ValueError:
                    pass
                return self._json(200, {"ok": True})
            self._json(404, {"error": "not found"})

        def _media(self, raw: str) -> None:
            try:
                p = Path(raw).resolve()
            except (OSError, ValueError):
                return self._json(400, {"error": "bad path"})
            if not raw or not any(p == r or r in p.parents for r in roots):
                return self._json(403, {"error": "outside the allowed folders"})
            if not p.is_file():
                return self._json(404, {"error": "missing"})
            size = p.stat().st_size
            start, end = 0, size - 1
            rng = self.headers.get("Range")
            status = 200
            if rng and rng.startswith("bytes="):
                a, _, b = rng[6:].split(",")[0].partition("-")
                if a:
                    start, end = int(a), (int(b) if b else size - 1)
                else:  # suffix range
                    start, end = max(0, size - int(b)), size - 1
                end = min(end, size - 1)
                if start > end:
                    self.send_response(416)
                    self._cors()
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = 206
            self.send_response(status)
            self._cors()
            self.send_header("Content-Type", mimetypes.guess_type(p.name)[0] or "application/octet-stream")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(end - start + 1))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            try:
                with open(p, "rb") as f:
                    f.seek(start)
                    left = end - start + 1
                    while left > 0:
                        chunk = f.read(min(1 << 16, left))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        left -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _websocket(self) -> None:
            key = self.headers.get("Sec-WebSocket-Key", "")
            self.send_response(101, "Switching Protocols")
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", ws_accept(key))
            self.end_headers()
            self.wfile.flush()
            client = Client(self.wfile)
            log("app connected")
            engine.start()                       # no-op when running; "started" goes to earlier clients only
            with engine.clients_lock:
                engine.clients.add(client)
            try:
                while client.alive:
                    msg = ws_read(self.rfile)
                    if msg is None:
                        break
                    op, data = msg
                    if op == 0x8:                # close
                        client.send(ws_frame(data[:2], 0x8))
                        break
                    if op == 0x9:                # ping
                        client.send(ws_frame(data, 0xA))
                        continue
                    if op != 0x1:
                        continue
                    text = data.decode("utf-8", "replace").strip()
                    try:
                        obj = json.loads(text)
                    except ValueError:
                        obj = None
                    if isinstance(obj, dict) and obj.get("_bridge") == "restart":
                        engine.restart()
                        continue
                    for line in text.splitlines():
                        if line.strip():
                            engine.send(line)
            finally:
                client.alive = False
                with engine.clients_lock:
                    engine.clients.discard(client)
                log("app disconnected")
                self.close_connection = True

    return Handler


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="DEV ONLY: browser ⇄ engine bridge")
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--profiles-dir")
    ap.add_argument("--pick-video")
    ap.add_argument("--pick-folder")
    ap.add_argument("--media-root", action="append", default=[], help="extra folder /media may serve")
    ap.add_argument("--allow-origin", action="append", default=[],
                    help="extra browser origin allowed besides the vite dev/preview ones")
    ap.add_argument("--port", type=int, default=8792)
    ap.add_argument("--python", default=sys.executable, help="Python that has the engine installed")
    args = ap.parse_args(argv)
    Path(args.data_dir).mkdir(parents=True, exist_ok=True)
    engine = EngineProc(args)
    engine.start()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(engine, args))
    srv.daemon_threads = True
    log(f"listening on http://127.0.0.1:{args.port} (ws /engine, /media, /dev/pick, /dev/open)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        engine.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
