"""xfade_ref: the numpy reference for every catalog transition (docs/05 §8.5, Appendix A).

One reference, three consumers: the export (ffmpeg's xfade and the chunk graphs of §8.5), the WebGL
preview (package B's shaders) and this test suite. Every function copies the C code of FFmpeg's
``vf_xfade.c`` / ``vf_avgblur.c`` operation by operation, in float32, because that is what makes the
result bit-exact on 8-bit 4:4:4 (the source of these two files is the same in 6.1.1 and n8.1.3 for every
transition the catalog uses; only vertopen / vertclose / horzopen / horzclose changed, and we use none).

Conventions (all of them are load-bearing, see Appendix A):

* A picture is a planar ``(3, H, W)`` ``uint8`` array in yuv444p order (Y, U, V), BT.709 limited range.
  A is the outgoing clip, B the incoming one; frame k of a window of n frames shows ``A[k]`` and ``B[k]``.
* Progress is float32 and runs 1 → 1/n: ``xfade_p(k, n) = f32(1 − f32(k / n))``.
* ``mix(a, b, m) = a·m + b·(1 − m)`` and GLSL ``smoothstep``, both evaluated in float32.
* The output is truncated to an integer (C's float → uint8), never rounded.

Quirks copied on purpose:

* Dip backgrounds are full range: black (0, 127, 127), white (255, 127, 127). Fade-to-grey uses each
  picture's own luma with chroma 128.
* ``zoomin`` samples with ``ceil``; ``hblur`` is a one-sided box ``[x, x + size)`` whose count shrinks at
  the right edge; ``pixelize`` needs float32 progress (float64 puts it one step off at k = 9 of 15).
* ``slideleft`` / ``slideup`` read one column / row out of bounds at k = 0 (p = 1: ``zx = −W`` gives
  ``zz = W``). The reference wraps to column / row 0; since T4 the export runs those kinds mirrored
  (``hflip, slideright, hflip`` and ``vflip, slidedown, vflip``, timeline.MIRRORED), which is exactly this
  reference on every frame, k = 0 included, so no kind skips a frame any more.
* Whip = slide, then avgblur. FFmpeg's avgblur (6.x and 8.x) is ONE integer 2-D box pass, not two float
  passes: clamp-to-edge on all four sides, sum over ``(2·rx + 1) × (2·ry + 1)`` pixels, then
  ``floor(sum / area)`` through a lookup table. ``rx = min(r_k, W div 2)``, ``ry = min(1, H div 2)``.
* Flash is two plain fades: A → flash colour over ``pre = n div 2`` frames, then flash colour → B over
  ``post = n − pre`` frames (each with its own float32 progress).
* Zoom out = zoomin with the pictures swapped, played backwards: frame k = ``zoomin(B[k], A[k])`` at the
  progress of frame ``n − 1 − k``.

Pure numpy, no ffmpeg, no engine imports: ``tools/parity/`` loads this file by path so the Node parity
script can call it.
"""

from __future__ import annotations

import json
import math
from functools import lru_cache
from pathlib import Path
from typing import Callable

import numpy as np

f32 = np.float32
ONE, HALF, ZERO = f32(1), f32(0.5), f32(0)

#: The engine's catalog (the same file the app imports). Read by path so this module needs no engine import.
CATALOG_PATH = Path(__file__).resolve().parents[1] / "clipforge_engine" / "data" / "catalog.json"

#: Minimum RGB PSNR over every frame of a window, per catalog PSNR group (docs/05 §8.9).
THRESHOLDS_DB = {"G1": 45.0, "G2": 42.0, "G3": 40.0}

#: Kinds whose ffmpeg twin reads out of bounds at k = 0. Empty since T4 (the mirrored chunks); kept so
#: tools/parity/xfade_ref_cli.py and the Node parity script keep their field.
SKIP_K0: frozenset[str] = frozenset()

#: Dip backgrounds as xfade sets them for 8-bit YUV (vf_xfade.c config_output: max_value / 2 = 127).
DIP_BLACK = (0, 127, 127)
DIP_WHITE = (255, 127, 127)
#: Limited-range black for the edge fades (``color=black`` in yuv444p).
LIMITED_BLACK = (16, 128, 128)

Picture = np.ndarray          # (3, H, W) uint8
XfadeFn = Callable[[np.ndarray, np.ndarray, np.float32], np.ndarray]


# --------------------------------------------------------------------------------------------- catalog

@lru_cache(maxsize=1)
def catalog() -> dict:
    return json.loads(CATALOG_PATH.read_text(encoding="utf-8"))


def kinds() -> list[dict]:
    """The catalog's transition kinds, in catalog order (27)."""
    return list(catalog()["transitions"]["kinds"])


def kind(kind_id: str) -> dict:
    for k in catalog()["transitions"]["kinds"]:
        if k["id"] == kind_id:
            return k
    raise KeyError(f"unknown transition kind {kind_id!r}")


def threshold_db(kind_id: str) -> float:
    return THRESHOLDS_DB[kind(kind_id)["psnr"]]


# ------------------------------------------------------------------------------------------ primitives

def xfade_p(k: int, n: int) -> np.float32:
    """xfade's progress for frame k of n: ``1.f − (float)k / n`` (vf_xfade.c xfade_frame), clipped to [0, 1]."""
    if n <= 0:
        raise ValueError("n must be > 0")
    p = ONE - f32(f32(k) / f32(n))
    return f32(min(max(p, ZERO), ONE))


def mix(a, b, m):
    """vf_xfade.c ``mix``: ``a·m + b·(1 − m)`` in float32."""
    return a * m + b * (ONE - m)


def smoothstep(e0, e1, x):
    """vf_xfade.c ``smoothstep`` (GLSL's), float32; ``av_clipf`` is max-then-min."""
    e0, e1 = f32(e0), f32(e1)
    t = np.minimum(np.maximum((x - e0) / (e1 - e0), ZERO), ONE)
    return t * t * (f32(3) - f32(2) * t)


def to_u8(x) -> np.ndarray:
    """C's float → uint8 conversion: truncate toward zero."""
    return np.clip(np.trunc(np.asarray(x, dtype=np.float32)), 0, 255).astype(np.uint8)


def _planes(pic: Picture) -> np.ndarray:
    a = np.asarray(pic)
    if a.ndim != 3 or a.shape[0] != 3 or a.dtype != np.uint8:
        raise ValueError(f"expected a (3, H, W) uint8 yuv444p picture, got {a.shape} {a.dtype}")
    return a


def _grid(h: int, w: int) -> tuple[np.ndarray, np.ndarray]:
    yy, xx = np.mgrid[0:h, 0:w]
    return yy, xx


def _const(planes: tuple[int, int, int], h: int, w: int) -> np.ndarray:
    return np.broadcast_to(np.asarray(planes, dtype=np.float32).reshape(3, 1, 1), (3, h, w))


# ------------------------------------------------------------------------- the 23 xfade transitions used

def x_fade(a, b, p):
    return mix(a, b, p)


def x_wipeleft(a, b, p):
    _, h, w = a.shape
    z = int(f32(w) * p)
    xx = np.arange(w)[None, None, :]
    return np.where(xx > z, b, a)


def x_wiperight(a, b, p):
    _, h, w = a.shape
    z = int(f32(w) * (ONE - p))
    xx = np.arange(w)[None, None, :]
    return np.where(xx > z, a, b)


def x_wipeup(a, b, p):
    _, h, w = a.shape
    z = int(f32(h) * p)
    yy = np.arange(h)[None, :, None]
    return np.where(yy > z, b, a)


def x_wipedown(a, b, p):
    _, h, w = a.shape
    z = int(f32(h) * (ONE - p))
    yy = np.arange(h)[None, :, None]
    return np.where(yy > z, a, b)


def _shift(a, b, p, axis: int, sign: int, cover: bool):
    """slide* (A and B both move) and cover* (B moves over a still A). Index wrap is ((zx % n) + n) % n."""
    n = a.shape[axis]
    pz = (-p if sign < 0 else p) * f32(n)
    z = int(pz)                                   # C float → int truncates toward zero, as int() does
    idx = np.arange(n)
    zx = idx + z
    zz = zx % n                                   # Python's % is the safe wrap; C differs only at zx = −n
    inside = (zx >= 0) & (zx < n)
    shape = [1, 1, 1]
    shape[axis] = n
    inside = inside.reshape(shape)
    bz = np.take(b, zz, axis=axis)
    az = a if cover else np.take(a, zz, axis=axis)
    return np.where(inside, bz, az)


def x_slideleft(a, b, p):
    return _shift(a, b, p, 2, -1, False)


def x_slideright(a, b, p):
    return _shift(a, b, p, 2, +1, False)


def x_slideup(a, b, p):
    return _shift(a, b, p, 1, -1, False)


def x_slidedown(a, b, p):
    return _shift(a, b, p, 1, +1, False)


def x_coverleft(a, b, p):
    return _shift(a, b, p, 2, -1, True)


def x_coverright(a, b, p):
    return _shift(a, b, p, 2, +1, True)


def x_coverup(a, b, p):
    return _shift(a, b, p, 1, -1, True)


def x_coverdown(a, b, p):
    return _shift(a, b, p, 1, +1, True)


def x_smoothleft(a, b, p):
    _, h, w = a.shape
    xx = np.arange(w, dtype=np.float32)[None, None, :]
    smooth = (ONE + xx / f32(w)) - p * f32(2)
    return mix(b, a, smoothstep(0, 1, smooth))


def _hypot_field(h: int, w: int) -> tuple[np.ndarray, np.float32]:
    """hypotf(x − W/2, y − H/2) per pixel and hypotf(W/2, H/2), with C's integer W / 2 and H / 2."""
    yy, xx = _grid(h, w)
    d = np.hypot((xx - w // 2).astype(np.float64), (yy - h // 2).astype(np.float64)).astype(np.float32)
    z = f32(math.hypot(w // 2, h // 2))
    return d[None], z


def x_circleopen(a, b, p):
    _, h, w = a.shape
    d, z = _hypot_field(h, w)
    q = (p - HALF) * f32(3)
    return mix(a, b, smoothstep(0, 1, d / z + q))


def x_circleclose(a, b, p):
    _, h, w = a.shape
    d, z = _hypot_field(h, w)
    q = ((ONE - p) - HALF) * f32(3)
    return mix(b, a, smoothstep(0, 1, d / z + q))


def x_radial(a, b, p):
    """``atan2f(x − W/2, y − H/2) − (p − 0.5f)·(M_PI·2.5f)``: the subtraction runs in double (M_PI is a
    double) and is stored as float."""
    _, h, w = a.shape
    yy, xx = _grid(h, w)
    ang = np.arctan2((xx - w // 2).astype(np.float64), (yy - h // 2).astype(np.float64)).astype(np.float32)
    smooth = (ang.astype(np.float64) - float(p - HALF) * (math.pi * 2.5)).astype(np.float32)
    return mix(b, a, smoothstep(0, 1, smooth[None]))


def _dip(a, b, p, bg_a, bg_b):
    phase = f32(0.2)
    return mix(mix(a, bg_a, smoothstep(ONE - phase, 1, p)), mix(bg_b, b, smoothstep(phase, 1, p)), p)


def x_fadeblack(a, b, p):
    _, h, w = a.shape
    bg = _const(DIP_BLACK, h, w)
    return _dip(a, b, p, bg, bg)


def x_fadewhite(a, b, p):
    _, h, w = a.shape
    bg = _const(DIP_WHITE, h, w)
    return _dip(a, b, p, bg, bg)


def x_fadegrays(a, b, p):
    """YUV input: each picture's own grey is (its Y, 128, 128)."""
    _, h, w = a.shape
    mid = np.full((h, w), 128, np.float32)
    ga = np.stack([a[0], mid, mid])
    gb = np.stack([b[0], mid, mid])
    return _dip(a, b, p, ga, gb)


def x_pixelize(a, b, p):
    _, h, w = a.shape
    d = min(p, ONE - p)
    dist = f32(math.ceil(d * f32(50))) / f32(50)
    sq = f32(2) * dist * f32(min(w, h)) / f32(20)
    if dist > ZERO:
        xs = np.arange(w, dtype=np.float32)
        ys = np.arange(h, dtype=np.float32)
        sx = np.minimum((np.floor(xs / sq) + HALF) * sq, f32(w - 1)).astype(np.int64)
        sy = np.minimum((np.floor(ys / sq) + HALF) * sq, f32(h - 1)).astype(np.int64)
    else:
        sx, sy = np.arange(w), np.arange(h)
    pa = a[:, sy][:, :, sx]
    pb = b[:, sy][:, :, sx]
    return mix(pa, pb, p)


def _hbox_mean(row_planes: np.ndarray, size: int) -> np.ndarray:
    """Mean over ``[x, min(x + size, W))``. The C running float sums hold whole numbers below 2^24, so
    integer prefix sums give the same float32 values."""
    _, h, w = row_planes.shape
    s = np.zeros((3, h, w + 1), np.int64)
    np.cumsum(row_planes.astype(np.int64), axis=2, out=s[:, :, 1:])
    x = np.arange(w)
    end = np.minimum(x + size, w)
    total = (s[:, :, end] - s[:, :, x]).astype(np.float32)
    cnt = (end - x).astype(np.float32)
    return total / cnt


def x_hblur(a, b, p):
    _, h, w = a.shape
    prog = p * f32(2) if p <= HALF else (ONE - p) * f32(2)
    size = int(ONE + f32(w // 2) * prog)
    return mix(_hbox_mean(a, size), _hbox_mean(b, size), p)


def x_zoomin(a, b, p):
    _, h, w = a.shape
    fw, fh = f32(w), f32(h)
    zf = smoothstep(0.5, 1, p)
    u = np.arange(w, dtype=np.float32) / fw
    v = np.arange(h, dtype=np.float32) / fh
    u = HALF + ((u - HALF) * zf)
    v = HALF + ((v - HALF) * zf)
    iu = np.ceil(u * (fw - ONE)).astype(np.int64)
    iv = np.ceil(v * (fh - ONE)).astype(np.int64)
    zv = a[:, iv][:, :, iu]
    return mix(zv, b, smoothstep(0, 0.5, p))


#: xfade transition name → reference. Exactly the catalog's ``filters.xfade_names``.
XFADE: dict[str, XfadeFn] = {
    "fade": x_fade, "fadegrays": x_fadegrays, "fadeblack": x_fadeblack, "fadewhite": x_fadewhite,
    "wipeleft": x_wipeleft, "wiperight": x_wiperight, "wipeup": x_wipeup, "wipedown": x_wipedown,
    "smoothleft": x_smoothleft,
    "slideleft": x_slideleft, "slideright": x_slideright, "slideup": x_slideup, "slidedown": x_slidedown,
    "coverleft": x_coverleft, "coverright": x_coverright, "coverup": x_coverup, "coverdown": x_coverdown,
    "zoomin": x_zoomin, "circleopen": x_circleopen, "circleclose": x_circleclose, "radial": x_radial,
    "pixelize": x_pixelize, "hblur": x_hblur,
}


def xfade(name: str, a: Picture, b: Picture, p) -> np.ndarray:
    """One xfade frame: ``name`` at progress ``p`` (float32), A and B as uint8 yuv444p. Returns uint8."""
    fa = _planes(a).astype(np.float32)
    fb = _planes(b).astype(np.float32)
    if fa.shape != fb.shape:
        raise ValueError("A and B differ in size")
    return to_u8(XFADE[name](fa, fb, f32(p)))


# ------------------------------------------------------------------------------- avgblur and the whip

def avgblur(pic: Picture, size_x: int, size_y: int) -> np.ndarray:
    """FFmpeg avgblur on 8-bit yuv444p (vf_avgblur.c, 6.x and n8.1.3): radii clamped to W div 2 / H div 2,
    sizeY 0 means "same as sizeX", one clamp-to-edge integer box of (2rx + 1)(2ry + 1) pixels, floor."""
    a = _planes(pic)
    _, h, w = a.shape
    if size_x < 1:
        raise ValueError("avgblur sizeX must be >= 1 (the filter's own range)")
    ry = size_y if size_y > 0 else size_x
    rx = min(w // 2, size_x)
    ry = min(h // 2, ry)
    area = (2 * rx + 1) * (2 * ry + 1)
    pad = np.pad(a.astype(np.int64), ((0, 0), (ry, ry), (rx, rx)), mode="edge")
    s = np.zeros((3, h + 2 * ry + 1, w + 2 * rx + 1), np.int64)
    s[:, 1:, 1:] = pad.cumsum(axis=1).cumsum(axis=2)
    tot = (s[:, 2 * ry + 1:, 2 * rx + 1:] - s[:, :h, 2 * rx + 1:]
           - s[:, 2 * ry + 1:, :w] + s[:, :h, :w])
    return (tot // area).astype(np.uint8)


def round_half_up(x: float) -> int:
    """JS ``Math.round`` (the app computes the same radii): floor(x + 0.5)."""
    return int(math.floor(x + 0.5))


def whip_radius(k: int, n: int, w: int, frac: float | None = None) -> int:
    """avgblur sizeX for whip frame k: ``round(W·frac·sin(π(k + 0.5)/n))``, at least 1 (avgblur's own minimum),
    at most W div 2 (the filter clamps there too). ``frac`` defaults to the catalog's ``whip_blur_frac``."""
    if frac is None:
        frac = float(catalog()["transitions"]["whip_blur_frac"])
    r = round_half_up(w * frac * math.sin(math.pi * (k + 0.5) / n))
    return max(1, min(r, w // 2))


WHIP_SIZE_Y = 1


# --------------------------------------------------------------------------------- colours and frames

def hex_rgb(color: str) -> tuple[int, int, int]:
    c = color.lstrip("#")
    return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)


#: BT.709 limited-range matrix (Kr 0.2126, Kb 0.0722) used to turn the catalog's RGB colours into yuv444p and
#: to show yuv444p frames as RGB for the PSNR gates. Black and white land on (16|235, 128, 128) exactly.
_KR, _KB = 0.2126, 0.0722
_KG = 1.0 - _KR - _KB


def rgb_to_yuv709(rgb) -> np.ndarray:
    """(..., 3) RGB uint8 → (..., 3) limited-range BT.709 YUV, rounded to nearest."""
    c = np.asarray(rgb, dtype=np.float64) / 255.0
    r, g, b = c[..., 0], c[..., 1], c[..., 2]
    y = _KR * r + _KG * g + _KB * b
    u = (b - y) / (2 * (1 - _KB))
    v = (r - y) / (2 * (1 - _KR))
    out = np.stack([16 + 219 * y, 128 + 224 * u, 128 + 224 * v], axis=-1)
    return np.clip(np.floor(out + 0.5), 0, 255).astype(np.uint8)


def yuv709_to_rgb(yuv: Picture) -> np.ndarray:
    """(3, H, W) limited-range BT.709 yuv444p → (H, W, 3) RGB uint8, rounded to nearest and clipped."""
    a = _planes(yuv).astype(np.float64)
    y = (a[0] - 16) / 219
    u = (a[1] - 128) / 224
    v = (a[2] - 128) / 224
    r = y + 2 * (1 - _KR) * v
    b = y + 2 * (1 - _KB) * u
    g = (y - _KR * r - _KB * b) / _KG
    rgb = np.stack([r, g, b], axis=-1) * 255
    return np.clip(np.floor(rgb + 0.5), 0, 255).astype(np.uint8)


def solid(planes: tuple[int, int, int], h: int, w: int) -> np.ndarray:
    return np.ascontiguousarray(_const(planes, h, w)).astype(np.uint8)


def flash_yuv() -> tuple[int, int, int]:
    """The catalog's flash colour as yuv444p (white → 235, 128, 128)."""
    y, u, v = (int(c) for c in rgb_to_yuv709(hex_rgb(catalog()["transitions"]["flash_color"])))
    return y, u, v


def split(n: int) -> tuple[int, int]:
    """``pre = floor(n / 2)``, ``post = n − pre`` (docs/05 §8.2; the app's transitions.ts pre / post)."""
    pre = n // 2
    return pre, n - pre


def frame(kind_id: str, a: Picture, b: Picture, k: int, n: int) -> np.ndarray:
    """Frame k (0 … n − 1) of catalog transition ``kind_id`` over a window of n frames.

    ``a`` / ``b`` are A's and B's frames at the same window position k (an isolated chunk of n frames each,
    as the export builds it). Returns the uint8 yuv444p picture ffmpeg's chunk graph makes for that frame.
    """
    if not 0 <= k < n:
        raise ValueError(f"k={k} outside the window of {n} frames")
    exp = kind(kind_id)["export"]
    a, b = _planes(a), _planes(b)
    if exp.startswith("xfade:"):
        return xfade(exp[6:], a, b, xfade_p(k, n))
    if exp == "flash":
        pre, post = split(n)
        _, h, w = a.shape
        fl = solid(flash_yuv(), h, w)
        if k < pre:
            return xfade("fade", a, fl, xfade_p(k, pre))
        return xfade("fade", fl, b, xfade_p(k - pre, post))
    if exp == "zoomout":
        return xfade("zoomin", b, a, xfade_p(n - 1 - k, n))
    if exp.startswith("whip:"):
        _, h, w = a.shape
        slid = xfade(exp[5:], a, b, xfade_p(k, n))
        return avgblur(slid, whip_radius(k, n, w), WHIP_SIZE_Y)
    raise ValueError(f"no reference for export {exp!r} ({kind_id})")


def window(kind_id: str, a_frames, b_frames) -> np.ndarray:
    """Every frame of a window: ``a_frames`` / ``b_frames`` are (n, 3, H, W) uint8. Returns (n, 3, H, W)."""
    a_frames, b_frames = np.asarray(a_frames), np.asarray(b_frames)
    n = len(a_frames)
    if len(b_frames) != n:
        raise ValueError("A and B windows differ in length")
    return np.stack([frame(kind_id, a_frames[k], b_frames[k], k, n) for k in range(n)])


def edge_fade(side: str, pic: Picture, k: int, n: int) -> np.ndarray:
    """Edge fades (not kinds): xfade ``fade`` against limited black. ``in``: black → picture; ``out``: picture
    → black. ``pic`` is the clip's frame at window position k."""
    p = _planes(pic)
    _, h, w = p.shape
    blk = solid(LIMITED_BLACK, h, w)
    if side == "in":
        return xfade("fade", blk, p, xfade_p(k, n))
    if side == "out":
        return xfade("fade", p, blk, xfade_p(k, n))
    raise ValueError("side must be 'in' or 'out'")


# ------------------------------------------------------------------------------------- test pictures

@lru_cache(maxsize=16)
def _synthetic(n: int, h: int, w: int, pattern: int) -> np.ndarray:
    rng = np.random.default_rng(1234 + pattern)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.int32)
    out = np.empty((n, 3, h, w), np.uint8)
    for k in range(n):
        if pattern == 0:
            y = (xx * 255 // max(1, w - 1) + 7 * k) % 256
            y = np.where(((xx // 8 + yy // 8 + k) % 2) == 0, y, 255 - y)
            u = yy * 255 // max(1, h - 1)
            v = (128 + 100 * np.sin((xx + 3 * k) / 9.0)).astype(np.int32)
        else:
            y = (np.hypot(xx - w / 3 - k, yy - h / 2) * 3).astype(np.int32) % 256
            u = np.where(xx < w // 2, 40, 220)
            v = (xx + yy + 5 * k) % 256
        pic = np.stack([np.broadcast_to(c, (h, w)) for c in (y, u, v)]).astype(np.int16)
        pic += rng.integers(-12, 13, pic.shape, dtype=np.int16)
        out[k] = np.clip(pic, 0, 255).astype(np.uint8)
    out.setflags(write=False)
    return out


def synthetic_window(n: int, h: int, w: int, pattern: int) -> np.ndarray:
    """Deterministic (n, 3, H, W) uint8 yuv444p pictures for parity checks (no media files, nothing random
    between runs: numpy's PCG64 with a fixed seed). Pattern 0 = moving ramps under a checker with a chroma
    wave; pattern 1 = rings, a hard chroma split and a diagonal ramp. Both add ±12 levels of noise and use the
    full 0 … 255 range, so wipe edges, box sums, truncation and clipping all get exercised. Cached; the
    returned array is a writable copy."""
    return _synthetic(n, h, w, pattern).copy()


# ------------------------------------------------------------------------------------------- metrics

def psnr(x, y, peak: float = 255.0) -> float:
    """PSNR in dB over every sample; ``inf`` when identical."""
    d = np.asarray(x, dtype=np.float64) - np.asarray(y, dtype=np.float64)
    mse = float(np.mean(d * d))
    return math.inf if mse == 0 else 10.0 * math.log10(peak * peak / mse)


def psnr_rgb(yuv_x: Picture, yuv_y: Picture) -> float:
    """§8.9's gates are RGB: both pictures through the same BT.709 limited → RGB conversion."""
    if np.array_equal(yuv_x, yuv_y):
        return math.inf
    return psnr(yuv709_to_rgb(yuv_x), yuv709_to_rgb(yuv_y))
