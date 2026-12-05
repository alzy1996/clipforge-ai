"""The streaming runner (CancelToken.stream, docs/05 §8.8 "Streaming runner")."""

from __future__ import annotations

import sys
import threading
import time

import pytest

from clipforge_engine import procs
from clipforge_engine.errors import Cancelled
from clipforge_engine.procs import CancelToken

from tests.conftest import needs_ffmpeg

#: A child that floods stderr (4 MB, far past the ~64 KB pipe) while it writes progress blocks.
FLOOD = r"""
import sys
for i in range(200):
    sys.stderr.write(("err %05d " % i) + "x" * 20000 + "\n")
    sys.stdout.write("frame=%d\nfps=30\nprogress=continue\n" % i)
    sys.stdout.flush()
sys.stderr.write("THE END\n")
sys.stdout.write("frame=200\nprogress=end\n")
"""

#: A child that ignores `q` on stdin and never ends on its own.
STUBBORN = r"""
import sys, time
sys.stdout.write("frame=1\nprogress=continue\n"); sys.stdout.flush()
time.sleep(60)
"""


def test_a_stderr_flood_runs_to_the_end_and_keeps_the_last_64_kb():
    blocks: list[dict] = []
    r = CancelToken().stream([sys.executable, "-c", FLOOD], blocks.append, timeout=60)
    assert r.returncode == 0
    assert [b["frame"] for b in blocks] == [str(i) for i in range(201)]
    assert blocks[-1]["progress"] == "end" and blocks[0] == {"frame": "0", "fps": "30", "progress": "continue"}
    # A Python child on Windows writes text-mode "\r\n"; the runner keeps raw bytes, as it should.
    assert r.stderr.replace("\r\n", "\n").endswith("THE END\n") and len(r.stderr.encode()) <= procs.STDERR_RING_BYTES


def test_a_failing_progress_callback_never_kills_the_run():
    def bad(_b):
        raise ValueError("boom")
    assert CancelToken().stream([sys.executable, "-c", FLOOD], bad, timeout=60).returncode == 0


def test_cancel_kills_a_child_that_ignores_q_within_2_s():
    tok = CancelToken()
    started = threading.Event()
    out: dict = {}

    def run():
        try:
            tok.stream([sys.executable, "-c", STUBBORN], lambda b: started.set(), timeout=60)
        except Cancelled:
            out["cancelled"] = True

    t = threading.Thread(target=run)
    t.start()
    assert started.wait(10)
    t0 = time.monotonic()
    tok.cancel()
    t.join(5)
    assert not t.is_alive() and out.get("cancelled") and time.monotonic() - t0 < 2.0


def test_timeout_kills_and_raises():
    import subprocess
    with pytest.raises(subprocess.TimeoutExpired):
        CancelToken().stream([sys.executable, "-c", STUBBORN], None, timeout=0.5)


@needs_ffmpeg
def test_cancel_mid_encode_stops_ffmpeg_with_q_within_2_s(tmp_path):
    tok = CancelToken()
    frames: list[int] = []
    out: dict = {}
    part = tmp_path / "x.part"

    def run():
        try:
            tok.stream(["ffmpeg", "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1", "-stats_period",
                        "0.1", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30", "-c:v", "mpeg4", "-f", "mp4",
                        "-y", str(part)], lambda b: frames.append(int(b.get("frame", 0))), timeout=60)
        except Cancelled:
            out["cancelled"] = True

    t = threading.Thread(target=run)
    t.start()
    end = time.monotonic() + 20
    while not frames and time.monotonic() < end:
        time.sleep(0.02)
    assert frames, "no progress from ffmpeg"
    t0 = time.monotonic()
    tok.cancel()
    t.join(5)
    assert not t.is_alive() and out.get("cancelled") and time.monotonic() - t0 < 2.0
