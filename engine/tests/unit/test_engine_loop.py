"""The engine as the app sees it: a child process speaking JSON lines (docs/02 §3, §7)."""

import json
import subprocess
import sys
import time

ENGINE_DIR = __import__("pathlib").Path(__file__).resolve().parents[2]


def spawn(tmp_path, code: str | None = None):
    args = [sys.executable, "-m", "clipforge_engine", "--data-dir", str(tmp_path / "data")]
    if code:  # run main() after a patch, to prove stray prints never reach the protocol
        args = [sys.executable, "-c", code, str(tmp_path / "data")]
    return subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            cwd=ENGINE_DIR)


def talk(p, lines: list[str], expect: int, timeout: float = 20) -> list[dict]:
    for ln in lines:
        p.stdin.write(ln.encode("utf-8") + b"\n")
    p.stdin.flush()
    out, t0 = [], time.monotonic()
    while len(out) < expect and time.monotonic() - t0 < timeout:
        raw = p.stdout.readline()
        if not raw:
            break
        msg = json.loads(raw)          # every stdout line must be strict JSON
        assert msg["v"] == 1
        if "event" in msg:
            continue
        out.append(msg)
    return out


def by_id(msgs):
    return {m["id"]: m for m in msgs}


def test_handshake_commands_and_errors(tmp_path):
    p = spawn(tmp_path)
    try:
        r = talk(p, ['{"v":1,"id":"c0","cmd":"settings.get","args":{"key":"x"}}'], 1)
        assert r[0]["error"]["code"] == "HELLO_REQUIRED"
        r = by_id(talk(p, [
            '{"v":1,"id":"c1","cmd":"hello","args":{"app_version":"0.0.1"}}',
            '{"v":1,"id":"c2","cmd":"settings.set","args":{"key":"ui.lang","value":"ar"}}',
        ], 2))
        assert r["c1"]["ok"] and r["c1"]["data"]["protocol"] == 1 and r["c1"]["data"]["pid"] == p.pid
        assert r["c2"]["data"] == {"key": "ui.lang", "value": "ar"}
        r = by_id(talk(p, [
            '{"v":1,"id":"c3","cmd":"settings.get","args":{"key":"ui.lang"}}',
            '{"v":1,"id":"c4","cmd":"no.such.cmd"}',
            '{"v":1,"id":"c5","cmd":"export.start","args":{}}',
            '{"v":2,"id":"c6","cmd":"hello"}',
            'this is not json',
            '{"v":1,"id":"c7","cmd":"vod.add","args":{"path":"relative.mp4"}}',
        ], 6))
        assert r["c3"]["data"]["value"] == "ar"
        assert r["c4"]["error"]["code"] == "UNKNOWN_COMMAND"
        assert r["c5"]["error"] == {"code": "NOT_IMPLEMENTED", "key": "err.not_implemented",
                                    "params": {"cmd": "export.start", "phase": "P4"}}
        assert r["c6"]["error"]["code"] == "PROTOCOL_MISMATCH"
        assert r[None]["error"]["code"] == "BAD_JSON"
        assert r["c7"]["error"]["code"] == "BAD_ARGS"
        r = talk(p, ['{"v":1,"id":"c8","cmd":"shutdown"}'], 1)
        assert r[0]["data"] == {"stopping": True}
        assert p.wait(timeout=5) == 0
    finally:
        if p.poll() is None:
            p.kill()


def test_stdin_eof_stops_engine_within_2s(tmp_path):
    p = spawn(tmp_path)
    try:
        talk(p, ['{"v":1,"id":"c1","cmd":"hello"}'], 1)
        t0 = time.monotonic()
        p.stdin.close()
        p.wait(timeout=5)
        assert time.monotonic() - t0 < 2.0
        assert p.returncode == 0
    finally:
        if p.poll() is None:
            p.kill()


def test_stray_prints_go_to_stderr_not_protocol(tmp_path):
    code = (
        "import os, sys\n"
        "from clipforge_engine import core, __main__\n"
        "orig = core.Core.hello\n"
        "def noisy(self, app_version=None):\n"
        "    print('STRAY print from a library')\n"
        "    os.write(1, b'STRAY raw write to fd 1\\n')\n"
        "    return orig(self, app_version)\n"
        "core.Core.hello = noisy\n"
        "sys.exit(__main__.main(['--data-dir', sys.argv[1]]))\n"
    )
    p = spawn(tmp_path, code)
    try:
        r = talk(p, ['{"v":1,"id":"c1","cmd":"hello"}'], 1)
        assert r[0]["ok"]
        p.stdin.close()
        rest_out = p.stdout.read()
        err = p.stderr.read().decode("utf-8", "replace")
        p.wait(timeout=5)
        assert b"STRAY" not in rest_out
        assert "STRAY print from a library" in err and "STRAY raw write to fd 1" in err
    finally:
        if p.poll() is None:
            p.kill()
