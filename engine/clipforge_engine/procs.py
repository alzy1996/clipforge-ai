"""Child processes (ffmpeg, ffprobe, workers) with cancel support (docs/02 §3).

- Args are always a list, never a shell string.
- On Windows children start with CREATE_NO_WINDOW; they inherit the app's Job Object,
  so they die with the app. stdin EOF on the engine also stops them (stop_all).
- Cancel = set the token + terminate the current children → the stage raises Cancelled.
- `CancelToken.stream` runs a long ffmpeg with live progress (docs/05 §8.8): stderr drained on its own
  thread into a 64 KB ring, cancel = ``q`` on stdin then a kill after 1.5 s.
"""

from __future__ import annotations

import subprocess
import sys
import threading
from collections import deque
from typing import Callable, NamedTuple, Sequence

from . import log
from .errors import Cancelled

_log = log.get("procs")
CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
#: stderr kept by `CancelToken.stream` for the error text (the newest bytes win).
STDERR_RING_BYTES = 64 * 1024
#: After ``q`` on stdin, how long a streamed child may take to stop before it is killed (cancel < 2 s).
CANCEL_GRACE_S = 1.5


class StreamResult(NamedTuple):
    returncode: int
    #: The last STDERR_RING_BYTES of stderr, decoded.
    stderr: str


class _Ring:
    """The last `cap` bytes written to it (stderr of a streamed child)."""

    def __init__(self, cap: int) -> None:
        self.cap = max(1, cap)
        self._parts: deque[bytes] = deque()
        self._size = 0
        self._lock = threading.Lock()
        self.total = 0

    def add(self, b: bytes) -> None:
        with self._lock:
            self._parts.append(b)
            self._size += len(b)
            self.total += len(b)
            while len(self._parts) > 1 and self._size - len(self._parts[0]) >= self.cap:
                self._size -= len(self._parts.popleft())

    def drain(self, f) -> None:
        try:
            while True:
                b = f.read1(65536) if hasattr(f, "read1") else f.read(65536)
                if not b:
                    return
                self.add(b)
        except (OSError, ValueError):
            return

    def text(self) -> str:
        with self._lock:
            data = b"".join(self._parts)
        return data[-self.cap:].decode("utf-8", "replace")


class CancelToken:
    def __init__(self) -> None:
        self._ev = threading.Event()
        self._lock = threading.Lock()
        self._procs: set[subprocess.Popen] = set()
        #: Children that stop on ``q`` (CancelToken.stream): cancel asks them first.
        self._graceful: set[subprocess.Popen] = set()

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

    def stream(self, args: Sequence[str], on_progress: Callable[[dict[str, str]], None] | None = None,
               timeout: float | None = None, ring_bytes: int = STDERR_RING_BYTES, **kw) -> StreamResult:
        """Run a long ffmpeg (docs/05 §8.8 "Streaming runner") and report its progress as it goes.

        - stdin is a PIPE (cancel writes ``q`` there: ffmpeg stops cleanly);
        - stdout is read line by line: ``-progress pipe:1`` blocks of ``key=value`` lines end with a
          ``progress=continue|end`` line, and each finished block goes to ``on_progress`` as a dict;
        - stderr is drained on its own thread into a ring of the last ``ring_bytes`` bytes (kept for the
          error text). An undrained stderr deadlocks the child once it fills the ~64 KB pipe.

        Cancel (from any thread): ``q`` on stdin, a kill after CANCEL_GRACE_S, so the call ends within
        2 s and raises Cancelled. ``timeout`` (s) kills the child and raises subprocess.TimeoutExpired.
        """
        kw["stdin"] = subprocess.PIPE
        kw["stdout"] = subprocess.PIPE
        kw["stderr"] = subprocess.PIPE
        p = self.popen(args, **kw)
        with self._lock:
            self._graceful.add(p)
        if self._ev.is_set():  # cancelled between popen and here: terminate_children may have missed it
            self._stop_graceful(p)
        ring = _Ring(ring_bytes)
        drain = threading.Thread(target=ring.drain, args=(p.stderr,), name="stderr-drain", daemon=True)
        drain.start()
        timer = None
        timed_out = threading.Event()
        if timeout is not None:
            def on_timeout() -> None:
                timed_out.set()
                self._kill(p, 0.5)
            timer = threading.Timer(timeout, on_timeout)
            timer.daemon = True
            timer.start()
        block: dict[str, str] = {}
        try:
            assert p.stdout is not None
            for raw in iter(p.stdout.readline, b""):
                line = raw.decode("utf-8", "replace").strip()
                if "=" not in line:
                    continue
                k, v = (s.strip() for s in line.split("=", 1))
                block[k] = v
                if k == "progress":
                    if on_progress is not None:
                        try:
                            on_progress(block)
                        except Cancelled:
                            raise
                        except Exception:  # noqa: BLE001 — a progress callback must never kill the encode
                            _log.debug("progress callback failed", exc_info=True)
                    block = {}
            rc = p.wait()
        finally:
            if timer is not None:
                timer.cancel()
            if p.poll() is None:
                self._stop_graceful(p)
            drain.join(timeout=5)
            for f in (p.stdin, p.stdout, p.stderr):
                try:
                    if f is not None:
                        f.close()
                except (OSError, ValueError):
                    pass
            with self._lock:
                self._graceful.discard(p)
            self.release(p)
        if self._ev.is_set():
            raise Cancelled()
        if timed_out.is_set():
            raise subprocess.TimeoutExpired(list(args), timeout or 0, stderr=ring.text().encode("utf-8"))
        return StreamResult(rc, ring.text())

    def terminate_children(self, wait_s: float = 5.0) -> None:
        with self._lock:
            procs = list(self._procs)
            graceful = set(self._graceful)
        for p in procs:
            if p in graceful:
                self._stop_graceful(p)
            else:
                self._kill(p, wait_s)

    @staticmethod
    def _stop_graceful(p: subprocess.Popen) -> None:
        """ffmpeg's own stop key ``q`` on stdin; a kill after CANCEL_GRACE_S when it is still running."""
        if p.poll() is not None:
            return
        try:
            if p.stdin is not None:
                p.stdin.write(b"q")
                p.stdin.flush()
        except (OSError, ValueError):
            pass
        try:
            p.wait(timeout=CANCEL_GRACE_S)
            return
        except subprocess.TimeoutExpired:
            pass
        try:
            p.kill()
            p.wait(timeout=0.4)
        except (OSError, subprocess.TimeoutExpired):
            _log.warning("child %s did not exit after kill", p.pid)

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
