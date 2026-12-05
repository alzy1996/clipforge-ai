"""The export twin of each catalog transition as an isolated ffmpeg chunk (docs/05 §8.5).

A = exactly n frames, B = exactly n frames, each ``settb=den/num, setpts=N`` (pts = k), then
``xfade=…:duration=n·den/num:offset=0`` → exactly n frames that match ``engine/tests/xfade_ref.py``.

The graphs come from the engine's montage builder (``engine/clipforge_engine/timeline.py``
``chunk_graph``), so ``test_xfade_ref`` and the Node parity script test the strings an export runs.

Inputs of every graph: ``[0:v]`` = A's n frames, ``[1:v]`` = B's n frames (raw yuv444p at ``num/den``).
Output label: ``[v]`` (yuv444p, n frames). Every filter is LGPL (catalog ``filters``); no xfade ``custom``.
"""

from __future__ import annotations

import importlib.util
import os
import re
import shutil
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
REF_PATH = ROOT / "engine" / "tests" / "xfade_ref.py"


def _load_ref():
    """engine/tests/xfade_ref.py by path; the engine tests' own import of it when they are running."""
    for name in ("tests.xfade_ref", "clipforge_xfade_ref"):
        if name in sys.modules:
            return sys.modules[name]
    name = "clipforge_xfade_ref"
    spec = importlib.util.spec_from_file_location(name, REF_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


ref = _load_ref()

#: Filters every chunk uses, plus the per-export extras.
BASE_FILTERS = frozenset({"trim", "settb", "setpts", "format", "xfade"})
EXTRA_FILTERS = {"flash": {"color", "concat"}, "zoomout": {"reverse"}, "whip": {"sendcmd", "avgblur"}}


def seconds(frames: int, num: int, den: int) -> str:
    """``frames · den / num`` seconds as an xfade duration (microsecond option; 9 decimals is plenty)."""
    return f"{frames * den / num:.9f}".rstrip("0").rstrip(".")


def xfade_name(kind_id: str) -> str:
    """The xfade transition a kind runs (for whip and zoomout: the one underneath)."""
    exp = ref.kind(kind_id)["export"]
    if exp.startswith("xfade:"):
        return exp[6:]
    if exp.startswith("whip:"):
        return exp[5:]
    return {"flash": "fade", "zoomout": "zoomin"}[exp]


def required_filters(kind_id: str) -> set[str]:
    exp = ref.kind(kind_id)["export"]
    family = exp.split(":")[0] if ":" in exp and not exp.startswith("xfade:") else exp
    return set(BASE_FILTERS) | EXTRA_FILTERS.get(family, set())


def chunk_graph(kind_id: str, n: int, num: int, den: int, w: int, h: int) -> str:
    """The filter_complex for one transition chunk of ``n`` frames at ``num/den`` and ``w × h``: the
    engine's own builder (``clipforge_engine.timeline.chunk_graph``) with its default labels, so the
    reference test and the Node parity job run exactly the graph a montage export runs."""
    return _timeline().chunk_graph(ref.kind(kind_id), n, num, den, w, h, catalog=ref.catalog())


def _timeline():
    """clipforge_engine.timeline (the engine's venv has the package; a bare checkout uses engine/)."""
    try:
        from clipforge_engine import timeline
    except ImportError:
        sys.path.insert(0, str(ROOT / "engine"))
        from clipforge_engine import timeline
    return timeline


# ------------------------------------------------------------------------------------------- running

def find_ffmpeg(explicit: str | None = None) -> str | None:
    """--ffmpeg, then env CLIPFORGE_FFMPEG (the engine's own override, used by CI for the pinned n8.1.3),
    then PATH."""
    for cand in (explicit, os.environ.get("CLIPFORGE_FFMPEG")):
        if cand and Path(cand).is_file():
            return cand
    return shutil.which("ffmpeg")


@lru_cache(maxsize=8)
def capabilities(ffmpeg: str) -> tuple[frozenset, frozenset]:
    """(filter names, xfade transition names) this ffmpeg has."""
    r = subprocess.run([ffmpeg, "-hide_banner", "-filters"], capture_output=True, text=True)
    filters = set()
    for line in r.stdout.splitlines():
        # 6.x prints three flag columns (T, S, C), 8.x two (T, S): " TS xfade  VV->V  …"
        m = re.match(r"^\s*[TSC.]{2,3}\s+(\w+)\s+[AVN|]*->[AVN|]*\s", line)
        if m:
            filters.add(m.group(1))
    names = set()
    if "xfade" in filters:
        h = subprocess.run([ffmpeg, "-hide_banner", "-h", "filter=xfade"], capture_output=True, text=True)
        names = set(re.findall(r"^\s{5}(\w+)\s+-?\d+\s+\.", h.stdout, re.M))
    return frozenset(filters), frozenset(names)


def missing(ffmpeg: str, kind_id: str) -> list[str]:
    """What this ffmpeg lacks to run ``kind_id``'s chunk: filter names and ``xfade:<name>`` entries."""
    filters, names = capabilities(ffmpeg)
    out = sorted(required_filters(kind_id) - filters)
    xn = xfade_name(kind_id)
    if "xfade" in filters and xn not in names:
        out.append(f"xfade:{xn}")
    return out


def run_chunk(ffmpeg: str, kind_id: str, a_frames: np.ndarray, b_frames: np.ndarray, num: int, den: int,
              workdir: str | os.PathLike | None = None) -> np.ndarray:
    """Run the chunk graph on two (n, 3, H, W) uint8 yuv444p windows; returns ffmpeg's (m, 3, H, W) frames."""
    a_frames, b_frames = np.ascontiguousarray(a_frames), np.ascontiguousarray(b_frames)
    n, _, h, w = a_frames.shape
    graph = chunk_graph(kind_id, n, num, den, w, h)
    with tempfile.TemporaryDirectory(dir=workdir) as td:
        pa, pb = Path(td) / "a.yuv", Path(td) / "b.yuv"
        pa.write_bytes(a_frames.tobytes())
        pb.write_bytes(b_frames.tobytes())
        raw = ["-f", "rawvideo", "-pix_fmt", "yuv444p", "-s", f"{w}x{h}", "-framerate", f"{num}/{den}"]
        cmd = [ffmpeg, "-nostdin", "-hide_banner", "-v", "error", *raw, "-i", str(pa), *raw, "-i", str(pb),
               "-filter_complex", graph, "-map", "[v]", "-f", "rawvideo", "-pix_fmt", "yuv444p", "-"]
        r = subprocess.run(cmd, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(f"ffmpeg failed for {kind_id}: {r.stderr.decode('utf-8', 'replace')[-800:]}\n{graph}")
    size = 3 * h * w
    m = len(r.stdout) // size
    return np.frombuffer(r.stdout[:m * size], np.uint8).reshape(m, 3, h, w)
