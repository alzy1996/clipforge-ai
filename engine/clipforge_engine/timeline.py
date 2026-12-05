"""The montage export's video graph, built from the app's render plan (docs/05 §8.3, §8.5, §8.8).

The app turns the project into one `RenderPlan` per format (app/src/editor/model/plan.ts); the live
preview draws it with WebGL, this module turns the same JSON into ONE ffmpeg filter graph:

- **Parts.** Every `clip` span is one input on the recording; every `trans` span is one input per side
  (a's tail, b's head) plus its §8.5 chunk; `black` spans are `color=black`. One ffmpeg run opens every
  decoder of what it renders, so a long montage is rendered in chunks (T6, `plan_chunks`: ≤ 8 media
  items and ≤ 60 s each, cut only inside a clip body ≥ 1 s from any transition), and a chunk that needs
  more than `limits.timeline_max_inputs` (48) inputs is refused (TIMELINE_TOO_LONG).
- **Frame pick by frame index** (FEAS-01): an accurate seek half a frame before the first wanted source
  frame, then ``settb=den/num, setpts='max(0, ceil((N + startFrame − s0) / speed − 1e−6))',
  fps=num/den:round=down``: output slot k keeps the largest source frame n whose first slot
  k_first(n) ≤ k, which is exactly the plan's ``srcFrame(k) = floor(s0 + k·speed + 1e−6)``, whatever
  the container's (millisecond-rounded) timestamps say. A part whose packets are not CFR (or any part
  of a VFR recording) uses the timestamp chain instead (`setpts=(PTS−STARTPTS)/speed, fps=round=near`).
- **Transitions** are isolated chunks (`chunk_graph`): A = exactly n frames, B = exactly n frames, each
  ``settb, setpts=N``, then xfade with offset 0. The numpy reference (engine/tests/xfade_ref.py) and the
  preview shader copy the same maths; tools/parity/chunks.py runs these very strings.
- **Concat** of the parts, then ``settb, setpts=N`` (a 1-frame part would otherwise share a pts), the
  text overlay (the app's sprites through an ffconcat list with ``option framerate`` per entry →
  ``fps`` → ``scale=in_range=pc:out_range=tv:out_color_matrix=bt709`` → ``format=yuva444p`` →
  ``overlay=0:0:format=yuv444:eof_action=pass``), then ``format=yuv420p`` once: 4:4:4 until here.

Every filter is LGPL (catalog ``filters``; tests/unit/test_ffmpeg_lgpl.py). No xfade ``custom``.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .errors import EngineError

FORMATS = ("16x9", "9x16")
#: The plan format the app sends (model/plan.ts PLAN_VERSION). 2 = T4 (layers, transforms, colour,
#: ramps, stills, effects; see "Plan v2" below). Version 1 plans still export (a T3 build's queue).
PLAN_VERSION = 2
PLAN_VERSIONS = (1, 2)
#: The sprite manifest format (editor/export/sprites.ts GfxManifest).
GFX_VERSION = 1
#: Sprite and plan names allowed in a stage (export.put).
STAGE_NAME_RE = re.compile(r"^[a-z0-9_.-]{1,64}\.(png|json)$")
#: The colour of `black` spans and of the edge fades' black side (limited range: Y 16).
BLACK = "black"
#: Longest speed the frame pick accepts (T3 has 0.25 … 4; T4 ramps stay within this).
MAX_SPEED = 16.0
#: A span's source time may run this many frames past the recording's end (its last frame's span).
END_SLACK_FRAMES = 1.0


def invalid(path: str, why: str) -> EngineError:
    return EngineError("PLAN_INVALID", {"path": path, "why": why})


# ------------------------------------------------------------------------------------- plan checks

def _int(x: Any) -> bool:
    return type(x) is int


def _num(x: Any) -> bool:
    return (type(x) is int or type(x) is float) and math.isfinite(x)


def check_plan(plan: Any, *, fmt: str, job_id: str, kinds: set[str], clip_ids: set[str] | None = None,
               vod_duration: float | None = None, max_inputs: int | None = None,
               assets: dict[str, float] | None = None) -> dict[str, Any]:
    """The checks of docs/05 §8.8 ("PLAN_INVALID {path, why}"): the schema, a gap-free cover of
    [0, frames), kinds in the catalog, the job's own clips, source times inside the recording. Returns
    the plan. TIMELINE_TOO_LONG {inputs, max} when it needs more decoders than `max_inputs`.
    `assets` = {asset or SFX id: duration s} for sounds with an `origin` (T5); None = not checked."""
    if not isinstance(plan, dict):
        raise invalid("", "not an object")
    if plan.get("v") not in PLAN_VERSIONS:
        raise invalid("v", "version")
    if plan.get("jobId") != job_id:
        raise invalid("jobId", "another job")
    rate = plan.get("rate")
    if not (isinstance(rate, dict) and _int(rate.get("num")) and _int(rate.get("den")) and rate["num"] > 0
            and rate["den"] > 0 and rate["num"] / rate["den"] <= 240):
        raise invalid("rate", "not a frame rate")
    num, den = rate["num"], rate["den"]
    frames = plan.get("frames")
    if not _int(frames) or frames < 1:
        raise invalid("frames", "empty")
    out = plan.get("out")
    if not (isinstance(out, dict) and out.get("aspect") == fmt and _int(out.get("w")) and _int(out.get("h"))
            and 16 <= out["w"] <= 4096 and 16 <= out["h"] <= 4096 and out["w"] % 2 == 0 and out["h"] % 2 == 0):
        raise invalid("out", "size or format")
    src = plan.get("src")
    if not (isinstance(src, dict) and _int(src.get("w")) and _int(src.get("h")) and src["w"] > 0 and src["h"] > 0
            and isinstance(src.get("isVfr"), bool)):
        raise invalid("src", "source size")
    for key in ("video", "overlay", "audio"):
        if not isinstance(plan.get(key), list):
            raise invalid(key, "not a list")
    end_s = None if vod_duration is None else vod_duration + END_SLACK_FRAMES * den / num

    def check_layer(path: str, layer: Any, count: int, offset: int) -> None:
        """`layer` shows `count` frames starting `offset` frames before its span's f0 (a window's start)."""
        if not isinstance(layer, dict):
            raise invalid(path, "layer")
        if not isinstance(layer.get("item"), str) or not isinstance(layer.get("clip"), str):
            raise invalid(path, "item or clip")
        origin = layer.get("origin")
        lay_end = end_s
        if origin is not None:
            # T5: an imported video or image (`clip` = the asset id, srcIn seconds into that file).
            if origin != "file":
                raise invalid(f"{path}.origin", "unknown")
            if assets is not None:
                if layer["clip"] not in assets:
                    raise invalid(f"{path}.clip", "not an imported file")
                lay_end = float(assets[layer["clip"]]) + END_SLACK_FRAMES * den / num
            else:
                lay_end = None
        elif clip_ids is not None and layer["clip"] not in clip_ids:
            raise invalid(f"{path}.clip", "not a clip of this job")
        if not _num(layer.get("srcIn")) or not _num(layer.get("speed")) or not 0 < layer["speed"] <= MAX_SPEED:
            raise invalid(path, "srcIn or speed")
        crop = layer.get("crop")
        if not _rect_in(crop, src["w"], src["h"]):
            raise invalid(f"{path}.crop", "outside the source")
        sf = layer.get("srcFrames")
        if sf is not None:
            if layer.get("still"):
                raise invalid(path, "a still has no srcFrames")
            if not (isinstance(sf, list) and len(sf) == count and all(_int(v) and v >= 0 for v in sf)
                    and all(b >= a for a, b in zip(sf, sf[1:]))):
                raise invalid(f"{path}.srcFrames", "not one non-decreasing frame per output frame")
            if sf[-1] - sf[0] > MAX_SPEED * count:
                raise invalid(f"{path}.srcFrames", "too fast")
            t_first, t_last = sf[0] * den / num, (sf[-1] + 1) * den / num
        elif layer.get("still"):
            if layer["still"] is not True:
                raise invalid(f"{path}.still", "not true")
            t_first = t_last = layer["srcIn"]
        else:
            t_first = layer["srcIn"] - offset * layer["speed"] * den / num
            t_last = layer["srcIn"] + (count - offset) * layer["speed"] * den / num
        if t_first < -1e-6 or (lay_end is not None and t_last > lay_end + 1e-6):
            raise invalid(f"{path}.srcIn", "outside the recording" if origin is None else "outside the file")
        if "tf" in layer:
            check_tf(f"{path}.tf", layer["tf"], count, out["w"], out["h"])
        if "color" in layer:
            check_color(f"{path}.color", layer["color"])
        if "bg" in layer:
            bg = layer["bg"]
            if not (isinstance(bg, dict) and _rect_in(bg.get("crop"), src["w"], src["h"])
                    and _int(bg.get("r")) and 1 <= bg["r"] <= 1024 and _int(bg.get("dark")) and 0 <= bg["dark"] <= 255):
                raise invalid(f"{path}.bg", "blur-fit background")
        if "mask" in layer:
            tf = layer.get("tf")
            if not (isinstance(layer["mask"], str) and STAGE_NAME_RE.match(layer["mask"])
                    and layer["mask"].endswith(".png") and isinstance(tf, dict)
                    and _int(tf.get("w")) and _int(tf.get("h"))):
                raise invalid(f"{path}.mask", "a staged PNG on a layer of constant size")

    def check_layers(path: str, layers: Any, count: int, offset: int, need: bool) -> None:
        if layers is None and not need:
            return
        if not (isinstance(layers, list) and 1 <= len(layers) <= MAX_LAYERS):
            raise invalid(path, "layers")
        for j, lay in enumerate(layers):
            check_layer(f"{path}[{j}]", lay, count, offset)

    prev = 0
    for i, s in enumerate(plan["video"]):
        p = f"video[{i}]"
        if not isinstance(s, dict) or s.get("t") not in ("black", "clip", "trans"):
            raise invalid(p, "span type")
        if not (_int(s.get("f0")) and _int(s.get("f1"))) or s["f0"] != prev or s["f1"] <= s["f0"]:
            raise invalid(p, "not gap-free")
        prev = s["f1"]
        m = s["f1"] - s["f0"]
        if s["t"] == "clip":
            if "layers" in s:
                check_layers(f"{p}.layers", s["layers"], m, 0, True)
            else:
                check_layer(f"{p}.layer", s.get("layer"), m, 0)
            check_fx(f"{p}.fx", s.get("fx", []), m, out["w"], out["h"])
        elif s["t"] == "trans":
            n, w0 = s.get("n"), s.get("w0")
            if not (_int(n) and _int(w0) and n >= 1 and w0 <= s["f0"] and s["f1"] <= w0 + n):
                raise invalid(p, "window")
            if s.get("kind") not in kinds:
                raise invalid(f"{p}.kind", "not in the catalog")
            if not isinstance(s.get("params", {}), dict):
                raise invalid(f"{p}.params", "not an object")
            if s.get("a") == BLACK and s.get("b") == BLACK:
                raise invalid(p, "black on both sides")
            for side in ("a", "b"):
                if s.get(side) != BLACK:
                    check_layer(f"{p}.{side}", s.get(side), n, s["f0"] - w0)
            check_layers(f"{p}.layers", s.get("layers"), n, s["f0"] - w0, False)
            check_fx(f"{p}.fx", s.get("fx", []), n, out["w"], out["h"])
        elif "fx" in s or "layers" in s:
            raise invalid(p, "a black span has no layers or effects")
    if prev != frames:
        raise invalid("video", "does not cover the frames")
    for i, a in enumerate(plan["audio"]):
        p = f"audio[{i}]"
        if not isinstance(a, dict) or not isinstance(a.get("clip"), str):
            raise invalid(p, "sound")
        origin = a.get("origin")
        if origin is not None:
            check_asset_sound(p, a, assets, num, den)
        elif clip_ids is not None and a["clip"] not in clip_ids:
            raise invalid(f"{p}.clip", "not a clip of this job")
        if not (_int(a.get("f0")) and _int(a.get("f1")) and 0 <= a["f0"] < a["f1"] <= frames):
            raise invalid(p, "frames")
        if not (_num(a.get("srcIn")) and a["srcIn"] >= 0 and _num(a.get("gain")) and 0 <= a["gain"] <= 16):
            raise invalid(p, "srcIn or gain")
        if not (_int(a.get("fadeIn")) and _int(a.get("fadeOut")) and a["fadeIn"] >= 0 and a["fadeOut"] >= 0):
            raise invalid(p, "fades")
        if a.get("curve") not in ("qsin", "cut"):
            raise invalid(f"{p}.curve", "unknown")
        speed = a.get("speed", 1.0)
        if not (_num(speed) and 0 < speed <= MAX_SPEED):
            raise invalid(f"{p}.speed", "speed")
        srcs = a.get("src")
        if srcs is not None:
            if not (isinstance(srcs, list) and len(srcs) == a["f1"] - a["f0"] + 1 and all(_num(v) and v >= 0 for v in srcs)
                    and all(b >= a_ for a_, b in zip(srcs, srcs[1:])) and abs(srcs[0] - a["srcIn"]) < 1e-3):
                raise invalid(f"{p}.src", "not one non-decreasing VOD second per frame edge from srcIn")
            t_end = srcs[-1]
        else:
            t_end = a["srcIn"] + (a["f1"] - a["f0"]) * den / num * speed
        if origin is None and end_s is not None and t_end > end_s + 1e-6:
            raise invalid(f"{p}.srcIn", "outside the recording")
        if "env" in a:
            check_env(f"{p}.env", a["env"], a["f0"], a["f1"])
    if max_inputs is not None:
        # T6: the cap holds per chunk (one ffmpeg run each), not for the whole montage.
        n_in = max(c.inputs for c in plan_chunks(plan, max_inputs=max_inputs))
        if n_in > max_inputs:
            raise EngineError("TIMELINE_TOO_LONG", {"inputs": n_in, "max": max_inputs})
    return plan


# ------------------------------------------------------------------------------- plan audio v4 (T5)
#
# ASpan += origin?: "file" | "sfx"   an imported file or a made SFX: `clip` is the asset id, `srcIn`
#                                    seconds into that file; speed 1 only (no game track, no ramp)
#          env?: [{f, db}]           volume line + duck (docs/05 §9.2): breakpoints in timeline frames
#                                    inside [f0, f1], f non-decreasing, dB linear between them, held
#                                    past the ends; the gain is gain × 10^(dB/20) × the qsin fades

#: Envelope breakpoints per sound (the duck adds ~4 per speech span; a 30-minute bed stays far below).
MAX_ENV_POINTS = 20000
#: The envelope's dB range: the volume line (−60 … +6) plus the duck (≥ −24 in any profile).
ENV_DB_RANGE = (-90.0, 12.0)


def check_asset_sound(p: str, a: dict[str, Any], assets: dict[str, float] | None, num: int, den: int) -> None:
    """A sound of an imported file or SFX (T5): known id, speed 1, inside the file."""
    if a["origin"] not in ("file", "sfx"):
        raise invalid(f"{p}.origin", "unknown")
    if assets is not None and a["clip"] not in assets:
        raise invalid(f"{p}.clip", "not an imported file or SFX")
    if a.get("src") is not None or a.get("speed", 1) != 1:
        raise invalid(f"{p}.speed", "an imported sound plays at speed 1")
    if assets is not None and _int(a.get("f0")) and _int(a.get("f1")) and _num(a.get("srcIn")):
        t_end = a["srcIn"] + (a["f1"] - a["f0"]) * den / num
        if t_end > float(assets[a["clip"]]) + END_SLACK_FRAMES * den / num + 1e-6:
            raise invalid(f"{p}.srcIn", "outside the file")


def check_env(p: str, env: Any, f0: int, f1: int) -> None:
    """An ASpan's dB envelope: 1 … MAX_ENV_POINTS {f, db}, f non-decreasing inside [f0, f1]."""
    if not (isinstance(env, list) and 1 <= len(env) <= MAX_ENV_POINTS):
        raise invalid(p, "envelope")
    prev = float(f0)
    lo, hi = ENV_DB_RANGE
    for j, q in enumerate(env):
        if not (isinstance(q, dict) and _num(q.get("f")) and _num(q.get("db")) and lo <= q["db"] <= hi):
            raise invalid(f"{p}[{j}]", "breakpoint")
        if q["f"] < prev - 1e-9 or q["f"] > f1 + 1e-9:
            raise invalid(f"{p}[{j}]", "not in order inside the sound")
        prev = q["f"]


# ------------------------------------------------------------------------------- plan v2 (T4) checks
#
# Plan v2 (docs/05 §9.1 "Plan"), the additions to v1. Every per-frame value is either one number or a
# list with one number per frame the thing shows (a clip span's m frames; a transition span's n window
# frames for its sides, its upper `layers` and its `fx`).
#
#   ClipSpan.layers: Layer[]      bottom to top (v1's single `layer` is still read)
#   TransSpan.layers?: Layer[]    upper layers (PiP) over the window; with a black side (an edge fade)
#                                 they join that side BEFORE the fade, so the whole picture fades
#   Span.fx?: Fx[]                effects on the composite of the span's layers, in order
#   Layer += srcFrames?: int[]    ramp: the source frame of every frame shown (no `back` offset)
#            still?: true         freeze frame: source frame floor(srcIn·rate) on every frame
#            color?: {look: id | null, strength 0..1, exposure −2..2, contrast 0.5..1.5, saturation 0..2}
#            tf?: {x, y, w, h, rot, opacity}   output pixels: top-left x, y and even size w × h of the
#                                 unrotated picture; rot in degrees clockwise about its centre; opacity 0..1
#            mask?: "<name>.png"  staged grey mask (rounded corners) at the layer's constant w × h
#            bg?: {crop, r, dark} blur-fit background: crop of the source → W × H → avgblur r (× 2) →
#                                 luma − dark, drawn under the layer (9:16 "blurFit", layout C)
#   Fx = {fx: "shake", w, h, x, y} | {fx: "blur", r} | {fx: "glow", thr, r, o} | {fx: "rgbSplit", d}
#   ASpan += speed?: number (default 1), src?: number[] (the VOD second at every frame edge, f1 − f0 + 1)

#: Layers in one span (MEDIA tracks are few; this only bounds the graph).
MAX_LAYERS = 8
TF_KEYS = ("x", "y", "w", "h", "rot", "opacity")
COLOR_LIMITS = {"strength": (0.0, 1.0), "exposure": (-2.0, 2.0), "contrast": (0.5, 1.5), "saturation": (0.0, 2.0)}
FX_KEYS = {"shake": ("w", "h", "x", "y"), "blur": ("r",), "glow": ("thr", "r", "o"), "rgbSplit": ("d",)}


def _rect_in(c: Any, w: int, h: int) -> bool:
    return (isinstance(c, dict) and all(_int(c.get(k)) and c[k] >= 0 for k in "xywh") and c["w"] >= 2
            and c["h"] >= 2 and c["x"] + c["w"] <= w and c["y"] + c["h"] <= h)


def _series_ok(v: Any, count: int, ok: Callable[[Any], bool]) -> bool:
    """One value, or one per frame (`count` of them), each passing `ok`."""
    if isinstance(v, list):
        return len(v) == count and all(ok(x) for x in v)
    return ok(v)


def series(v: Any, count: int) -> list[Any]:
    """A per-frame value as a list of `count` values."""
    return list(v) if isinstance(v, list) else [v] * count


def is_const(v: Any) -> bool:
    return not isinstance(v, list) or all(x == v[0] for x in v)


def first(v: Any) -> Any:
    return v[0] if isinstance(v, list) else v


def check_tf(path: str, tf: Any, count: int, w: int, h: int) -> None:
    if not isinstance(tf, dict) or set(tf) != set(TF_KEYS):
        raise invalid(path, "transform keys")
    lim = 4 * max(w, h)
    pos = lambda x: _int(x) and -lim <= x <= lim  # noqa: E731
    size = lambda x: _int(x) and 2 <= x <= lim and x % 2 == 0  # noqa: E731
    for k, ok in (("x", pos), ("y", pos), ("w", size), ("h", size),
                  ("rot", lambda x: _num(x) and abs(x) <= 3600),
                  ("opacity", lambda x: _num(x) and 0 <= x <= 1)):
        if not _series_ok(tf[k], count, ok):
            raise invalid(f"{path}.{k}", "value")


def check_color(path: str, c: Any, looks: set[str] | None = None) -> None:
    from . import looks as L
    if not isinstance(c, dict):
        raise invalid(path, "colour")
    if c.get("look") is not None and c["look"] not in (looks if looks is not None else set(L.LOOKS)):
        raise invalid(f"{path}.look", "not in the catalog")
    for k, (lo, hi) in COLOR_LIMITS.items():
        if not (_num(c.get(k)) and lo <= c[k] <= hi):
            raise invalid(f"{path}.{k}", "out of range")


def check_fx(path: str, fx: Any, count: int, w: int, h: int) -> None:
    if not isinstance(fx, list) or len(fx) > MAX_LAYERS:
        raise invalid(path, "effects")
    for i, e in enumerate(fx):
        p = f"{path}[{i}]"
        if not isinstance(e, dict) or e.get("fx") not in FX_KEYS:
            raise invalid(p, "effect kind")
        k = e["fx"]
        if k == "shake":
            if not (_int(e.get("w")) and _int(e.get("h")) and w <= e["w"] <= 4 * w and h <= e["h"] <= 4 * h):
                raise invalid(p, "shake size")
            if not (_series_ok(e.get("x"), count, lambda x: _int(x) and 0 <= x <= e["w"] - w)
                    and _series_ok(e.get("y"), count, lambda y: _int(y) and 0 <= y <= e["h"] - h)):
                raise invalid(p, "shake offset")
        elif k == "blur":
            if not _series_ok(e.get("r"), count, lambda r: _int(r) and 0 <= r <= 1024):
                raise invalid(p, "blur radius")
        elif k == "glow":
            if not (_int(e.get("thr")) and 0 <= e["thr"] <= 254 and _int(e.get("r")) and 1 <= e["r"] <= 1024
                    and _series_ok(e.get("o"), count, lambda o: _num(o) and 0 <= o <= 1)):
                raise invalid(p, "glow")
        elif not _series_ok(e.get("d"), count, lambda d: _int(d) and 0 <= d <= 255):
            raise invalid(p, "rgb split")


def check_gfx(gfx: Any, plan: dict[str, Any], have: Callable[[str], bool]) -> dict[str, Any]:
    """The sprite manifest of a format (editor/export/sprites.ts GfxManifest) against its plan: same
    size, rate and length; runs a gap-free cover of [0, frames) naming staged PNGs."""
    if not isinstance(gfx, dict) or gfx.get("v") != GFX_VERSION:
        raise invalid("gfx", "version")
    out = plan["out"]
    if gfx.get("aspect") != out["aspect"] or gfx.get("w") != out["w"] or gfx.get("h") != out["h"]:
        raise invalid("gfx.size", "not the plan's")
    r = gfx.get("rate")
    if not (isinstance(r, dict) and r.get("num") == plan["rate"]["num"] and r.get("den") == plan["rate"]["den"]):
        raise invalid("gfx.rate", "not the plan's")
    if gfx.get("frames") != plan["frames"]:
        raise invalid("gfx.frames", "not the plan's")
    files = gfx.get("files")
    if not isinstance(files, list) or not all(isinstance(f, str) and STAGE_NAME_RE.match(f) and f.endswith(".png")
                                               for f in files):
        raise invalid("gfx.files", "names")
    for f in files:
        if not have(f):
            raise invalid(f"gfx.files.{f}", "not staged")
    runs = gfx.get("runs")
    if not isinstance(runs, list) or not runs:
        raise invalid("gfx.runs", "empty")
    prev = 0
    names = set(files)
    for i, run in enumerate(runs):
        if not (isinstance(run, dict) and _int(run.get("f0")) and _int(run.get("f1")) and run["f0"] == prev
                and run["f1"] > run["f0"] and run.get("file") in names):
            raise invalid(f"gfx.runs[{i}]", "not gap-free")
        prev = run["f1"]
    if prev != plan["frames"]:
        raise invalid("gfx.runs", "does not cover the frames")
    return gfx


def gfx_is_blank(gfx: dict[str, Any] | None) -> bool:
    """True when every run shows the no-text picture (`t<aspect>_blank.png`): no overlay needed."""
    if not gfx:
        return True
    return all(str(r["file"]).endswith("_blank.png") for r in gfx["runs"])


def layer_assets(plan: dict[str, Any]) -> set[str]:
    """The asset ids of the plan's imported video / image layers (T5 `origin`)."""
    out: set[str] = set()
    for s in plan["video"]:
        lays = list(s.get("layers") or [])
        if s["t"] == "clip" and "layer" in s:
            lays.append(s["layer"])
        if s["t"] == "trans":
            lays += [s[k] for k in ("a", "b") if s.get(k) != BLACK]
        out |= {x["clip"] for x in lays if isinstance(x, dict) and x.get("origin")}
    return out


def count_inputs(plan: dict[str, Any]) -> int:
    """Decoders the plan opens: one per layer of a clip span, one per non-black side and per upper layer
    of each transition span (staged masks are single PNGs and are not counted)."""
    n = 0
    for s in plan["video"]:
        if s["t"] == "clip":
            n += len(s["layers"]) if isinstance(s.get("layers"), list) else 1
        elif s["t"] == "trans":
            n += (s["a"] != BLACK) + (s["b"] != BLACK)
            ups = s.get("layers")
            if isinstance(ups, list):
                # with a black side the uppers join the picture side; two-sided, they are decoded once
                n += len(ups)
    return n


# ------------------------------------------------------------------ whole-montage chunks (T6, §9.3)
#
# A long montage is encoded in chunks: ≤ CHUNK_MAX_ITEMS media items and ≤ CHUNK_MAX_S each, so one
# ffmpeg run opens a bounded number of decoders (the T3 cap of `limits.timeline_max_inputs` now holds
# per chunk, not per montage), progress moves per chunk and a cancel loses at most one chunk's work.
# A chunk boundary b (the first frame of the next chunk) sits only inside a run of `clip` spans (a
# clip body, or a clean cut between two clips), at least CHUNK_GUARD_S from every transition window:
# a transition is never split. Each chunk is its own plan (`sub_plan`): spans rebased to frame 0, a
# split clip's source start moved by the frames before the cut, per-frame series sliced. Where no
# boundary is allowed inside the limits (back-to-back transitions), the chunk runs on to the first
# allowed one; check_plan still refuses a chunk that needs more than `max_inputs` decoders.

#: Most media items (distinct plan `item`s on video layers) in one chunk.
CHUNK_MAX_ITEMS = 8
#: Longest chunk (s).
CHUNK_MAX_S = 60.0
#: A chunk boundary keeps at least this far (s) from every transition window.
CHUNK_GUARD_S = 1.0


@dataclass(frozen=True)
class Chunk:
    """Output frames [f0, f1) of the montage; `items` media items and `inputs` decoders."""
    f0: int
    f1: int
    items: int
    inputs: int

    @property
    def frames(self) -> int:
        return self.f1 - self.f0


def span_items(s: dict[str, Any]) -> set[str]:
    """The media items (plan `item` ids) a video span shows."""
    if s["t"] == "black":
        return set()
    lays = list(s.get("layers") or [])
    if s["t"] == "clip" and "layer" in s:
        lays.append(s["layer"])
    if s["t"] == "trans":
        lays += [s[k] for k in ("a", "b") if s.get(k) != BLACK]
    return {str(x.get("item")) for x in lays if isinstance(x, dict)}


def split_ranges(plan: dict[str, Any], guard: int) -> list[tuple[int, int]]:
    """The allowed chunk boundaries as inclusive ranges [lo, hi] of b (frames 1 … frames − 1): inside
    a run of `clip` spans, at least `guard` frames from every transition window (and its span)."""
    runs: list[list[int]] = []
    for s in plan["video"]:
        if s["t"] == "clip":
            if runs and runs[-1][1] == s["f0"]:
                runs[-1][1] = s["f1"]
            else:
                runs.append([s["f0"], s["f1"]])
    ranges = [(a + 1, b - 1) for a, b in runs if b - 1 >= a + 1]
    for s in plan["video"]:
        if s["t"] != "trans":
            continue
        lo_t = min(s["f0"], s["w0"]) - guard          # b ≤ lo_t keeps `guard` frames before the window
        hi_t = max(s["f1"], s["w0"] + s["n"]) + guard  # b ≥ hi_t keeps `guard` frames after it
        nxt: list[tuple[int, int]] = []
        for lo, hi in ranges:
            if hi <= lo_t or lo >= hi_t:
                nxt.append((lo, hi))
                continue
            if lo <= lo_t:
                nxt.append((lo, lo_t))
            if hi >= hi_t:
                nxt.append((hi_t, hi))
        ranges = nxt
    return sorted(r for r in ranges if r[0] <= r[1])


def plan_chunks(plan: dict[str, Any], *, max_items: int | None = None, max_s: float | None = None,
                guard_s: float | None = None, max_inputs: int | None = None) -> list[Chunk]:
    """The montage's chunks, in order, covering [0, frames) (greedy: each chunk as long as its limits
    allow). Limits: `max_items` media items, `max_s` seconds and, when given, `max_inputs` decoders
    (None = the module's CHUNK_* values, read at call time)."""
    max_items = CHUNK_MAX_ITEMS if max_items is None else max_items
    max_s = CHUNK_MAX_S if max_s is None else max_s
    guard_s = CHUNK_GUARD_S if guard_s is None else guard_s
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    frames = int(plan["frames"])
    max_f = max(1, int(math.floor(max_s * num / den + 1e-9)))
    guard = int(math.ceil(guard_s * num / den - 1e-9))
    ranges = split_ranges(plan, guard)
    spans = plan["video"]

    def largest_in(lo_excl: int, hi: int) -> int | None:
        best = None
        for lo, h in ranges:
            if lo > hi:
                break
            b = min(h, hi)
            if b > lo_excl and b >= lo:
                best = b
        return best

    def smallest_after(lo_excl: int) -> int | None:
        for lo, h in ranges:
            if h > lo_excl:
                return max(lo, lo_excl + 1)
        return None

    def measure(f0: int, f1: int) -> tuple[int, int]:
        inside = [s for s in spans if s["f1"] > f0 and s["f0"] < f1]
        items: set[str] = set()
        for s in inside:
            items |= span_items(s)
        return len(items), count_inputs({"video": inside})

    out: list[Chunk] = []
    start = 0
    while start < frames:
        hi = min(frames, start + max_f)
        items: set[str] = set()
        n_in = 0
        for s in spans:
            if s["f1"] <= start:
                continue
            if s["f0"] >= hi:
                break
            items_n = items | span_items(s)
            in_n = n_in + count_inputs({"video": [s]})
            if (len(items_n) > max_items or (max_inputs is not None and in_n > max_inputs)) and s["f0"] > start:
                hi = min(hi, s["f0"])
                break
            items, n_in = items_n, in_n
        if hi >= frames:
            b = frames
        else:
            b = largest_in(start, hi) or smallest_after(start) or frames
        n_items, n_inputs = measure(start, b)
        out.append(Chunk(start, b, n_items, n_inputs))
        start = b
    return out


def _slice_series(v: Any, a: int, b: int, count: int) -> Any:
    """A per-frame series (a list of `count` values) cut to [a, b); a constant stays."""
    return v[a:b] if isinstance(v, list) and len(v) == count else v


def _slice_layer(lay: dict[str, Any], a: int, b: int, count: int, num: int, den: int) -> dict[str, Any]:
    """A clip span's layer for its frames [a, b) (of `count`): the source start moves by a frames."""
    out = dict(lay)
    if lay.get("srcFrames"):
        out["srcFrames"] = list(lay["srcFrames"])[a:b]
    elif not lay.get("still") and a:
        out["srcIn"] = lay["srcIn"] + a * lay["speed"] * den / num
    if isinstance(lay.get("tf"), dict):
        out["tf"] = {k: _slice_series(v, a, b, count) for k, v in lay["tf"].items()}
    return out


def _slice_fx(fx: list[dict[str, Any]], a: int, b: int, count: int) -> list[dict[str, Any]]:
    return [{k: (_slice_series(v, a, b, count) if k in FX_KEYS.get(e.get("fx"), ()) else v) for k, v in e.items()}
            for e in fx]


def sub_plan(plan: dict[str, Any], f0: int, f1: int) -> dict[str, Any]:
    """The plan of output frames [f0, f1) (a chunk), as a plan of its own: frames from 0, no sound
    (the montage's audio.m4a is muxed once, after the stitch). Only `clip` spans may be cut."""
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    video: list[dict[str, Any]] = []
    for s in plan["video"]:
        if s["f1"] <= f0 or s["f0"] >= f1:
            continue
        a, b = max(s["f0"], f0), min(s["f1"], f1)
        if s["t"] == "trans":
            if (a, b) != (s["f0"], s["f1"]):
                raise invalid(f"chunk {f0}-{f1}", "a transition is never split")
            video.append({**s, "f0": a - f0, "f1": b - f0, "w0": s["w0"] - f0})
        elif s["t"] == "black":
            video.append({**s, "f0": a - f0, "f1": b - f0})
        else:
            m = s["f1"] - s["f0"]
            ra, rb = a - s["f0"], b - s["f0"]
            ns = {**s, "f0": a - f0, "f1": b - f0}
            if "layers" in s:
                ns["layers"] = [_slice_layer(x, ra, rb, m, num, den) for x in s["layers"]]
            else:
                ns["layer"] = _slice_layer(s["layer"], ra, rb, m, num, den)
            if s.get("fx"):
                ns["fx"] = _slice_fx(s["fx"], ra, rb, m)
            video.append(ns)
    return {**plan, "frames": f1 - f0, "video": video, "overlay": [], "audio": []}


def sub_gfx(gfx: dict[str, Any], f0: int, f1: int) -> dict[str, Any]:
    """A sprite manifest cut to output frames [f0, f1), from frame 0."""
    runs = [{**r, "f0": max(r["f0"], f0) - f0, "f1": min(r["f1"], f1) - f0}
            for r in gfx["runs"] if r["f1"] > f0 and r["f0"] < f1]
    used = {r["file"] for r in runs}
    return {**gfx, "frames": f1 - f0, "runs": runs, "files": [f for f in gfx["files"] if f in used]}


def chunk_list(names: list[str], frames: list[int], num: int, den: int) -> str:
    """The concat demuxer's list of the encoded chunks (bare names next to the list), each with its
    exact duration, so the joined timestamps never depend on a probed file length."""
    lines = ["ffconcat version 1.0"]
    for n, f in zip(names, frames):
        lines += [f"file {n}", f"duration {f * den / num:.9f}"]
    return "\n".join(lines) + "\n"


# --------------------------------------------------------------------------------- the chunks (§8.5)

def seconds(frames: int, num: int, den: int) -> str:
    """``frames · den / num`` seconds as an xfade duration (microsecond option; 9 decimals is plenty)."""
    return f"{frames * den / num:.9f}".rstrip("0").rstrip(".")


def split(n: int) -> tuple[int, int]:
    """A window's halves: pre = n div 2 (before the cut), post = n − pre."""
    return n // 2, n - n // 2


def whip_radius(k: int, n: int, w: int, frac: float) -> int:
    """r_k = round_half_up(W · frac · sin(π (k + 0.5) / n)), clamped to [1, W div 2] (avgblur's sizeX
    range starts at 1). Same as tests/xfade_ref.whip_radius and the preview's gl.ts whipRadius."""
    r = math.floor(w * frac * math.sin(math.pi * (k + 0.5) / n) + 0.5)
    return max(1, min(r, w // 2))


def _prep(label: str, src: str, n: int, num: int, den: int, start: int = 0, flip: str = "") -> str:
    trim = f"trim=start_frame={start}:end_frame={n}" if start else f"trim=end_frame={n}"
    return f"{src}{trim},format=yuv444p,settb={den}/{num},setpts=N{',' + flip if flip else ''}[{label}]"


#: xfade transitions run mirrored: slideleft / slideup read one column / row out of bounds at k = 0
#: (p = 1), so they run as flip → slideright / slidedown → flip, which is the same picture everywhere else
#: (tests/xfade_ref.py) and exact at k = 0. Whip-left is the same under its blur (the box is symmetric).
MIRRORED = {"slideleft": ("slideright", "hflip"), "slideup": ("slidedown", "vflip")}


def _xfade_run(name: str) -> tuple[str, str]:
    """(xfade transition actually run, flip filter or "")."""
    return MIRRORED.get(name, (name, ""))


def _color(label: str, rgb_hex: str, frames: int, w: int, h: int, num: int, den: int) -> str:
    return (f"color=c=0x{rgb_hex.lstrip('#')}:s={w}x{h}:r={num}/{den},format=yuv444p,"
            f"trim=end_frame={frames},settb={den}/{num},setpts=N[{label}]")


def _half(k: int, num: int, den: int) -> str:
    """Time (k − 0.5)·den/num: a sendcmd there changes the filter exactly on frame k (§8 measurements)."""
    return f"{(k - 0.5) * den / num:.9f}"


def chunk_graph(kind: dict[str, Any], n: int, num: int, den: int, w: int, h: int, *, catalog: dict[str, Any],
                a_in: str = "[0:v]", b_in: str = "[1:v]", out: str = "v", tag: str = "") -> str:
    """The filtergraph of one transition chunk of ``n`` frames at ``num/den`` and ``w × h`` (docs/05 §8.5).

    `kind` is the catalog entry. Inputs `a_in` / `b_in` give at least n frames of A and B (window frames
    0 … n − 1); the output label `out` carries exactly n yuv444p frames. `tag` prefixes every inner label
    (and the whip's avgblur instance name, so a sendcmd never reaches another chunk's filter); with the
    defaults the string is the one tools/parity/chunks.py runs against the numpy reference."""
    if n < 1:
        raise ValueError("n must be >= 1")
    exp = kind["export"]
    dur = seconds(n, num, den)
    L = lambda s: f"{tag}{s}"  # noqa: E731
    if exp.startswith("xfade:"):
        name, flip = _xfade_run(exp[6:])
        back = f",{flip}" if flip else ""
        return (f"{_prep(L('a'), a_in, n, num, den, flip=flip)};{_prep(L('b'), b_in, n, num, den, flip=flip)};"
                f"[{L('a')}][{L('b')}]xfade=transition={name}:duration={dur}:offset=0{back},format=yuv444p[{out}]")
    if exp == "flash":
        if n < 2:
            raise ValueError("flash needs n >= 2 (pre = n div 2 frames to white, post = n - pre from white)")
        pre, post = split(n)
        color = catalog["transitions"]["flash_color"]
        return ";".join([
            _prep(L("a"), a_in, pre, num, den), _color(L("w1"), color, pre, w, h, num, den),
            f"[{L('a')}][{L('w1')}]xfade=transition=fade:duration={seconds(pre, num, den)}:offset=0[{L('x1')}]",
            _prep(L("b"), b_in, n, num, den, start=pre), _color(L("w2"), color, post, w, h, num, den),
            f"[{L('w2')}][{L('b')}]xfade=transition=fade:duration={seconds(post, num, den)}:offset=0[{L('x2')}]",
            f"[{L('x1')}][{L('x2')}]concat=n=2:v=1:a=0,settb={den}/{num},setpts=N,format=yuv444p[{out}]"])
    if exp == "zoomout":
        rev = f"reverse,settb={den}/{num},setpts=N"
        return (f"{_prep(L('a0'), a_in, n, num, den)};{_prep(L('b0'), b_in, n, num, den)};"
                f"[{L('a0')}]{rev}[{L('ar')}];[{L('b0')}]{rev}[{L('br')}];"
                f"[{L('br')}][{L('ar')}]xfade=transition=zoomin:duration={dur}:offset=0,{rev},format=yuv444p[{out}]")
    if exp.startswith("whip:"):
        frac = float(catalog["transitions"]["whip_blur_frac"])
        radii = [whip_radius(k, n, w, frac) for k in range(n)]
        inst = f"avgblur@whip{tag}"
        cmds = ";".join(f"{_half(k, num, den)} {inst} sizeX {radii[k]}" for k in range(1, n) if radii[k] != radii[k - 1])
        send = f"sendcmd=c='{cmds}'," if cmds else ""
        name, flip = _xfade_run(exp[5:])
        back = f"{flip}," if flip else ""
        return (f"{_prep(L('a'), a_in, n, num, den, flip=flip)};{_prep(L('b'), b_in, n, num, den, flip=flip)};"
                f"[{L('a')}][{L('b')}]xfade=transition={name}:duration={dur}:offset=0,{back}{send}"
                f"{inst}=sizeX={radii[0]}:sizeY={WHIP_SIZE_Y},format=yuv444p[{out}]")
    raise ValueError(f"no chunk graph for export {exp!r} ({kind.get('id')})")


#: avgblur's vertical radius under a whip: 1 = three rows, the smallest (sizeY 0 means "same as sizeX").
WHIP_SIZE_Y = 1


def kind_filters(kind: dict[str, Any]) -> set[str]:
    """The filters a kind's chunk uses (smoke lists, LGPL test)."""
    exp = kind["export"]
    base = {"trim", "format", "settb", "setpts", "xfade"}
    if exp == "flash":
        return base | {"color", "concat"}
    if exp == "zoomout":
        return base | {"reverse"}
    if exp.startswith("whip:"):
        return base | {"sendcmd", "avgblur"} | ({_xfade_run(exp[5:])[1]} - {""})
    if exp.startswith("xfade:"):
        return base | ({_xfade_run(exp[6:])[1]} - {""})
    return base


def xfade_name(kind: dict[str, Any]) -> str:
    """The xfade transition a kind runs (for flash, zoom out and whip: the one underneath; for the
    mirrored slideleft / slideup: slideright / slidedown)."""
    exp = kind["export"]
    if exp.startswith("xfade:"):
        return _xfade_run(exp[6:])[0]
    if exp.startswith("whip:"):
        return _xfade_run(exp[5:])[0]
    return {"flash": "fade", "zoomout": "zoomin"}[exp]


def kinds_by_id(catalog: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {k["id"]: k for k in catalog["transitions"]["kinds"]}


# ------------------------------------------------------------------------------------ the frame pick

@dataclass(frozen=True)
class Part:
    """`frames` output frames of one clip from fractional source frame `s0` at `speed`. A ramped part
    (T4) lists the source frame of every output slot in `src_frames`; a still shows source frame
    `start_frame` on every slot (a freeze frame)."""
    clip: str
    s0: float
    speed: float
    frames: int
    crop: tuple[int, int, int, int]  # x, y, w, h
    src_frames: tuple[int, ...] | None = None
    still: bool = False
    #: T5: an imported video or image (its file; None = the recording). Stretched to the recording's
    #: size before the crop (the preview's crop maps the same way), picked by timestamp.
    path: str | None = None

    @property
    def start_frame(self) -> int:
        if self.src_frames:
            return self.src_frames[0]
        return math.floor(self.s0 + 1e-6)

    @property
    def last_frame(self) -> int:
        if self.src_frames:
            return self.src_frames[-1]
        if self.still:
            return self.start_frame
        return math.floor(self.s0 + (self.frames - 1) * self.speed + 1e-6)


def src_frame(s0: float, k: int, speed: float) -> int:
    """The source frame output slot k shows: floor(s0 + k·speed + 1e−6) (= the plan's srcFrame)."""
    return math.floor(s0 + k * speed + 1e-6)


def layer_part(layer: dict[str, Any], frames: int, back: int, num: int, den: int,
               asset_files: dict[str, str] | None = None) -> Part:
    """The part of `layer` (srcIn = VOD s at its span's f0) that starts `back` frames before f0. A
    ramped layer's `srcFrames` already list every frame it shows (window frames in a transition span),
    so `back` does not apply; nor to a still. An imported file's layer (`origin`) reads
    `asset_files[clip]`."""
    c = layer["crop"]
    crop = (c["x"], c["y"], c["w"], c["h"])
    path = None
    if layer.get("origin"):
        path = (asset_files or {}).get(layer["clip"])
        if not path:
            raise invalid(f"layer {layer.get('item')}.clip", "imported file not found")
    if layer.get("srcFrames"):
        sf = tuple(int(v) for v in layer["srcFrames"])
        return Part(layer["clip"], float(sf[0]), float(layer.get("speed", 1.0)), frames, crop, src_frames=sf, path=path)
    if layer.get("still"):
        return Part(layer["clip"], layer["srcIn"] * num / den, 0.0, frames, crop, still=True, path=path)
    s0 = layer["srcIn"] * num / den - back * layer["speed"]
    return Part(layer["clip"], s0, float(layer["speed"]), frames, crop, path=path)


def input_args(part: Part, vod_path: str, num: int, den: int, threads: int = 2) -> list[str]:
    """An accurate seek half a frame before the part's first source frame: past frame start − 1 and
    before frame start whether the file's timestamps are exact or rounded to the millisecond. `-t`
    reads a few frames past the last one needed."""
    ss = max(0.0, (part.start_frame - 0.5) * den / num)
    t = (part.last_frame - part.start_frame + 3) * den / num
    if part.path:
        t += 0.5  # an imported file's own (possibly lower) frame rate: the fps filter needs a frame past the end
    return ["-threads", str(threads), "-ss", f"{ss:.6f}", "-t", f"{t:.6f}", "-i", part.path or vod_path]


def fit_src(part: Part, src_w: int, src_h: int) -> str:
    """An imported file stretched to the recording's size (the crop is in recording px), else nothing."""
    return f"scale={src_w}:{src_h}:flags=bicubic,setsar=1," if part.path else ""


def ramp_pts(src_frames: tuple[int, ...] | list[int]) -> str:
    """The step sum of a ramped part (docs/05 §9.1 "Ramp video"): decoded frame N (source frame
    start + N) gets k_first = #{k : srcFrames[k] < start + N}, written as Σ c_v·lt(v, N) over the distinct
    relative values v (c_v slots each). `fps=round=down` then gives slot k the last frame with
    k_first ≤ k, which is exactly srcFrames[k]. A flat sum (the parser loops over +, no deep nesting)."""
    start = int(src_frames[0])
    counts: dict[int, int] = {}
    for v in src_frames:
        counts[int(v) - start] = counts.get(int(v) - start, 0) + 1
    terms = [f"lt({v},N)" if c == 1 else f"{c}*lt({v},N)" for v, c in sorted(counts.items())]
    return "+".join(terms)


def k_first(src_frames: list[int] | tuple[int, ...], n: int) -> int:
    """The first output slot of source frame n (what ramp_pts evaluates; tests)."""
    return sum(1 for v in src_frames if v < n)


def time_tail(part: Part, num: int, den: int, cfr: bool = True) -> str:
    """The frame pick after ``settb``: slot k of the output gets the part's source frame for k."""
    if part.still:
        stop = f",tpad=stop_mode=clone:stop={part.frames - 1}" if part.frames > 1 else ""
        return f"setpts=N,trim=end_frame=1{stop},setpts=N"
    if part.src_frames:
        return f"setpts='{ramp_pts(part.src_frames)}',fps={num}/{den}:round=down,trim=end_frame={part.frames}"
    if cfr:
        pts = f"setpts='max(0,ceil((N+{part.start_frame}-{part.s0!r})/{part.speed!r}-1e-6))'"
        return f"{pts},fps={num}/{den}:round=down,trim=end_frame={part.frames}"
    return f"setpts='(PTS-STARTPTS)/{part.speed!r}',fps={num}/{den}:round=near,trim=end_frame={part.frames}"


def pick_chain(part: Part, out_w: int, out_h: int, num: int, den: int, sharpen: str | None = None,
               cfr: bool = True, src_size: tuple[int, int] | None = None) -> str:
    """The filters from a decoded part to `part.frames` yuv444p frames at the output size (no labels).
    `src_size` = the recording's size (an imported file is stretched to it first)."""
    x, y, w, h = part.crop
    sharp = f",unsharp={sharpen}" if sharpen and out_h > h else ""
    fit = fit_src(part, *src_size) if src_size else ""
    head = (f"{fit}format=yuv444p,crop={w}:{h}:{x}:{y}:exact=1,scale={out_w}:{out_h}:flags=lanczos{sharp},"
            f"setsar=1,settb={den}/{num}")
    return f"{head},{time_tail(part, num, den, cfr)}"


def black_chain(frames: int, w: int, h: int, num: int, den: int) -> str:
    return (f"color=c=black:s={w}x{h}:r={num}/{den},format=yuv444p,setsar=1,trim=end_frame={frames},"
            f"settb={den}/{num},setpts=N")


# ----------------------------------------------------------------------------------------- the graph

@dataclass
class VideoGraph:
    """One format's ffmpeg inputs (in order) and filter graph; the output label is `[vout]`."""
    inputs: list[list[str]] = field(default_factory=list)
    graph: str = ""
    frames: int = 0
    parts: list[Part] = field(default_factory=list)
    #: Parts that use the timestamp chain (a non-CFR stretch or a VFR recording).
    timestamp_parts: int = 0
    #: Index of the sprite input, or None when the format has no text.
    gfx_input: int | None = None

    @property
    def n_inputs(self) -> int:
        return len(self.inputs)


# ------------------------------------------------------------------------- T4 colour and effect maths

def exposure_contrast_lut(ev: float, contrast: float) -> list[int]:
    """lutrgb's table for exposure + contrast (what the shader copies): out = trunc(clip((v·2^ev − 127.5)·c
    + 128, 0, 255)), i.e. round half up of (v·2^ev − 127.5)·c + 127.5, clamped (vf_lut.c casts to int)."""
    e = 2.0 ** ev
    return [int(min(255.0, max(0.0, (v * e - 127.5) * contrast + 128.0))) for v in range(256)]


def _ec_expr(ev: float, contrast: float) -> str:
    return f"clip((val*{2.0 ** ev!r}-127.5)*{float(contrast)!r}+128,0,255)"


def saturation_matrix(sat: float) -> list[list[float]]:
    """colorchannelmixer rows for saturation `sat` about BT.709 luma: out = Y + (in − Y)·sat."""
    w = (0.2126, 0.7152, 0.0722)
    return [[(sat if i == j else 0.0) + w[j] * (1.0 - sat) for j in range(3)] for i in range(3)]


def glow_lut(thr: int) -> list[int]:
    """The glow's highlight pass on luma: trunc(clip((v − thr)·255 / (255 − thr), 0, 255))."""
    g = 255.0 / (255 - thr)
    return [int(min(255.0, max(0.0, (v - thr) * g))) for v in range(256)]


def filter_path(path: str | Path) -> str:
    r"""A file path as a filter option inside a filtergraph: forward slashes, escaped for the option
    parser (\ ' :) and then for the graph parser (\ ' [ ] , ;). Works with Windows drive letters."""
    def esc(t: str, chars: str) -> str:
        return "".join("\\" + c if c in chars else c for c in t)
    return esc(esc(Path(path).as_posix(), "\\':"), "\\'[],;")


def is_plain(layer: dict[str, Any]) -> bool:
    """A T3-style layer: the whole frame, no transform, colour, mask or background."""
    return not any(k in layer for k in ("tf", "bg", "mask")) and color_is_neutral(layer.get("color"))


def color_is_neutral(c: dict[str, Any] | None) -> bool:
    return (not c or ((c.get("look") is None or not c.get("strength")) and c.get("exposure", 0) == 0
                      and c.get("contrast", 1) == 1 and c.get("saturation", 1) == 1))


def span_layers(s: dict[str, Any]) -> list[dict[str, Any]]:
    return list(s["layers"]) if "layers" in s else [s["layer"]]


# ----------------------------------------------------------------------------------------- the graph

def build_video(plan: dict[str, Any], *, catalog: dict[str, Any], vod_path: str,
                gfx_list: str | None = None, sharpen: str | None = None,
                cfr: Callable[[Part], bool] | None = None, out_label: str = "vout",
                stage_dir: str | Path | None = None, looks_dir: str | Path | None = None,
                asset_files: dict[str, str] | None = None) -> VideoGraph:
    """The format's whole video graph from its (checked) plan. `gfx_list` is the ffconcat file of its
    sprites (None: no text). `cfr(part)` says whether a part's packets are CFR (default: all are, unless
    the recording is VFR). `asset_files` = {asset id: file} for imported video / image layers (T5:
    stretched to the recording's size, picked by timestamp; an image is a still). `stage_dir` holds the plan's staged masks; `looks_dir` the .cube files
    (default: the package's data/looks).

    A v1 plan, and a v2 span whose one layer is plain (no transform, colour, mask or background, no
    effects), build exactly the T3 strings. Otherwise a span is composited (docs/05 §9.1 "Export"):
    each layer is picked (constant speed, ramp step sum or still), cropped (``crop … exact=1`` on
    yuv444p), coloured, then either scaled to the frame or transformed (``scale`` w / h, ``rotate``,
    opacity ``lutyuv a``, ``overlay`` x / y, each driven per frame by ``sendcmd``) and overlaid bottom to
    top on black (or on its blur-fit background); the span's effects run on that composite."""
    from . import looks as L
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    W, H = plan["out"]["w"], plan["out"]["h"]
    kinds = kinds_by_id(catalog)
    vfr = bool(plan["src"]["isVfr"])
    src_size = (int(plan["src"]["w"]), int(plan["src"]["h"]))
    lut_dir = Path(looks_dir) if looks_dir is not None else L.LOOKS_DIR
    g = VideoGraph(frames=plan["frames"])
    chains: list[str] = []
    labels: list[str] = []

    def add_input(part: Part) -> tuple[int, bool]:
        idx = len(g.inputs)
        g.inputs.append(input_args(part, vod_path, num, den))
        g.parts.append(part)
        timed = part.still or bool(part.src_frames)
        if part.path and not timed:
            return idx, False  # an imported file's own frame rate: the timestamp chain
        is_cfr = timed or ((not vfr) and (cfr(part) if cfr else True))
        if not is_cfr:
            g.timestamp_parts += 1
        return idx, is_cfr

    def add_part(part: Part, label: str) -> None:
        idx, is_cfr = add_input(part)
        chains.append(f"[{idx}:v:0]{pick_chain(part, W, H, num, den, sharpen, is_cfr, src_size)}[{label}]")

    def send(cmds: list[str]) -> str:
        return f"sendcmd=c='{';'.join(cmds)}'," if cmds else ""

    def changes(values: list[Any], target: str, fmt: Callable[[Any], str] = str) -> list[tuple[int, str]]:
        """(frame, command) where a per-frame value changes (the first value is in the filter's args)."""
        return [(k, f"{target} {fmt(values[k])}") for k in range(1, len(values)) if values[k] != values[k - 1]]

    def timed(cmds: list[tuple[int, str]]) -> list[str]:
        return [f"{_half(k, num, den)} {c}" for k, c in sorted(cmds, key=lambda kc: kc[0])]

    def color_chain(src: str, dst: str, c: dict[str, Any] | None, tag: str) -> None:
        """[src] → colour (§9.1 "Looks": gbrp bt709 → lutrgb → colorchannelmixer → lut3d at strength) → [dst]."""
        if color_is_neutral(c):
            chains.append(f"[{src}]null[{dst}]")
            return
        assert c is not None
        ops = ["scale=in_color_matrix=bt709:in_range=tv:out_range=pc", "format=gbrp"]
        if c["exposure"] != 0 or c["contrast"] != 1:
            e = _ec_expr(float(c["exposure"]), float(c["contrast"]))
            ops.append(f"lutrgb=r='{e}':g='{e}':b='{e}'")
        if c["saturation"] != 1:
            m = saturation_matrix(float(c["saturation"]))
            ops.append("colorchannelmixer=" + ":".join(f"{o}{i}={m[a][b]!r}" for a, o in enumerate("rgb")
                                                         for b, i in enumerate("rgb")))
        look = c.get("look")
        strength = float(c.get("strength", 0))
        tail = "scale=out_color_matrix=bt709:out_range=tv,format=yuv444p"
        if look is None or strength <= 0:
            chains.append(f"[{src}]{','.join(ops + [tail])}[{dst}]")
            return
        lut = f"lut3d=file={filter_path(lut_dir / f'{look}.cube')}:interp=trilinear"
        if strength >= 1:
            chains.append(f"[{src}]{','.join(ops + [lut, tail])}[{dst}]")
            return
        chains.append(f"[{src}]{','.join(ops)},split=2[{tag}o][{tag}i]")
        chains.append(f"[{tag}i]{lut}[{tag}l]")
        chains.append(f"[{tag}l][{tag}o]blend=all_mode=normal:all_opacity={strength!r},{tail}[{dst}]")

    def layer_into(lay: dict[str, Any], frames: int, back: int, tag: str, canvas: str | None) -> str:
        """Draw one layer (over `canvas`, or as the bottom); returns the new composite's label."""
        part = layer_part(lay, frames, back, num, den, asset_files)
        if canvas is None and is_plain(lay):
            add_part(part, f"{tag}o")
            return f"{tag}o"
        idx, is_cfr = add_input(part)
        x, y, w, h = part.crop
        chains.append(f"[{idx}:v:0]{fit_src(part, *src_size)}format=yuv444p,settb={den}/{num},"
                      f"{time_tail(part, num, den, is_cfr)}[{tag}p]")
        src = f"{tag}p"
        if "bg" in lay:
            bg = lay["bg"]
            chains.append(f"[{tag}p]split=2[{tag}ps][{tag}pf]")
            src = f"{tag}pf"
            c = bg["crop"]
            chains.append(f"[{tag}ps]crop={c['w']}:{c['h']}:{c['x']}:{c['y']}:exact=1[{tag}bc]")
            color_chain(f"{tag}bc", f"{tag}bk", lay.get("color"), f"{tag}bk")
            r = int(bg["r"])
            out = f"{tag}bg"
            chains.append(f"[{tag}bk]scale={W}:{H}:flags=bilinear,setsar=1,avgblur=sizeX={r}:sizeY={r},"
                          f"avgblur=sizeX={r}:sizeY={r},lutyuv=y='clip(val-{int(bg['dark'])},0,255)'[{out}]")
            if canvas is None:
                canvas = out
            else:
                chains.append(f"[{canvas}][{out}]overlay=0:0:format=yuv444:eof_action=endall[{tag}cb]")
                canvas = f"{tag}cb"
        chains.append(f"[{src}]crop={w}:{h}:{x}:{y}:exact=1[{tag}c]")
        color_chain(f"{tag}c", f"{tag}k", lay.get("color"), f"{tag}k")
        tf = lay.get("tf")
        if tf is None:
            sharp = f",unsharp={sharpen}" if sharpen and H > h else ""
            chains.append(f"[{tag}k]scale={W}:{H}:flags=lanczos{sharp},setsar=1[{tag}f]")
            if canvas is None:
                return f"{tag}f"
            chains.append(f"[{canvas}][{tag}f]overlay=0:0:format=yuv444:eof_action=endall[{tag}o]")
            return f"{tag}o"
        if canvas is None:
            chains.append(f"{black_chain(frames, W, H, num, den)}[{tag}b]")
            canvas = f"{tag}b"
        ws, hs = series(tf["w"], frames), series(tf["h"], frames)
        xs, ys = series(tf["x"], frames), series(tf["y"], frames)
        rots, ops = series(tf["rot"], frames), series(tf["opacity"], frames)
        rotated = any(r != 0 for r in rots)
        faded = any(o < 1 for o in ops)
        mask = lay.get("mask")
        if rotated:
            d = max(math.ceil(math.hypot(a, b)) for a, b in zip(ws, hs))
            d += (d % 2) + 2                                        # even, one pixel of margin each side
            xs = [x_ - (d - w_) // 2 for x_, w_ in zip(xs, ws)]
            ys = [y_ - (d - h_) // 2 for y_, h_ in zip(ys, hs)]
        cmds = changes(ws, f"scale@{tag}s w") + changes(hs, f"scale@{tag}s h")
        cmds += changes(xs, f"overlay@{tag}v x") + changes(ys, f"overlay@{tag}v y")
        rad = lambda deg: repr(deg * math.pi / 180.0)  # noqa: E731
        if rotated:
            cmds += changes(rots, f"rotate@{tag}r a", rad)
        if faded:
            cmds += changes(ops, f"lutyuv@{tag}a a", lambda o: f"val*{float(o)!r}")
        alpha = rotated or faded or bool(mask)
        head = f"[{tag}k]{send(timed(cmds))}scale@{tag}s={ws[0]}:{hs[0]}:flags=bilinear,setsar=1"
        head += ",format=yuva444p" if alpha else ""
        cur = f"{tag}s"
        chains.append(f"{head}[{cur}]")
        if mask:
            if stage_dir is None or not (Path(stage_dir) / mask).is_file():
                raise invalid(f"{tag}.mask", "not staged")
            mi = len(g.inputs)
            g.inputs.append(["-i", str(Path(stage_dir) / mask)])
            stop = f",tpad=stop_mode=clone:stop={frames - 1}" if frames > 1 else ""
            chains.append(f"[{mi}:v:0]format=gray,scale={ws[0]}:{hs[0]}:flags=bilinear,setsar=1,settb={den}/{num},"
                          f"setpts=N,trim=end_frame=1{stop},setpts=N[{tag}m]")
            chains.append(f"[{cur}][{tag}m]alphamerge[{tag}am]")
            cur = f"{tag}am"
        tail = []
        if rotated:
            tail.append(f"rotate@{tag}r=a={rad(rots[0])}:ow={d}:oh={d}:c=none:bilinear=1")
        if faded:
            tail.append(f"lutyuv@{tag}a=a='val*{float(ops[0])!r}'")
        if tail:
            chains.append(f"[{cur}]{','.join(tail)}[{tag}t]")
            cur = f"{tag}t"
        chains.append(f"[{canvas}][{cur}]overlay@{tag}v=x={xs[0]}:y={ys[0]}:format=yuv444:eof_action=endall[{tag}o]")
        return f"{tag}o"

    # Layer overlays use eof_action=endall: both inputs carry exactly the span's frames, and with `pass`
    # the pinned n8.1.3 hung about 1 run in 30 when a later span held an overlay (its scheduler kept
    # the wrong decoder choked); endall: 0 hangs in 100 runs of the same graphs.
    def composite(layers: list[dict[str, Any]], frames: int, back: int, tag: str, canvas: str | None = None) -> str:
        for j, lay in enumerate(layers):
            canvas = layer_into(lay, frames, back, f"{tag}l{j}", canvas)
        assert canvas is not None
        return canvas

    def effects(fx: list[dict[str, Any]], src: str, frames: int, tag: str) -> str:
        """The span's effects on its composite, in order (docs/05 §9.1: shake, blur, glow, RGB split)."""
        for j, e in enumerate(fx):
            t = f"{tag}x{j}"
            k = e["fx"]
            if k == "shake":
                xs, ys = series(e["x"], frames), series(e["y"], frames)
                cmds = changes(xs, f"crop@{t} x") + changes(ys, f"crop@{t} y")
                chains.append(f"[{src}]scale={e['w']}:{e['h']}:flags=bilinear,setsar=1,{send(timed(cmds))}"
                              f"crop@{t}={W}:{H}:{xs[0]}:{ys[0]}:exact=1[{t}]")
            elif k == "blur":
                rs = series(e["r"], frames)
                cmds = []
                for inst in ("a", "b"):
                    cmds += changes([max(1, r) for r in rs], f"avgblur@{t}{inst} sizeX")
                    cmds += changes([max(1, r) for r in rs], f"avgblur@{t}{inst} sizeY")
                    cmds += changes([15 if r else 0 for r in rs], f"avgblur@{t}{inst} planes")
                r0, p0 = max(1, rs[0]), 15 if rs[0] else 0
                chains.append(f"[{src}]{send(timed(cmds))}avgblur@{t}a=sizeX={r0}:sizeY={r0}:planes={p0},"
                              f"avgblur@{t}b=sizeX={r0}:sizeY={r0}:planes={p0}[{t}]")
            elif k == "glow":
                os_ = series(e["o"], frames)
                thr, r = int(e["thr"]), int(e["r"])
                cmds = changes(os_, f"blend@{t} c0_opacity", lambda o: repr(float(o)))
                chains.append(f"[{src}]split=2[{t}0][{t}1]")
                chains.append(f"[{t}1]lutyuv=y='clip((val-{thr})*{255.0 / (255 - thr)!r},0,255)':u=128:v=128,"
                              f"avgblur=sizeX={r}:sizeY={r},avgblur=sizeX={r}:sizeY={r}[{t}2]")
                chains.append(f"[{t}0]{send(timed(cmds))}null[{t}3]")
                chains.append(f"[{t}3][{t}2]blend@{t}=c0_mode=addition:c0_opacity={float(os_[0])!r}:"
                              f"c1_mode=normal:c1_opacity=1:c2_mode=normal:c2_opacity=1[{t}]")
            else:
                ds = series(e["d"], frames)
                cmds = changes([-d for d in ds], f"rgbashift@{t} rh") + changes(ds, f"rgbashift@{t} bh")
                chains.append(f"[{src}]scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=gbrp,"
                              f"{send(timed(cmds))}rgbashift@{t}=rh={-ds[0]}:bh={ds[0]}:edge=smear,"
                              f"scale=out_color_matrix=bt709:out_range=tv,format=yuv444p[{t}]")
            src = t
        return src

    def finish(src: str, label: str, extra: str = "") -> None:
        chains.append(f"[{src}]{extra or 'null'}[{label}]")

    for i, s in enumerate(plan["video"]):
        m = s["f1"] - s["f0"]
        label = f"p{i}"
        fx = s.get("fx") or []
        if s["t"] == "black":
            chains.append(f"{black_chain(m, W, H, num, den)}[{label}]")
        elif s["t"] == "clip":
            layers = span_layers(s)
            if len(layers) == 1 and is_plain(layers[0]) and not fx:
                add_part(layer_part(layers[0], m, 0, num, den, asset_files), label)
            else:
                out = effects(fx, composite(layers, m, 0, f"c{i}"), m, f"c{i}")
                finish(out, label)
        else:
            n, back = s["n"], s["f0"] - s["w0"]
            tag = f"t{i}"
            uppers = s.get("layers") or []
            edge = s["a"] == BLACK or s["b"] == BLACK
            sides = []
            for side in ("a", "b"):
                lab = f"{tag}{side}in"
                if s[side] == BLACK:
                    chains.append(f"{black_chain(n, W, H, num, den)}[{lab}]")
                else:
                    lay = s[side]
                    own = uppers if edge else []          # an edge fade fades the whole composite
                    if is_plain(lay) and not own and not (edge and fx):
                        add_part(layer_part(lay, n, back, num, den, asset_files), lab)
                    else:
                        out = composite([lay, *own], n, back, f"{tag}{side}")
                        if edge:
                            out = effects(fx, out, n, f"{tag}{side}")
                        finish(out, lab)
                sides.append(f"[{lab}]")
            full = back == 0 and m == n
            post = (not edge) and (uppers or fx)
            out = label if full and not post else f"{tag}v"
            chains.append(chunk_graph(kinds[s["kind"]], n, num, den, W, H, catalog=catalog,
                                      a_in=sides[0], b_in=sides[1], out=out, tag=tag))
            if post:
                res = effects(fx, composite(uppers, n, back, f"{tag}u", out) if uppers else out, n, f"{tag}u")
                if full:
                    finish(res, label)
                out = res
            if not full:
                chains.append(f"[{out}]trim=start_frame={back}:end_frame={back + m},settb={den}/{num},setpts=N[{label}]")
        labels.append(f"[{label}]")
    cat = f"{''.join(labels)}concat=n={len(labels)}:v=1:a=0,settb={den}/{num},setpts=N"
    if gfx_list is not None:
        g.gfx_input = len(g.inputs)
        # `option framerate` needs safe=0; the names in the list are bare stage names (STAGE_NAME_RE).
        g.inputs.append(["-f", "concat", "-safe", "0", "-i", gfx_list])
        chains.append(f"{cat}[cat]")
        chains.append(f"[{g.gfx_input}:v:0]fps={num}/{den},scale=in_range=pc:out_range=tv:out_color_matrix=bt709,"
                      f"format=yuva444p[gfx]")
        chains.append(f"[cat][gfx]overlay=0:0:format=yuv444:eof_action=pass,format=yuv420p[{out_label}]")
    else:
        chains.append(f"{cat},format=yuv420p[{out_label}]")
    g.graph = ";\n".join(chains) + "\n"
    return g


def ffconcat(gfx: dict[str, Any]) -> str:
    """The ffconcat list of a sprite manifest: one entry per run, ``option framerate num/den`` on each
    (frame-exact durations; without it the image demuxer rounds to 1/25 s). Names are bare stage names,
    so the list sits in the stage folder and needs no quoting."""
    num, den = gfx["rate"]["num"], gfx["rate"]["den"]
    lines = ["ffconcat version 1.0"]
    for r in gfx["runs"]:
        lines += [f"file {r['file']}", f"option framerate {num}/{den}", f"duration {(r['f1'] - r['f0']) * den / num:.9f}"]
    # The last picture once more, at the montage's end: an image yields one frame, and `fps` only fills
    # up to the next frame it sees, so without it the last run would last one frame. That extra frame
    # sits past the last video frame (overlay drops it).
    lines += [f"file {gfx['runs'][-1]['file']}", f"option framerate {num}/{den}"]
    return "\n".join(lines) + "\n"


def cfr_ok(pts: list[float] | Any, part: Part, num: int, den: int) -> bool:
    """Whether the packets around a part are CFR: in [start − ½, last + ½] frames there are exactly
    (last − start + 1) packets, (last_pts − first_pts) × rate + 1 of them, one per frame step."""
    rate = num / den
    lo, hi = (part.start_frame - 0.5) / rate, (part.last_frame + 0.5) / rate
    sel = [float(t) for t in pts if lo <= float(t) < hi]
    want = part.last_frame - part.start_frame + 1
    if len(sel) != want:
        return False
    if want == 1:
        return True
    if round((sel[-1] - sel[0]) * rate) + 1 != want:
        return False
    return all(0.5 / rate < b - a < 1.5 / rate for a, b in zip(sel, sel[1:]))


def output_name(game: str, frames: int, num: int, den: int, fmt: str) -> str:
    """`{Game}_Montage_{mm-ss}_{16x9|9x16}` (docs/05 §8.8; mm-ss = the montage's length)."""
    secs = int(round(frames * den / num))
    return f"{game}_Montage_{secs // 60:02d}-{secs % 60:02d}_{fmt}"


def write_script(path: Path, graph: str) -> Path:
    path.write_text(graph, encoding="utf-8")
    return path
