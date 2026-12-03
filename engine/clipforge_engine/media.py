"""ffprobe / ffmpeg wrappers (docs/02 §3: one subprocess per operation, args as a list,
`-nostdin -hide_banner`, unique exe names on Windows).

Tool lookup order: env CLIPFORGE_FFMPEG / CLIPFORGE_FFPROBE → the bundled
clipforge-ffmpeg(.exe) / clipforge-ffprobe(.exe) next to the engine → PATH (dev only).
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import numpy as np

from . import log
from .errors import EngineError
from .procs import CancelToken

_log = log.get("media")
_BUNDLED = {"ffmpeg": "clipforge-ffmpeg", "ffprobe": "clipforge-ffprobe"}


def find_tool(name: str) -> str:
    env = os.environ.get(f"CLIPFORGE_{name.upper()}")
    if env:
        return env
    exe = _BUNDLED[name] + (".exe" if sys.platform == "win32" else "")
    for d in (Path(sys.executable).resolve().parent, Path(__file__).resolve().parent.parent / "bin"):
        if (d / exe).is_file():
            return str(d / exe)
    found = shutil.which(name)
    if found:
        return found
    raise EngineError("FFMPEG_MISSING", {"tool": name})


def ffmpeg_base() -> list[str]:
    return [find_tool("ffmpeg"), "-nostdin", "-hide_banner"]


def ffprobe_json(path: str, token: CancelToken, timeout: float = 120) -> dict[str, Any]:
    import json
    r = token.run([find_tool("ffprobe"), "-v", "error", "-print_format", "json",
                   "-show_format", "-show_streams", "-show_chapters", str(path)], timeout=timeout)
    if r.returncode != 0:
        raise EngineError("VOD_UNREADABLE", {"codec": ""}, detail=r.stderr.decode("utf-8", "replace")[-500:])
    try:
        return json.loads(r.stdout.decode("utf-8", "replace"))
    except ValueError as e:
        raise EngineError("VOD_UNREADABLE", {"codec": ""}, detail=f"ffprobe JSON: {e}") from e


def parse_rate(s: str | None) -> tuple[int, int] | None:
    """'30000/1001' → (30000, 1001). None for missing / zero rates."""
    if not s or "/" not in s:
        return None
    a, b = s.split("/", 1)
    try:
        n, d = int(a), int(b)
    except ValueError:
        return None
    return (n, d) if n > 0 and d > 0 else None


def scan_video_packets(path: str, token: CancelToken, start: float | None = None, dur: float | None = None,
                       timeout: float = 1800) -> tuple[np.ndarray, np.ndarray]:
    """Video packets of stream v:0 (no decode): (pts_s float64, is_key bool), in pts order.

    With start/dur only that interval is read (ffprobe -read_intervals; it starts at the keyframe
    at or before `start`). Used for the keyframe-gap check and the timestamp (VFR) check.
    """
    args = [find_tool("ffprobe"), "-v", "error", "-select_streams", "v:0"]
    if start is not None and dur is not None:
        args += ["-read_intervals", f"{max(0.0, start):.3f}%+{dur:.3f}"]
    r = token.run(args + ["-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", str(path)], timeout=timeout)
    if r.returncode != 0:
        raise EngineError("VOD_UNREADABLE", {"codec": ""}, detail=r.stderr.decode("utf-8", "replace")[-500:])
    pts, key = [], []
    for line in r.stdout.decode("ascii", "replace").splitlines():
        parts = line.strip().split(",")
        if len(parts) < 2 or parts[0] in ("", "N/A"):
            continue
        try:
            pts.append(float(parts[0]))
        except ValueError:
            continue
        key.append("K" in parts[1])
    if not pts:
        return np.zeros(0), np.zeros(0, dtype=bool)
    order = np.argsort(np.asarray(pts), kind="stable")
    return np.asarray(pts, dtype=np.float64)[order], np.asarray(key, dtype=bool)[order]


_SUMMARY_RE = {
    "i": re.compile(r"I:\s*(-?[\d.]+|-?inf)\s*LUFS"),
    "lra": re.compile(r"LRA:\s*(-?[\d.]+)\s*LU\b"),
    "tp": re.compile(r"Peak:\s*(-?[\d.]+|-?inf)\s*dBFS"),
}


def parse_ebur128_summary(stderr: str) -> dict[str, float | None]:
    """The 'Summary:' block ffmpeg's ebur128 prints at the end → {i, lra, tp}."""
    idx = stderr.rfind("Summary:")
    text = stderr[idx:] if idx >= 0 else stderr
    out: dict[str, float | None] = {}
    for k, rx in _SUMMARY_RE.items():
        m = rx.search(text)
        out[k] = float(m.group(1)) if m and "inf" not in m.group(1) else (float("-inf") if m else None)
    return out


def loudness(path: str, token: CancelToken, audio_index: int | None = None, start: float | None = None,
             dur: float | None = None, true_peak: bool = False, timeout: float = 3600) -> dict[str, float | None]:
    """Integrated loudness (LUFS), LRA and optional true peak of one audio track (or a file's first)."""
    args = ffmpeg_base() + ["-v", "info", "-nostats"]
    if start is not None:
        args += ["-ss", f"{max(0.0, start):.3f}"]
    if dur is not None:
        args += ["-t", f"{dur:.3f}"]
    args += ["-i", str(path), "-map", f"0:a:{audio_index}" if audio_index is not None else "0:a:0",
             "-af", "ebur128=framelog=quiet" + (":peak=true" if true_peak else ""), "-f", "null", "-"]
    r = token.run(args, timeout=timeout)
    err = r.stderr.decode("utf-8", "replace")
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "loudness"}, detail=err[-500:])
    return parse_ebur128_summary(err)


def decode_audio(path: str, token: CancelToken, audio_index: int, start: float, dur: float,
                 rate: int = 8000, timeout: float = 600) -> np.ndarray:
    """Small audio excerpt as mono float32 (track-role checks). Not for whole-VOD use."""
    args = ffmpeg_base() + ["-v", "error", "-ss", f"{max(0.0, start):.3f}", "-t", f"{dur:.3f}", "-i", str(path),
                            "-map", f"0:a:{audio_index}", "-ac", "1", "-ar", str(rate), "-f", "f32le", "-"]
    r = token.run(args, timeout=timeout)
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "decode_audio"}, detail=r.stderr.decode("utf-8", "replace")[-500:])
    return np.frombuffer(r.stdout, dtype="<f4").copy()


def decode_with_loudness(path: str, token: CancelToken, audio_index: int, start: float, dur: float,
                         rate: int = 16000, timeout: float = 600) -> tuple[np.ndarray, dict[str, float | None]]:
    """One decode of an excerpt → (mono float32 PCM at `rate`, ebur128 summary of the original)."""
    graph = (f"[0:a:{audio_index}]asplit=2[l][p];[l]ebur128=framelog=quiet[lo];"
             f"[p]aresample={rate},aformat=sample_fmts=flt:channel_layouts=mono[po]")
    args = ffmpeg_base() + ["-v", "info", "-nostats", "-ss", f"{max(0.0, start):.3f}", "-t", f"{dur:.3f}",
                            "-i", str(path), "-filter_complex", graph,
                            "-map", "[lo]", "-f", "null", "-", "-map", "[po]", "-f", "f32le", "pipe:1"]
    r = token.run(args, timeout=timeout)
    err = r.stderr.decode("utf-8", "replace")
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "decode_with_loudness"}, detail=err[-500:])
    return np.frombuffer(r.stdout, dtype="<f4").copy(), parse_ebur128_summary(err)


def version_line() -> str:
    try:
        r = subprocess.run([find_tool("ffmpeg"), "-hide_banner", "-version"], capture_output=True, timeout=20)
        return r.stdout.decode("utf-8", "replace").splitlines()[0]
    except (OSError, subprocess.TimeoutExpired, EngineError, IndexError):
        return ""
