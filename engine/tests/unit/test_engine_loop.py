"""The engine as the app sees it: a child process speaking JSON lines (docs/02 §3, §7)."""

import json
import logging
import os
import subprocess
import sys
import threading
import time
import warnings

import pytest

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
            '{"v":1,"id":"c5","cmd":"clip.update","args":{}}',
            '{"v":2,"id":"c6","cmd":"hello"}',
            'this is not json',
            '{"v":1,"id":"c7","cmd":"vod.add","args":{"path":"relative.mp4"}}',
        ], 6))
        assert r["c3"]["data"]["value"] == "ar"
        assert r["c4"]["error"]["code"] == "UNKNOWN_COMMAND"
        assert r["c5"]["error"] == {"code": "NOT_IMPLEMENTED", "key": "err.not_implemented",
                                    "params": {"cmd": "clip.update", "phase": "P4"}}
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


def test_a_command_threads_first_import_does_not_wait_for_the_next_command(tmp_path):
    """Windows CI run 4: while the main thread waited on the stdin pipe, a command thread's first
    `import numpy` waited too, until the app sent another line (c7 above got no reply, system.hardware
    none in 300 s). vod.add loads the ingest stage (numpy) on its command thread; nothing else is sent."""
    p = spawn(tmp_path)
    try:
        talk(p, ['{"v":1,"id":"c1","cmd":"hello"}'], 1)
        r = talk(p, ['{"v":1,"id":"c2","cmd":"vod.add","args":{"path":"relative.mp4"}}'], 1, timeout=30)
        assert [m["id"] for m in r] == ["c2"] and r[0]["error"]["code"] == "BAD_ARGS"
    finally:
        if p.poll() is None:
            p.kill()


def test_children_get_nul_as_stdin_never_the_protocol_pipe(tmp_path):
    """A child started without an explicit stdin reads EOF at once; it neither waits on nor eats the
    app's next command (stdio.py)."""
    code = (
        "import subprocess, sys\n"
        "from clipforge_engine import core, __main__\n"
        "orig = core.Core.hello\n"
        "def hello(self, app_version=None):\n"
        "    r = subprocess.run([sys.executable, '-c', 'import sys; print(len(sys.stdin.buffer.read()))'],\n"
        "                       capture_output=True, timeout=20)\n"
        "    return {**orig(self, app_version), 'child_read': r.stdout.decode().strip()}\n"
        "core.Core.hello = hello\n"
        "sys.exit(__main__.main(['--data-dir', sys.argv[1]]))\n"
    )
    p = spawn(tmp_path, code)
    try:
        r = by_id(talk(p, ['{"v":1,"id":"c1","cmd":"hello"}',
                           '{"v":1,"id":"c2","cmd":"settings.get","args":{"key":"ui.lang"}}'], 2, timeout=40))
        assert r["c1"]["data"]["child_read"] == "0"
        assert r["c2"]["ok"]
    finally:
        if p.poll() is None:
            p.kill()


WIN_STDIN_CHILD = r"""
import ctypes, os, sys, threading, time
from ctypes import wintypes
sys.path.insert(0, sys.argv[1])
from clipforge_engine.stdio import STD_INPUT_HANDLE, detach_stdin
fd = detach_stdin() if sys.argv[2] == "detached" else 0
k32 = ctypes.WinDLL("kernel32", use_last_error=True)
k32.GetStdHandle.argtypes, k32.GetStdHandle.restype = [wintypes.DWORD], wintypes.HANDLE
k32.GetFileType.argtypes, k32.GetFileType.restype = [wintypes.HANDLE], wintypes.DWORD
took = []
def query():
    time.sleep(0.5)  # the main thread is waiting in its read by now
    t0 = time.monotonic()
    kind = k32.GetFileType(k32.GetStdHandle(STD_INPUT_HANDLE))
    took.append((time.monotonic() - t0, kind))
t = threading.Thread(target=query)
t.start()
line = os.read(fd, 64)
t.join(10)
print(f"{took[0][0]:.3f} {took[0][1]} {line.decode().strip()}", flush=True)
"""


@pytest.mark.skipif(sys.platform != "win32", reason="Windows pipe behaviour")
def test_std_input_queries_do_not_wait_for_the_protocol_read():
    """The run-4 mechanism, measured: GetFileType(standard input) from a second thread while the main
    thread waits in a read of the stdin pipe. Detached (stdio.py) it answers at once (NUL, a character
    device) and the protocol still arrives on the private copy."""
    def run(mode: str) -> tuple[float, int, str]:
        p = subprocess.Popen([sys.executable, "-I", "-c", WIN_STDIN_CHILD, str(ENGINE_DIR), mode],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        time.sleep(3.0)
        out, err = p.communicate(b"line\n", timeout=30)
        assert p.returncode == 0, err.decode("utf-8", "replace")
        took, kind, line = out.decode().split(" ", 2)
        return float(took), int(kind), line.strip()

    took, kind, line = run("detached")
    assert (kind, line) == (2, "line") and took < 1.0, (took, kind, line)  # FILE_TYPE_CHAR
    plain, plain_kind, _ = run("plain")
    if plain < 2.0:  # what the fix is for; a note if Windows ever stops doing it, not a failure
        warnings.warn(f"GetFileType on the stdin pipe answered in {plain:.2f} s during a pending read "
                      f"(type {plain_kind}); docs/02 §3 expects it to wait for the read")


def test_a_stuck_command_logs_every_thread_stack_once(caplog):
    from clipforge_engine import engine as E
    from clipforge_engine import protocol

    class IdleCore:
        def heartbeat(self):
            return {}

    gate = threading.Event()
    fd = os.open(os.devnull, os.O_WRONLY)
    eng = E.Engine(IdleCore(), protocol.Writer(fd))
    try:
        eng.handlers["test.stuck"] = lambda a: gate.wait(30) and {}
        eng.greeted = True
        eng.dispatch({"cmd": "test.stuck", "id": "s1", "args": {}})
        deadline = time.monotonic() + 5
        while not eng._running and time.monotonic() < deadline:
            time.sleep(0.01)
        assert eng.report_slow() == []  # just started
        later = time.monotonic() + E.SLOW_COMMAND_S + 1
        with caplog.at_level(logging.WARNING, logger="clipforge.engine"):
            assert eng.report_slow(later) == ["test.stuck"]
            assert eng.report_slow(later + 60) == []  # once per command
        assert "command test.stuck (id s1) still running" in caplog.text
        assert "gate.wait(30)" in caplog.text  # the stuck thread's own frame
    finally:
        gate.set()
        eng.stopping.set()
        os.close(fd)
