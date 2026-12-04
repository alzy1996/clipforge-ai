"""Child processes (ffmpeg, ffprobe, workers) with cancel support (docs/02 §3).

- Args are always a list, never a shell string.
- On Windows children start with CREATE_NO_WINDOW; they inherit the app's Job Object,
  so they die with the app. stdin EOF on the engine also stops them (stop_all).
- Cancel = set the token + terminate the current children → the stage raises Cancelled.
"""

from __future__ import annotations

import subprocess
import sys
import threading
from typing import Sequence

from . import log
from .errors import Cancelled

_log = log.get("procs")
CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0


class CancelToken:
    def __init__(self) -> None:
        self._ev = threading.Event()
        self._lock = threading.Lock()
        self._procs: set[subprocess.Popen] = set()

    @property
    def cancelled(self) -> bool:
        return self._ev.is_set()

    def check(self) -> None:
        if self._ev.is_set():
            raise Cancelled()

    def cancel(self) -> None:
        self._ev.set()
        self.terminate_children()

    def sleep(self, seconds: float) -> None:
        """Wait up to `seconds`; raises Cancelled at once when the token is cancelled."""
        self._ev.wait(seconds)
        self.check()

    def popen(self, args: Sequence[str], **kw) -> subprocess.Popen:
        self.check()
        kw.setdefault("stdin", subprocess.DEVNULL)
        if CREATE_NO_WINDOW:
            kw["creationflags"] = kw.get("creationflags", 0) | CREATE_NO_WINDOW
        p = subprocess.Popen(list(args), **kw)
        with self._lock:
            self._procs.add(p)
        if self._ev.is_set():  # cancelled while starting
            self._kill(p)
            raise Cancelled()
        return p

    def release(self, p: subprocess.Popen) -> None:
        with self._lock:
            self._procs.discard(p)

    def run(self, args: Sequence[str], timeout: float | None = None, **kw) -> subprocess.CompletedProcess:
        """Run to completion, capturing stdout/stderr. Cancel-aware."""
        kw.setdefault("stdout", subprocess.PIPE)
        kw.setdefault("stderr", subprocess.PIPE)
        p = self.popen(args, **kw)
        try:
            out, err = p.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            self._kill(p)
            try:
                p.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                # Still not gone after the kill (stuck in a driver call), or a grandchild holds the
                # pipes: stop waiting so the caller gets its timeout, not a hang.
                _log.warning("child %s still running after kill; no longer waiting", p.pid)
            raise
        finally:
            self.release(p)
        if self._ev.is_set():
            raise Cancelled()
        return subprocess.CompletedProcess(p.args, p.returncode, out, err)

    def terminate_children(self, wait_s: float = 5.0) -> None:
        with self._lock:
            procs = list(self._procs)
        for p in procs:
            self._kill(p, wait_s)

    @staticmethod
    def _kill(p: subprocess.Popen, wait_s: float = 5.0) -> None:
        if p.poll() is not None:
            return
        try:
            p.terminate()
            p.wait(timeout=wait_s)
        except subprocess.TimeoutExpired:
            p.kill()
            try:
                p.wait(timeout=2)
            except subprocess.TimeoutExpired:
                _log.warning("child %s did not exit after kill", p.pid)
        except OSError:
            pass
