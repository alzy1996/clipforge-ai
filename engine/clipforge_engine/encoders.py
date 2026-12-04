"""H.264 encoder choice + arguments (docs/02 §12).

Order from profile `tuning.render.encoders`: h264_nvenc → h264_amf → h264_qsv → h264_mf → libx264
(libx264 = dev / CI fallback; the shipped LGPL build has no libx264). The first one that passes a
1-s test encode is used. The result is cached in <data>/encoders.json per ffmpeg build + GPU driver,
so the test runs once, not per job.
"""

from __future__ import annotations

import json
import time
from typing import Any

from . import hardware, log, media
from .errors import Cancelled
from .paths import Paths
from .procs import CancelToken
from .util import atomic_write_json

_log = log.get("encoders")
#: A working encoder does the 1-s test in about a second, start-up included. A driver that hangs (an
#: encoder without its GPU, a VM) must not hold the hardware check for minutes: 4 × 60 s did on CI.
PROBE_TIMEOUT_S = 20


def test_encode(name: str, token: CancelToken) -> bool:
    args = media.ffmpeg_base() + ["-v", "error", "-f", "lavfi", "-i", "color=black:s=640x360:r=30:d=1",
                                  "-c:v", name, "-pix_fmt", "yuv420p", "-f", "null", "-"]
    t0 = time.monotonic()
    _log.info("test encode %s ...", name)  # logged first, so a hang shows which encoder it was
    try:
        ok = token.run(args, timeout=PROBE_TIMEOUT_S).returncode == 0
    except Cancelled:
        raise
    except Exception as e:  # noqa: BLE001 — a crashing or hanging encoder is simply not usable
        _log.info("test encode %s: %s", name, type(e).__name__)
        ok = False
    _log.info("test encode %s: %s in %.1f s", name, "ok" if ok else "failed", time.monotonic() - t0)
    return ok


def build_key(token: CancelToken) -> str:
    r = token.run(media.ffmpeg_base() + ["-version"], timeout=30)
    first = r.stdout.decode("utf-8", "replace").splitlines()[0] if r.returncode == 0 else "?"
    drivers = ",".join(sorted({g.get("driver", "") for g in hardware.nvidia_gpus()}))
    return f"{first}|nvidia:{drivers}"


def choose(paths: Paths, order: list[str], token: CancelToken) -> str:
    cache = paths.root / "encoders.json"
    key = build_key(token)
    try:
        c = json.loads(cache.read_text(encoding="utf-8"))
        if c.get("key") == key and c.get("order") == order and c.get("encoder"):
            return c["encoder"]
    except (OSError, ValueError):
        pass
    tested: dict[str, bool] = {}
    chosen = None
    for name in order:
        tested[name] = test_encode(name, token)
        if tested[name]:
            chosen = name
            break
    if chosen is None:
        from .errors import EngineError
        raise EngineError("FFMPEG_FAILED", {"step": "encoder"}, detail=f"no H.264 encoder works: {tested}")
    atomic_write_json(cache, {"key": key, "order": order, "encoder": chosen, "tested": tested})
    _log.info("encoder %s (tested %s)", chosen, tested)
    return chosen


def bitrate_bps(w: int, h: int, fps: float, table: dict[str, list[float]]) -> int:
    """YouTube-style rate by the short side (720 / 1080 / 1440 / 2160) and fps (≤ 30 | > 30)."""
    short = min(w, h)
    rows = sorted((int(k), v) for k, v in table.items())
    row = next((v for k, v in rows if short <= k), rows[-1][1])
    return int(row[1 if fps > 30.5 else 0] * 1_000_000)


def video_args(name: str, bps: int, fps: float, cfg: dict[str, Any]) -> list[str]:
    maxrate, bufsize = int(bps * cfg["maxrate_x"]), int(bps * cfg["bufsize_x"])
    gop = max(1, round(fps * cfg["gop_s"]))
    rate = ["-b:v", str(bps), "-maxrate", str(maxrate), "-bufsize", str(bufsize)]
    per = {
        "h264_nvenc": ["-preset", "p5", "-tune", "hq", "-rc", "vbr", *rate, "-spatial-aq", "1"],
        "h264_amf": ["-quality", "quality", "-rc", "vbr_peak", *rate],
        "h264_qsv": ["-preset", "slower", *rate],
        "h264_mf": ["-rate_control", "cbr", "-b:v", str(bps)],
        "libx264": ["-preset", cfg["x264_preset"], *rate],
    }[name]
    return ["-c:v", name, *per, "-profile:v", "high", "-pix_fmt", "yuv420p", "-g", str(gop),
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
