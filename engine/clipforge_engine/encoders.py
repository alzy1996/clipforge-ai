"""H.264 encoder choice + arguments (docs/02 §12).

Order from profile `tuning.render.encoders`: h264_nvenc → h264_amf → h264_qsv → h264_mf → libx264
(libx264 = dev / CI fallback; the shipped LGPL build has no libx264). The first one that passes a
1-s test encode with the same video arguments an export uses is chosen: a test with only `-c:v <name>`
passed h264_mf, and then every export failed on an option it does not take (Windows CI run 4). The
result is cached in <data>/encoders.json per ffmpeg build + NVIDIA driver + test arguments, so the
test runs once, not per job.
"""

from __future__ import annotations

import hashlib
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
#: encoder without its GPU, a VM) must not hold the hardware check for minutes.
PROBE_TIMEOUT_S = 20
#: The test encode: 1 s of black at this size, frame rate and bitrate.
PROBE_SIZE, PROBE_FPS, PROBE_BPS = "640x360", 30.0, 2_000_000

#: H.264 High profile, as each encoder spells it. h264_mf has no profile option of its own, so
#: FFmpeg's generic one applies: it takes only a number (AV_PROFILE_H264_HIGH = 100) and rejects
#: "high" (Windows CI run 4). Without it the Media Foundation encoder writes Baseline.
PROFILE_HIGH = {"h264_mf": "100"}


def probe_args(name: str, cfg: dict[str, Any]) -> list[str]:
    """The 1-s test encode of `name`, with the video arguments an export uses (video_args)."""
    return media.ffmpeg_base() + ["-v", "error", "-f", "lavfi", "-i", f"color=black:s={PROBE_SIZE}:r={PROBE_FPS:g}:d=1",
                                  *video_args(name, PROBE_BPS, PROBE_FPS, cfg), "-f", "null", "-"]


def probe(name: str, cfg: dict[str, Any], token: CancelToken) -> bool:
    t0 = time.monotonic()
    _log.info("test encode %s ...", name)  # logged first, so a hang shows which encoder it was
    try:
        r = token.run(probe_args(name, cfg), timeout=PROBE_TIMEOUT_S)
        ok = r.returncode == 0
        if not ok:
            _log.info("test encode %s: %s", name, r.stderr.decode("utf-8", "replace").strip()[-300:])
    except Cancelled:
        raise
    except Exception as e:  # noqa: BLE001 — a crashing or hanging encoder is simply not usable
        _log.info("test encode %s: %s", name, type(e).__name__)
        ok = False
    _log.info("test encode %s: %s in %.1f s", name, "ok" if ok else "failed", time.monotonic() - t0)
    return ok


def build_key(order: list[str], cfg: dict[str, Any], token: CancelToken) -> str:
    r = token.run(media.ffmpeg_base() + ["-version"], timeout=30)
    first = r.stdout.decode("utf-8", "replace").splitlines()[0] if r.returncode == 0 else "?"
    drivers = ",".join(sorted({g.get("driver", "") for g in hardware.nvidia_gpus()}))
    tested = json.dumps([video_args(n, PROBE_BPS, PROBE_FPS, cfg) for n in order])
    return f"{first}|nvidia:{drivers}|args:{hashlib.sha256(tested.encode()).hexdigest()[:16]}"


def choose(paths: Paths, cfg: dict[str, Any], token: CancelToken) -> str:
    """The encoder for renders and proxies. `cfg` = the profile's `tuning.render` (encoder order included)."""
    order = list(cfg["encoders"])
    cache = paths.root / "encoders.json"
    key = build_key(order, cfg, token)
    try:
        c = json.loads(cache.read_text(encoding="utf-8"))
        if c.get("key") == key and c.get("order") == order and c.get("encoder"):
            return c["encoder"]
    except (OSError, ValueError):
        pass
    tested: dict[str, bool] = {}
    chosen = None
    for name in order:
        tested[name] = probe(name, cfg, token)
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
    return ["-c:v", name, *per, "-profile:v", PROFILE_HIGH.get(name, "high"), "-pix_fmt", "yuv420p", "-g", str(gop),
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
