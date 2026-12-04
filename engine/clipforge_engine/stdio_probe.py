"""Which call waits on the standard input pipe while the main thread reads it (docs/02 decision log, §3).

Windows CI run 4: while the engine's main thread waited in a read of its stdin pipe, the first commands to
load numpy on their thread never answered. stdio.py fixed that (run 7), but run 7 also showed that
`GetFileType` on the pipe does not wait. This measures the candidates (run 11: `PeekNamedPipe`, `fstat(0)`
and numpy's first import wait in "plain" mode, none of them in "detached"):

    python -m clipforge_engine.stdio_probe plain|detached <probe>

with a pipe as stdin. The probe runs on a second thread PROBE_DELAY_S after start, while the main thread
waits in a read of fd 0 ("plain": the engine before stdio.py) or of the private copy that
stdio.detach_stdin returns ("detached": the engine now). The parent writes one line a few seconds later.
One JSON line goes to stdout: {"mode", "probe", "line", "read_s", "probe_s", "waited", "result"}, where
`waited` = the probe returned only after the read did. Windows only (the probes are Windows calls).
tools/win/smoke_bundle.py prints both modes; tests/unit/test_engine_loop.py checks that "detached" never
waits.
"""

from __future__ import annotations

import ctypes
import importlib
import json
import os
import sys
import threading
import time
from typing import Callable

from .stdio import STD_INPUT_HANDLE, detach_stdin

#: The probe starts this long after the main thread's read, so that read is already waiting.
PROBE_DELAY_S = 0.5
#: The probes, in the order the smoke test prints them.
PROBES = ("GetFileType", "PeekNamedPipe", "fstat(0)", "import numpy")


def probes() -> dict[str, Callable[[], str]]:
    """Probe name → a call that returns a short result. Every DLL and function it needs is loaded here,
    before the read starts, so a probe never waits for the DLL loader instead of the pipe."""
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.GetStdHandle.argtypes, k32.GetStdHandle.restype = [wintypes.DWORD], wintypes.HANDLE
    k32.GetFileType.argtypes, k32.GetFileType.restype = [wintypes.HANDLE], wintypes.DWORD
    k32.PeekNamedPipe.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, wintypes.LPDWORD,
                                  wintypes.LPDWORD, wintypes.LPDWORD]
    k32.PeekNamedPipe.restype = wintypes.BOOL
    ucrt = ctypes.CDLL("ucrtbase")  # the C runtime Python and most DLLs share
    stat_buf = ctypes.create_string_buffer(256)  # larger than struct _stat64

    def get_file_type() -> str:
        return f"type {k32.GetFileType(k32.GetStdHandle(STD_INPUT_HANDLE))}"

    def peek_named_pipe() -> str:
        avail = wintypes.DWORD(0)
        ok = k32.PeekNamedPipe(k32.GetStdHandle(STD_INPUT_HANDLE), None, 0, None, ctypes.byref(avail), None)
        return f"ok, {avail.value} bytes waiting" if ok else f"error {ctypes.get_last_error()}"

    def fstat_fd0() -> str:  # the C runtime's fstat fills st_size of a pipe with PeekNamedPipe
        return f"returned {ucrt._fstat64(0, stat_buf)}"

    def import_numpy() -> str:
        return "numpy " + importlib.import_module("numpy").__version__

    calls = {"GetFileType": get_file_type, "PeekNamedPipe": peek_named_pipe, "fstat(0)": fstat_fd0,
             "import numpy": import_numpy}
    assert tuple(calls) == PROBES
    return calls


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 2 or argv[0] not in ("plain", "detached") or argv[1] not in PROBES:
        print(f"usage: python -m clipforge_engine.stdio_probe plain|detached {'|'.join(PROBES)}", file=sys.stderr)
        return 2
    mode, name = argv
    if sys.platform != "win32":
        print(json.dumps({"mode": mode, "probe": name, "error": "Windows only"}), flush=True)
        return 2
    fd = detach_stdin() if mode == "detached" else 0
    call = probes()[name]
    done: dict = {}

    def run() -> None:
        time.sleep(PROBE_DELAY_S)
        t0 = time.monotonic()
        try:
            done["result"] = call()
        except Exception as e:  # noqa: BLE001 — a measurement: the failure is the result
            done["result"] = f"{type(e).__name__}: {e}"
        done["end"] = time.monotonic()
        done["s"] = done["end"] - t0

    start = time.monotonic()
    th = threading.Thread(target=run, name=f"probe {name}", daemon=True)
    th.start()
    line = b""
    while not line.endswith(b"\n"):
        chunk = os.read(fd, 64)
        if not chunk:
            break
        line += chunk
    read_end = time.monotonic()
    th.join(30)
    out = {"mode": mode, "probe": name, "line": line.decode("utf-8", "replace").strip(),
           "read_s": round(read_end - start, 2)}
    if "end" in done:
        out.update(probe_s=round(done["s"], 2), waited=done["end"] >= read_end, result=done["result"])
    else:
        out.update(probe_s=None, waited=True, result="still running 30 s after the read returned")
    print(json.dumps(out), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
