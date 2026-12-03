"""SEE (docs/02 §4.3): keyframes → motion, black/frozen parts, HUD text events.

- ONE ffmpeg decode. Keyframes only (`-skip_frame nokey` + `-fps_mode passthrough`) when the
  max keyframe gap is ≤ `tuning.see.keyframe_max_gap_s`; otherwise `fps=1` (full decode).
- Each decoded frame is packed inside ffmpeg into one small grey frame: a 320×180 thumbnail on
  top, then every profile ROI cropped and scaled to the `ocr.ref_height` (720p) reference size,
  stacked. So 4K stays cheap, and the text thresholds measured on 720p hold at any resolution.
- Frame times come from `showinfo` (pts_time per packed frame, same order as the pipe).
- Motion = mean |thumb − previous thumb| (0–255). Black = mean luma < black_luma and
  std < black_std (0–1). Frozen = motion < frozen_motion for ≥ frozen_s.
- HUD OCR per ROI, triggered by TEXT PRESENCE (measured on VOD #1, docs/02 §20): edge share =
  share of ROI pixels on a sharp edge (|∇| ≥ `ocr.edge_min`). Text is present when the share
  is ≥ the ROI's `ocr.text_on`. OCR when text appears, then again every `ocr.refresh_s` while it
  stays. RapidOCR on CPU: grey crop, no angle classifier (HUD text is always upright).
- Outputs: see.npz (per-frame arrays), ocr.jsonl (every OCR call), events + segments rows.
"""

from __future__ import annotations

import io
import json
import math
import re
import subprocess
import threading
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Iterator

import numpy as np

from .. import log, media
from ..errors import EngineError
from ..procs import CancelToken
from ..util import atomic_write_bytes

_log = log.get("see")
THUMB_W, THUMB_H = 320, 180                 # packed-frame format (docs/02 §4.3), not a tuning value
_INFO_RE = re.compile(r"\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*(-?[0-9.]+(?:e[-+]?\d+)?)")
_ocr_lock = threading.Lock()
_ocr_engines: dict[int, Any] = {}


# --- layout + ffmpeg graph ---------------------------------------------------------------
@dataclass
class RoiBox:
    name: str
    row: int        # first row inside the packed frame
    x: int          # source pixels
    y: int
    w: int
    h: int
    ow: int = 0     # size inside the packed frame (reference scale); 0 = same as the source crop
    oh: int = 0

    def __post_init__(self) -> None:
        self.ow, self.oh = self.ow or self.w, self.oh or self.h


@dataclass
class Layout:
    width: int
    height: int
    rois: list[RoiBox] = field(default_factory=list)

    @property
    def frame_bytes(self) -> int:
        return self.width * self.height


def roi_pixels(rois: dict[str, list[float] | None], src_w: int, src_h: int) -> dict[str, tuple[int, int, int, int]]:
    """Profile ROIs (fractions x, y, w, h of the frame) → source pixels, clamped inside the frame."""
    out = {}
    for name, r in rois.items():
        if r is None:
            continue
        x, y, w, h = r
        px = min(max(round(x * src_w), 0), src_w - 2)
        py = min(max(round(y * src_h), 0), src_h - 2)
        pw = max(2, min(round(w * src_w), src_w - px))
        ph = max(2, min(round(h * src_h), src_h - py))
        out[name] = (px, py, pw, ph)
    return out


def make_layout(rois_px: dict[str, tuple[int, int, int, int]], scale: float = 1.0) -> Layout:
    """Stack the thumbnail and the ROI crops; each crop is scaled by `scale` (reference height / source height)."""
    boxes, row = [], THUMB_H
    for name, (x, y, w, h) in rois_px.items():
        ow, oh = (w, h) if abs(scale - 1.0) < 1e-9 else (max(2, round(w * scale)), max(2, round(h * scale)))
        boxes.append(RoiBox(name, row, x, y, w, h, ow, oh))
        row += oh
    width = max([THUMB_W] + [b.ow for b in boxes])
    return Layout(width, row, boxes)


def build_graph(layout: Layout, mode: str) -> str:
    pre = "fps=1," if mode == "fps1" else ""
    thumb = f"scale={THUMB_W}:{THUMB_H}:flags=area"
    if not layout.rois:
        return f"[0:v]{pre}format=gray,{thumb},showinfo=checksum=0[out]"
    n = len(layout.rois)
    parts = [f"[0:v]{pre}format=gray,split={n + 1}[t]" + "".join(f"[r{i}]" for i in range(n)),
             f"[t]{thumb},pad={layout.width}:{THUMB_H}:0:0[T]"]
    for i, b in enumerate(layout.rois):
        fit = f",scale={b.ow}:{b.oh}:flags=area" if (b.ow, b.oh) != (b.w, b.h) else ""
        parts.append(f"[r{i}]crop={b.w}:{b.h}:{b.x}:{b.y}{fit},pad={layout.width}:{b.oh}:0:0[R{i}]")
    parts.append("[T]" + "".join(f"[R{i}]" for i in range(n)) + f"vstack=inputs={n + 1},showinfo=checksum=0[out]")
    return ";".join(parts)


class PackedFrames:
    """Iterate packed grey frames from one ffmpeg run; `times` (pts_time per frame) after the loop."""

    def __init__(self, path: str, layout: Layout, mode: str, token: CancelToken) -> None:
        self.path, self.layout, self.mode, self.token = path, layout, mode, token
        self.times: list[float] = []
        self.count = 0
        self._tail: deque[str] = deque(maxlen=40)

    def __iter__(self) -> Iterator[np.ndarray]:
        args = media.ffmpeg_base() + ["-v", "info", "-nostats"]
        if self.mode == "keyframes":
            args += ["-skip_frame", "nokey"]
        args += ["-i", self.path, "-an", "-sn", "-dn", "-filter_complex", build_graph(self.layout, self.mode),
                 "-map", "[out]", "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]
        p = self.token.popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        info: dict[int, float] = {}

        def read_err() -> None:
            for raw in io.TextIOWrapper(p.stderr, encoding="utf-8", errors="replace"):
                m = _INFO_RE.search(raw) if "showinfo" in raw else None
                if m:
                    info[int(m.group(1))] = float(m.group(3))
                else:
                    self._tail.append(raw.rstrip())
        reader = threading.Thread(target=read_err, daemon=True)
        reader.start()
        size = self.layout.frame_bytes
        try:
            while True:
                buf = p.stdout.read(size)
                if len(buf) < size:
                    break
                self.token.check()
                self.count += 1
                yield np.frombuffer(buf, np.uint8).reshape(self.layout.height, self.layout.width)
            rc = p.wait()
        finally:
            self.token.release(p)
            if p.poll() is None:
                p.kill()
        reader.join(timeout=10)
        self.token.check()
        if rc != 0:
            raise EngineError("FFMPEG_FAILED", {"step": "see"}, detail="\n".join(self._tail))
        missing = [i for i in range(self.count) if i not in info]
        if missing:
            raise EngineError("FFMPEG_FAILED", {"step": "see"}, detail=f"no showinfo time for {len(missing)} frames")
        self.times = [info[i] for i in range(self.count)]


# --- per-frame signals -------------------------------------------------------------------
def mean_absdiff(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.abs(a.astype(np.int16) - b.astype(np.int16)).mean())


def runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """[start, end) index runs where mask is True."""
    if mask.size == 0:
        return []
    d = np.diff(np.concatenate([[0], mask.astype(np.int8), [0]]))
    return list(zip(np.flatnonzero(d == 1).tolist(), np.flatnonzero(d == -1).tolist()))


def inactive_segments(t: np.ndarray, motion: np.ndarray, luma: np.ndarray, std: np.ndarray, knobs: dict[str, Any],
                      duration: float) -> list[tuple[float, float, str]]:
    """Black and frozen parts as (t0, t1, kind). A frame covers [t_i, t_{i+1})."""
    if t.size == 0:
        return []
    ends = np.append(t[1:], max(float(t[-1]), duration))
    out = []
    for a, b in runs((luma < knobs["black_luma"]) & (std < knobs["black_std"])):
        out.append((float(t[a]), float(ends[b - 1]), "black"))
    # motion[i] compares frame i with frame i-1, so a still interval is [t_{i-1}, t_i]
    still = np.nan_to_num(motion, nan=np.inf) < knobs["frozen_motion"]
    for a, b in runs(still):
        t0, t1 = float(t[a - 1]), float(t[b - 1])
        if t1 - t0 >= knobs["frozen_s"]:
            out.append((t0, t1, "frozen"))
    return sorted(out)


# --- OCR ---------------------------------------------------------------------------------
def ocr_engine(det_min_side: int):
    """RapidOCR, one per process: grey crops, no angle classifier, small det input (docs/02 §20)."""
    with _ocr_lock:
        if det_min_side not in _ocr_engines:
            from rapidocr_onnxruntime import RapidOCR
            _ocr_engines[det_min_side] = RapidOCR(det_limit_side_len=det_min_side, det_limit_type="min",
                                                  use_cls=False, print_verbose=False)
        return _ocr_engines[det_min_side]


def ocr_lines(engine, crop: np.ndarray) -> list[list[Any]]:
    """→ [[text, conf, [x, y, w, h] in crop pixels], …] top-to-bottom, left-to-right."""
    res, _ = engine(np.ascontiguousarray(crop), use_cls=False)
    out = []
    for box, text, conf in res or []:
        xs = [float(q[0]) for q in box]
        ys = [float(q[1]) for q in box]
        out.append([text, round(float(conf), 3),
                    [round(min(xs)), round(min(ys)), round(max(xs) - min(xs)), round(max(ys) - min(ys))]])
    return out


def match_events(text: str, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    hits = []
    for ev in events:
        if re.search(ev["pattern"], text) and not (ev.get("exclude") and re.search(ev["exclude"], text)):
            hits.append(ev)
    return hits


def merge_hits(hits: list[tuple[float, dict[str, Any], str]], merge_s: float) -> list[dict[str, Any]]:
    """Same event seen again within merge_s of its last sighting → one event (t = first, dur = span)."""
    merged: list[dict[str, Any]] = []
    last: dict[str, dict[str, Any]] = {}
    for t, ev, text in sorted(hits, key=lambda h: h[0]):
        cur = last.get(ev["id"])
        if cur and t - cur["t_last"] <= merge_s:
            cur["t_last"] = t
            cur["seen"] += 1
            continue
        cur = {"id": ev["id"], "t": t, "t_last": t, "seen": 1, "weight": float(ev["weight"]), "score": ev["score"],
               "roi": ev["roi"], "text": text}
        last[ev["id"]] = cur
        merged.append(cur)
    return merged


def edge_share(crop: np.ndarray, edge_min: float) -> float:
    """Share of pixels on a sharp edge: max(|∂x|, |∂y|) ≥ edge_min (0–255 grey). HUD text scores high."""
    c = crop.astype(np.int16)
    if c.shape[0] < 2 or c.shape[1] < 2:
        return 0.0
    g = np.maximum(np.abs(np.diff(c, axis=1))[:-1, :], np.abs(np.diff(c, axis=0))[:, :-1])
    return float((g >= edge_min).mean())


class TextTrigger:
    """Per-ROI OCR trigger: text present = edge share ≥ text_on. OCR when text appears, then every
    `refresh` frames while it stays (a new line can replace the old one). Measured: docs/02 §20."""

    def __init__(self, text_on: float, refresh: int) -> None:
        self.text_on, self.refresh = text_on, max(1, refresh)
        self.present = False
        self.since = 0

    def step(self, share: float) -> bool:
        was = self.present
        self.present = share >= self.text_on
        if not self.present:
            return False
        self.since += 1
        if not was or self.since >= self.refresh:
            self.since = 0
            return True
        return False


# --- stage ---------------------------------------------------------------------------------
def scan_mode(probe: dict[str, Any], knobs: dict[str, Any]) -> str:
    gap = (probe.get("timing") or {}).get("keyframe_gap_max_s")
    return "keyframes" if gap is not None and gap <= knobs["keyframe_max_gap_s"] else "fps1"


def run(ctx) -> str:
    probe = ctx.probe
    tun = ctx.profile.tuning
    knobs_see, knobs_ocr, knobs_inactive = tun["see"], tun["ocr"], tun["inactive"]
    v = probe["video"]
    duration = float(probe["duration_s"])
    rois = ctx.profile.get("rois", {}) if probe.get("is_16x9") else {}   # other aspect ratios: OCR off (§10)
    events = [e for e in ctx.profile.active_events() if e["roi"] in {k for k, r in rois.items() if r is not None}]
    used = {e["roi"] for e in events}
    scale = float(knobs_ocr["ref_height"]) / float(v["height"])
    layout = make_layout(roi_pixels({k: r for k, r in rois.items() if k in used}, v["width"], v["height"]), scale)
    mode = scan_mode(probe, knobs_see)
    gap = _gap(probe, mode)
    budget = max(1, math.ceil(knobs_ocr["max_calls_per_3h"] * duration / 10800.0))
    text_on = knobs_ocr.get("text_on", {})
    refresh = max(1, round(float(knobs_ocr["refresh_s"]) / gap))
    triggers = {b.name: TextTrigger(float(text_on.get(b.name, knobs_ocr["text_on_default"])), refresh)
                for b in layout.rois}
    edge_min = float(knobs_ocr["edge_min"])
    ev_by_roi = {b.name: [e for e in events if e["roi"] == b.name] for b in layout.rois}
    engine = ocr_engine(int(knobs_ocr["det_min_side"])) if layout.rois else None

    motion, luma, std = [], [], []
    edges = {b.name: [] for b in layout.rois}
    calls: list[tuple[int, str, Future]] = []
    skipped_budget = 0
    prev_thumb = None
    frames = PackedFrames(ctx.vod["path"], layout, mode, ctx.token)
    expected = max(1.0, duration / gap)
    pool = ThreadPoolExecutor(max_workers=1) if engine else None
    try:
        for i, fr in enumerate(frames):
            thumb = fr[:THUMB_H, :THUMB_W]
            motion.append(mean_absdiff(thumb, prev_thumb) if prev_thumb is not None else float("nan"))
            luma.append(float(thumb.mean()) / 255.0)
            std.append(float(thumb.std()) / 255.0)
            prev_thumb = thumb.copy()
            for b in layout.rois:
                crop = fr[b.row:b.row + b.oh, :b.ow]
                share = edge_share(crop, edge_min)
                edges[b.name].append(share)
                if triggers[b.name].step(share):
                    if len(calls) < budget:
                        calls.append((i, b.name, pool.submit(ocr_lines, engine, crop.copy())))
                    else:
                        skipped_budget += 1
            if i % 25 == 0:
                ctx.progress(min(99.0, 100.0 * (i + 1) / expected))
        results = [(i, roi, f.result()) for i, roi, f in calls]
    finally:
        if pool:
            pool.shutdown(wait=True, cancel_futures=True)
    t = np.asarray(frames.times, np.float64)
    hits: list[tuple[float, dict[str, Any], str]] = []
    ocr_log = io.StringIO()
    for i, roi, lines in results:
        text = " ".join(ln[0] for ln in lines)
        matched = match_events(text, ev_by_roi[roi]) if text else []
        for ev in matched:
            hits.append((float(t[i]), ev, text))
        ocr_log.write(json.dumps({"t": round(float(t[i]), 3), "roi": roi, "text": text, "lines": lines,
                                  "events": [e["id"] for e in matched]}, ensure_ascii=False) + "\n")
    merged = merge_hits(hits, float(knobs_ocr["event_merge_s"]))
    mo, lu, sd = (np.asarray(x, np.float32) for x in (motion, luma, std))
    segs = inactive_segments(t, mo, lu, sd, knobs_inactive, duration)
    _store(ctx, merged, segs)
    meta = {"mode": mode, "frames": int(t.size), "rois": {b.name: [b.x, b.y, b.w, b.h] for b in layout.rois},
            "roi_scale": round(scale, 4), "ocr_refresh_frames": refresh, "ocr_calls": len(results),
            "ocr_budget": budget, "ocr_skipped_budget": skipped_budget, "events": len(merged), "segments": len(segs)}
    arrays = {"t": t.astype(np.float64), "motion": mo, "luma": lu, "luma_std": sd}
    for name, vals in edges.items():
        arrays[f"edge_{name}"] = np.asarray(vals, np.float16)
    buf = io.BytesIO()
    np.savez_compressed(buf, meta=np.frombuffer(json.dumps(meta).encode("utf-8"), dtype=np.uint8), **arrays)
    atomic_write_bytes(ctx.cache / "ocr.jsonl", ocr_log.getvalue().encode("utf-8"))
    atomic_write_bytes(ctx.cache / "see.npz", buf.getvalue())
    _log.info("SEE %s: %d frames, %d OCR calls (budget %d, %d skipped), %d events, %d inactive parts",
              mode, t.size, len(results), budget, skipped_budget, len(merged), len(segs))
    return "see.npz"


def _gap(probe: dict[str, Any], mode: str) -> float:
    if mode == "fps1":
        return 1.0
    return float((probe.get("timing") or {}).get("keyframe_gap_median_s") or 1.0)


def _store(ctx, merged: list[dict[str, Any]], segs: list[tuple[float, float, str]]) -> None:
    """Replace this job's SEE rows (a re-run must not duplicate them)."""
    with ctx.store.tx() as c:
        c.execute("DELETE FROM events WHERE job_id=? AND source='ocr'", (ctx.job_id,))
        c.execute("DELETE FROM segments WHERE job_id=? AND source='see'", (ctx.job_id,))
        c.executemany("INSERT INTO events (job_id, t_s, dur_s, kind, name, value, source, payload_json) "
                      "VALUES (?,?,?,?,?,?,?,?)",
                      [(ctx.job_id, round(e["t"], 3), round(e["t_last"] - e["t"], 3), "hud", e["id"], e["weight"],
                        "ocr", json.dumps({"roi": e["roi"], "text": e["text"], "seen": e["seen"],
                                           "score": e["score"]}, ensure_ascii=False)) for e in merged])
        c.executemany("INSERT INTO segments (job_id, t0_s, t1_s, kind, source) VALUES (?,?,?,?, 'see')",
                      [(ctx.job_id, round(a, 3), round(b, 3), k) for a, b, k in segs])


def load(cache_dir) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    with np.load(cache_dir / "see.npz") as z:
        arrays = {k: z[k] for k in z.files if k != "meta"}
        meta = json.loads(bytes(z["meta"]).decode("utf-8"))
    return arrays, meta
