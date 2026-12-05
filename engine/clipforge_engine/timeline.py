"""The montage export's video graph, built from the app's render plan (docs/05 §8.3, §8.5, §8.8).

The app turns the project into one `RenderPlan` per format (app/src/editor/model/plan.ts); the live
preview draws it with WebGL, this module turns the same JSON into ONE ffmpeg filter graph:

- **Parts.** Every `clip` span is one input on the recording; every `trans` span is one input per side
  (a's tail, b's head) plus its §8.5 chunk; `black` spans are `color=black`. One ffmpeg run opens every
  decoder, so T3 refuses more than `limits.timeline_max_inputs` (48) inputs (TIMELINE_TOO_LONG).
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
#: The plan format the app sends (model/plan.ts PLAN_VERSION).
PLAN_VERSION = 1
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
               vod_duration: float | None = None, max_inputs: int | None = None) -> dict[str, Any]:
    """The checks of docs/05 §8.8 ("PLAN_INVALID {path, why}"): the schema, a gap-free cover of
    [0, frames), kinds in the catalog, the job's own clips, source times inside the recording. Returns
    the plan. TIMELINE_TOO_LONG {inputs, max} when it needs more decoders than `max_inputs`."""
    if not isinstance(plan, dict):
        raise invalid("", "not an object")
    if plan.get("v") != PLAN_VERSION:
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
        if clip_ids is not None and layer["clip"] not in clip_ids:
            raise invalid(f"{path}.clip", "not a clip of this job")
        if not _num(layer.get("srcIn")) or not _num(layer.get("speed")) or not 0 < layer["speed"] <= MAX_SPEED:
            raise invalid(path, "srcIn or speed")
        crop = layer.get("crop")
        if not (isinstance(crop, dict) and all(_int(crop.get(k)) and crop[k] >= 0 for k in "xywh")
                and crop["w"] >= 2 and crop["h"] >= 2 and crop["x"] + crop["w"] <= src["w"]
                and crop["y"] + crop["h"] <= src["h"]):
            raise invalid(f"{path}.crop", "outside the source")
        t_first = layer["srcIn"] - offset * layer["speed"] * den / num
        t_last = layer["srcIn"] + (count - offset) * layer["speed"] * den / num
        if t_first < -1e-6 or (end_s is not None and t_last > end_s + 1e-6):
            raise invalid(f"{path}.srcIn", "outside the recording")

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
            check_layer(f"{p}.layer", s.get("layer"), m, 0)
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
    if prev != frames:
        raise invalid("video", "does not cover the frames")
    for i, a in enumerate(plan["audio"]):
        p = f"audio[{i}]"
        if not isinstance(a, dict) or not isinstance(a.get("clip"), str):
            raise invalid(p, "sound")
        if clip_ids is not None and a["clip"] not in clip_ids:
            raise invalid(f"{p}.clip", "not a clip of this job")
        if not (_int(a.get("f0")) and _int(a.get("f1")) and 0 <= a["f0"] < a["f1"] <= frames):
            raise invalid(p, "frames")
        if not (_num(a.get("srcIn")) and a["srcIn"] >= 0 and _num(a.get("gain")) and 0 <= a["gain"] <= 16):
            raise invalid(p, "srcIn or gain")
        if not (_int(a.get("fadeIn")) and _int(a.get("fadeOut")) and a["fadeIn"] >= 0 and a["fadeOut"] >= 0):
            raise invalid(p, "fades")
        if a.get("curve") not in ("qsin", "cut"):
            raise invalid(f"{p}.curve", "unknown")
        if end_s is not None and a["srcIn"] + (a["f1"] - a["f0"]) * den / num > end_s + 1e-6:
            raise invalid(f"{p}.srcIn", "outside the recording")
    if max_inputs is not None:
        n_in = count_inputs(plan)
        if n_in > max_inputs:
            raise EngineError("TIMELINE_TOO_LONG", {"inputs": n_in, "max": max_inputs})
    return plan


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


def count_inputs(plan: dict[str, Any]) -> int:
    """Decoders the plan opens: one per clip span, one per non-black side of each transition span."""
    n = 0
    for s in plan["video"]:
        if s["t"] == "clip":
            n += 1
        elif s["t"] == "trans":
            n += (s["a"] != BLACK) + (s["b"] != BLACK)
    return n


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


def _prep(label: str, src: str, n: int, num: int, den: int, start: int = 0) -> str:
    trim = f"trim=start_frame={start}:end_frame={n}" if start else f"trim=end_frame={n}"
    return f"{src}{trim},format=yuv444p,settb={den}/{num},setpts=N[{label}]"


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
        return (f"{_prep(L('a'), a_in, n, num, den)};{_prep(L('b'), b_in, n, num, den)};"
                f"[{L('a')}][{L('b')}]xfade=transition={exp[6:]}:duration={dur}:offset=0,format=yuv444p[{out}]")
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
        return (f"{_prep(L('a'), a_in, n, num, den)};{_prep(L('b'), b_in, n, num, den)};"
                f"[{L('a')}][{L('b')}]xfade=transition={exp[5:]}:duration={dur}:offset=0,{send}"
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
        return base | {"sendcmd", "avgblur"}
    return base


def xfade_name(kind: dict[str, Any]) -> str:
    """The xfade transition a kind runs (for flash, zoom out and whip: the one underneath)."""
    exp = kind["export"]
    if exp.startswith("xfade:"):
        return exp[6:]
    if exp.startswith("whip:"):
        return exp[5:]
    return {"flash": "fade", "zoomout": "zoomin"}[exp]


def kinds_by_id(catalog: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {k["id"]: k for k in catalog["transitions"]["kinds"]}


# ------------------------------------------------------------------------------------ the frame pick

@dataclass(frozen=True)
class Part:
    """`frames` output frames of one clip from fractional source frame `s0` at `speed`."""
    clip: str
    s0: float
    speed: float
    frames: int
    crop: tuple[int, int, int, int]  # x, y, w, h

    @property
    def start_frame(self) -> int:
        return math.floor(self.s0 + 1e-6)

    @property
    def last_frame(self) -> int:
        return math.floor(self.s0 + (self.frames - 1) * self.speed + 1e-6)


def src_frame(s0: float, k: int, speed: float) -> int:
    """The source frame output slot k shows: floor(s0 + k·speed + 1e−6) (= the plan's srcFrame)."""
    return math.floor(s0 + k * speed + 1e-6)


def layer_part(layer: dict[str, Any], frames: int, back: int, num: int, den: int) -> Part:
    """The part of `layer` (srcIn = VOD s at its span's f0) that starts `back` frames before f0."""
    s0 = layer["srcIn"] * num / den - back * layer["speed"]
    c = layer["crop"]
    return Part(layer["clip"], s0, float(layer["speed"]), frames, (c["x"], c["y"], c["w"], c["h"]))


def input_args(part: Part, vod_path: str, num: int, den: int, threads: int = 2) -> list[str]:
    """An accurate seek half a frame before the part's first source frame: past frame start − 1 and
    before frame start whether the file's timestamps are exact or rounded to the millisecond. `-t`
    reads a few frames past the last one needed."""
    ss = max(0.0, (part.start_frame - 0.5) * den / num)
    t = (part.last_frame - part.start_frame + 3) * den / num
    return ["-threads", str(threads), "-ss", f"{ss:.6f}", "-t", f"{t:.6f}", "-i", vod_path]


def pick_chain(part: Part, out_w: int, out_h: int, num: int, den: int, sharpen: str | None = None,
               cfr: bool = True) -> str:
    """The filters from a decoded part to `part.frames` yuv444p frames at the output size (no labels)."""
    x, y, w, h = part.crop
    sharp = f",unsharp={sharpen}" if sharpen and out_h > h else ""
    head = (f"format=yuv444p,crop={w}:{h}:{x}:{y}:exact=1,scale={out_w}:{out_h}:flags=lanczos{sharp},"
            f"setsar=1,settb={den}/{num}")
    if cfr:
        pts = f"setpts='max(0,ceil((N+{part.start_frame}-{part.s0!r})/{part.speed!r}-1e-6))'"
        return f"{head},{pts},fps={num}/{den}:round=down,trim=end_frame={part.frames}"
    return f"{head},setpts='(PTS-STARTPTS)/{part.speed!r}',fps={num}/{den}:round=near,trim=end_frame={part.frames}"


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


def build_video(plan: dict[str, Any], *, catalog: dict[str, Any], vod_path: str,
                gfx_list: str | None = None, sharpen: str | None = None,
                cfr: Callable[[Part], bool] | None = None, out_label: str = "vout") -> VideoGraph:
    """The format's whole video graph from its (checked) plan. `gfx_list` is the ffconcat file of its
    sprites (None: no text). `cfr(part)` says whether a part's packets are CFR (default: all are, unless
    the recording is VFR)."""
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    W, H = plan["out"]["w"], plan["out"]["h"]
    kinds = kinds_by_id(catalog)
    vfr = bool(plan["src"]["isVfr"])
    g = VideoGraph(frames=plan["frames"])
    chains: list[str] = []
    labels: list[str] = []

    def add_part(part: Part, label: str) -> None:
        idx = len(g.inputs)
        g.inputs.append(input_args(part, vod_path, num, den))
        g.parts.append(part)
        is_cfr = (not vfr) and (cfr(part) if cfr else True)
        if not is_cfr:
            g.timestamp_parts += 1
        chains.append(f"[{idx}:v:0]{pick_chain(part, W, H, num, den, sharpen, is_cfr)}[{label}]")

    for i, s in enumerate(plan["video"]):
        m = s["f1"] - s["f0"]
        label = f"p{i}"
        if s["t"] == "black":
            chains.append(f"{black_chain(m, W, H, num, den)}[{label}]")
        elif s["t"] == "clip":
            add_part(layer_part(s["layer"], m, 0, num, den), label)
        else:
            n, back = s["n"], s["f0"] - s["w0"]
            tag = f"t{i}"
            sides = []
            for side in ("a", "b"):
                lab = f"{tag}{side}in"
                if s[side] == BLACK:
                    chains.append(f"{black_chain(n, W, H, num, den)}[{lab}]")
                else:
                    add_part(layer_part(s[side], n, back, num, den), lab)
                sides.append(f"[{lab}]")
            full = back == 0 and m == n
            out = label if full else f"{tag}v"
            chains.append(chunk_graph(kinds[s["kind"]], n, num, den, W, H, catalog=catalog,
                                      a_in=sides[0], b_in=sides[1], out=out, tag=tag))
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
