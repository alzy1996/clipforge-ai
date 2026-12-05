"""tests/xfade_ref.py against the real ffmpeg (docs/05 §8.5, §8.9, Appendix A).

For each of the 27 catalog kinds, two synthetic windows go through the kind's export chunk (xfade and the
§8.5 chains for flash, zoom out and whip) and every output frame is compared with the numpy reference:
RGB PSNR at or above the kind's §8.9 group (G1 45 dB, G2 42 dB, G3 40 dB) and at most 1 level off in any
Y, U or V sample. On the host 6.1.1 and the pinned BtbN n8.1.3 every kind is bit-exact except Clock
(``radial``), where glibc's ``atan2f`` is 1 ULP off a correctly rounded result on a handful of pixels.

The ffmpeg used is the engine's own lookup (env CLIPFORGE_FFMPEG, so CI can point it at the shipped
n8.1.3, then PATH). A kind whose filters or xfade name this ffmpeg lacks is skipped with the reason.

The chunk graphs come from ``tools/parity/chunks.py``, which hands each kind to ``timeline.chunk_graph``
(the graph the montage export runs).
"""

from __future__ import annotations

import importlib.util
import math
import re
import sys
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine.core import load_catalog

from .. import xfade_ref as R

ROOT = Path(__file__).resolve().parents[3]


def _load_chunks():
    name = "clipforge_parity_chunks"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, ROOT / "tools" / "parity" / "chunks.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


C = _load_chunks()
KIND_IDS = [k["id"] for k in R.kinds()]
#: §8.9's 1080p subset (int boundaries and box widths scale with W, H).
HD_KINDS = ["fade", "wipeL", "circleOpen", "pixelate", "whipL", "blur"]


# ------------------------------------------------------------------------------------ pure reference

def test_reference_reads_the_engine_catalog_and_covers_every_kind():
    assert R.catalog() == load_catalog()
    assert len(KIND_IDS) == 27
    names = set(R.catalog()["filters"]["xfade_names"])
    assert set(R.XFADE) == names
    assert not names & set(R.catalog()["filters"]["xfade_forbidden"])
    for k in R.kinds():
        exp = k["export"]
        assert (exp.startswith("xfade:") and exp[6:] in R.XFADE) or exp in ("flash", "zoomout") or \
            (exp.startswith("whip:") and exp[5:] in R.XFADE), k
        assert k["psnr"] in R.THRESHOLDS_DB
    assert R.SKIP_K0 == frozenset()   # T4: the mirrored chunks are exact at k = 0


def test_progress_is_float32_like_xfade():
    for n in (2, 3, 9, 15, 90):
        for k in range(n):
            want = np.float32(1) - np.float32(np.float32(k) / np.float32(n))
            got = R.xfade_p(k, n)
            assert got.dtype == np.float32 and got.tobytes() == want.tobytes()
    assert R.xfade_p(0, 15) == 1 and R.xfade_p(14, 15) == np.float32(1) - np.float32(np.float32(14) / np.float32(15))
    # float64 would differ in the last bit for some (k, n): the float32 path is the point
    assert any(float(R.xfade_p(k, 15)) != 1 - k / 15 for k in range(15))


def _ab(n=5, h=12, w=16):
    return R.synthetic_window(n, h, w, 0), R.synthetic_window(n, h, w, 1)


def test_window_ends_and_known_frames():
    a, b = _ab()
    n = len(a)
    for kid in KIND_IDS:
        out = R.window(kid, a, b)
        assert out.shape == a.shape and out.dtype == np.uint8, kid
    # k = 0 is pure A for the plain blends (p = 1)
    for kid in ("fade", "fadegrays", "dipBlack", "dipWhite", "wipeL", "wipeU",
                "softWipe", "slideL", "slideR", "slideU", "slideD", "zoomIn", "pixelate"):
        assert np.array_equal(R.frame(kid, a[0], b[0], 0, n), a[0]), kid
    # xfade quirk the shader must copy: wiperight / wipedown already show B in column / row 0 at k = 0
    # (z = int(W·0) = 0 and the test is x > z)
    r, d = R.frame("wipeR", a[0], b[0], 0, n), R.frame("wipeD", a[0], b[0], 0, n)
    assert np.array_equal(r[:, :, 0], b[0][:, :, 0]) and np.array_equal(r[:, :, 1:], a[0][:, :, 1:])
    assert np.array_equal(d[:, 0, :], b[0][:, 0, :]) and np.array_equal(d[:, 1:, :], a[0][:, 1:, :])
    # flash peaks on the flash colour at k = pre, exactly
    pre, post = R.split(n)
    assert (pre, post) == (2, 3)
    peak = R.frame("flash", a[pre], b[pre], pre, n)
    assert np.array_equal(peak, R.solid((235, 128, 128), *a.shape[2:]))
    assert R.flash_yuv() == (235, 128, 128)
    # zoom out: its last frame is the zoomin's first (p = 1, zf = 1): B unzoomed
    assert np.array_equal(R.frame("zoomOut", a[n - 1], b[n - 1], n - 1, n), b[n - 1])
    # edge fades go to / come from limited black
    blk = R.solid(R.LIMITED_BLACK, *a.shape[2:])
    assert np.array_equal(R.edge_fade("in", a[0], 0, n), blk)
    assert np.array_equal(R.edge_fade("out", a[0], 0, n), a[0])


def test_output_is_truncated_not_rounded():
    a = np.full((3, 2, 2), 10, np.uint8)
    b = np.full((3, 2, 2), 11, np.uint8)
    # 10·0.5 + 11·0.5 = 10.5 → 10 (C's float → uint8), not 11
    assert int(R.xfade("fade", a, b, np.float32(0.5))[0, 0, 0]) == 10


def _avgblur_c(img: np.ndarray, size_x: int, size_y: int) -> np.ndarray:
    """vf_avgblur.c filter_lut8, translated line by line (slow; small pictures only)."""
    _, h, w = img.shape
    ry = size_y if size_y > 0 else size_x
    rx, ry = min(w // 2, size_x), min(h // 2, ry)
    area = (2 * ry + 1) * (2 * rx + 1)
    out = np.empty_like(img)
    for p in range(3):
        src = img[p].astype(np.int64)
        col = {}
        for x in range(-rx, w + rx):
            xc = min(max(x, 0), w - 1)
            col[x] = int(src[0, xc]) * ry + sum(int(src[yy, xc]) for yy in range(ry + 1))
        s = sum(col[x] for x in range(-rx, rx + 1))
        out[p, 0, 0] = s // area
        for x in range(1, w):
            s = s - col[x - rx - 1] + col[x + rx]
            out[p, 0, x] = s // area
        for y in range(1, h):
            syp = min(ry, h - y - 1)
            syn = min(y, ry + 1)
            for x in range(-rx, w + rx):
                xc = min(max(x, 0), w - 1)
                col[x] += int(src[y + syp, xc]) - int(src[y - syn, xc])
            s = sum(col[x] for x in range(-rx, rx + 1))
            out[p, y, 0] = s // area
            for x in range(1, w):
                s = s - col[x - rx - 1] + col[x + rx]
                out[p, y, x] = s // area
    return out


@pytest.mark.parametrize("rx,ry", [(1, 1), (3, 1), (5, 0), (9, 1), (30, 1)])
def test_avgblur_equals_the_c_loop(rx, ry):
    img = R.synthetic_window(1, 9, 23, 1)[0]
    assert np.array_equal(R.avgblur(img, rx, ry), _avgblur_c(img, rx, ry))


def _hblur_c(a: np.ndarray, b: np.ndarray, p: np.float32) -> np.ndarray:
    """vf_xfade.c hblur, translated line by line (running float32 sums)."""
    f32 = np.float32
    _, h, w = a.shape
    prog = p * f32(2) if p <= f32(0.5) else (f32(1) - p) * f32(2)
    size = int(f32(1) + f32(w // 2) * prog)
    out = np.empty(a.shape, np.float32)
    for c in range(3):
        for y in range(h):
            x0, x1 = a[c, y].astype(np.float32), b[c, y].astype(np.float32)
            s0, s1, cnt = f32(x0[:size].sum()), f32(x1[:size].sum()), f32(size)
            for x in range(w):
                out[c, y, x] = R.mix(s0 / cnt, s1 / cnt, p)
                if x + size < w:
                    s0 = f32(s0 + (x0[x + size] - x0[x]))
                    s1 = f32(s1 + (x1[x + size] - x1[x]))
                else:
                    s0, s1, cnt = f32(s0 - x0[x]), f32(s1 - x1[x]), f32(cnt - 1)
    return R.to_u8(out)


def test_hblur_prefix_sums_equal_the_running_sums():
    a, b = _ab(n=1, h=4, w=40)
    for k in range(9):
        p = R.xfade_p(k, 9)
        assert np.array_equal(R.xfade("hblur", a[0], b[0], p), _hblur_c(a[0], b[0], p)), k


def test_whip_radius():
    frac = R.catalog()["transitions"]["whip_blur_frac"]
    assert frac == 0.045
    # 640 px, 9 frames (0.3 s at 30 fps): r_k = round(28.8 · sin(π(k + 0.5)/9))
    assert [R.whip_radius(k, 9, 640) for k in range(9)] == [5, 14, 22, 27, 29, 27, 22, 14, 5]
    assert R.whip_radius(4, 9, 1920) == 86
    assert R.whip_radius(0, 90, 32) == 1                     # avgblur's own minimum
    assert R.whip_radius(4, 9, 6, frac=10.0) == 3            # clamped to W div 2
    assert R.round_half_up(2.5) == 3 and R.round_half_up(-0.5) == 0


def test_colour_conversions():
    assert tuple(R.rgb_to_yuv709((255, 255, 255))) == (235, 128, 128)
    assert tuple(R.rgb_to_yuv709((0, 0, 0))) == (16, 128, 128)
    rgb = R.synthetic_window(1, 8, 8, 0)[0].transpose(1, 2, 0)
    back = R.yuv709_to_rgb(R.rgb_to_yuv709(rgb).transpose(2, 0, 1))
    assert int(np.abs(back.astype(int) - rgb.astype(int)).max()) <= 2   # limited range loses a little
    assert R.psnr(rgb, rgb) == math.inf


def test_chunk_graphs_use_only_catalog_filters():
    lgpl = set(R.catalog()["filters"]["lgpl_proven"]) | set(R.catalog()["filters"]["lgpl_new"])
    gpl = set(R.catalog()["filters"]["gpl_forbidden"])
    for kid in KIND_IDS:
        g = C.chunk_graph(kid, 9, 30000, 1001, 640, 360)
        assert "custom" not in g and "expr" not in g, kid
        assert C.required_filters(kid) <= lgpl, kid
        names = set(re.findall(r"(?:^|[,;\]])\s*([a-z][a-z0-9_]*)(?=[=@,;\[]|$)", g))
        assert names <= lgpl, (kid, sorted(names - lgpl))
        assert not names & gpl, kid
    g = C.chunk_graph("whipL", 9, 30, 1, 640, 360)
    assert "avgblur@whip=sizeX=5:sizeY=1" in g and "0.016666667 avgblur@whip sizeX 14" in g
    assert "duration=0.3:offset=0" in g


# ---------------------------------------------------------------------------------- ffmpeg vs numpy

@pytest.fixture(scope="module")
def ffmpeg_bin() -> str:
    from clipforge_engine import media
    try:
        exe = media.find_tool("ffmpeg")
    except Exception:  # noqa: BLE001 — EngineError FFMPEG_MISSING
        pytest.skip("ffmpeg not found (set CLIPFORGE_FFMPEG or put ffmpeg on PATH)")
    return exe


def _need(ffmpeg: str, kid: str) -> None:
    miss = C.missing(ffmpeg, kid)
    if miss:
        pytest.skip(f"{kid}: this ffmpeg lacks {', '.join(miss)}")


def _compare(ffmpeg: str, kid: str, n: int, num: int, den: int, h: int, w: int, tmp_path) -> list[str]:
    a = R.synthetic_window(n, h, w, 0)
    b = R.synthetic_window(n, h, w, 1)
    got = C.run_chunk(ffmpeg, kid, a, b, num, den, workdir=tmp_path)
    exp = R.window(kid, a, b)
    assert got.shape == exp.shape, f"{kid}: ffmpeg made {len(got)} frames, want exactly {n}"
    thr = R.threshold_db(kid)
    problems = []
    for k in range(n):
        g, e = got[k], exp[k]   # every frame, k = 0 too (T4: pushL / pushU / whipL run mirrored)
        db = R.psnr_rgb(g, e)
        worst = int(np.abs(g.astype(np.int16) - e.astype(np.int16)).max())
        if db < thr or worst > 1:
            problems.append(f"k={k}: {db:.1f} dB (gate {thr}), max |d| {worst}")
    return problems


@pytest.mark.media
@pytest.mark.parametrize("kid", KIND_IDS)
def test_kind_matches_ffmpeg_640x360(ffmpeg_bin, kid, tmp_path):
    """§8.9's parity shape: all 15 frames at 640×360, 30 fps."""
    _need(ffmpeg_bin, kid)
    assert _compare(ffmpeg_bin, kid, 15, 30, 1, 360, 640, tmp_path) == []


@pytest.mark.media
@pytest.mark.parametrize("kid", KIND_IDS)
@pytest.mark.parametrize("n,num,den", [(2, 30, 1), (3, 60, 1), (9, 30000, 1001)])
def test_kind_matches_ffmpeg_short_windows_and_ntsc(ffmpeg_bin, kid, n, num, den, tmp_path):
    """The minimum length, an odd split (flash pre 1 / post 2), and 0.3 s at 29.97 at a small size whose
    edges and centre are not multiples of 8."""
    _need(ffmpeg_bin, kid)
    assert _compare(ffmpeg_bin, kid, n, num, den, 38, 66, tmp_path) == []


@pytest.mark.media
@pytest.mark.parametrize("kid", HD_KINDS)
def test_kind_matches_ffmpeg_1080p(ffmpeg_bin, kid, tmp_path):
    _need(ffmpeg_bin, kid)
    assert _compare(ffmpeg_bin, kid, 15, 30, 1, 1080, 1920, tmp_path) == []


@pytest.mark.media
def test_this_ffmpeg_has_every_catalog_xfade_name(ffmpeg_bin):
    """The `-h filter=xfade` name check. A dev ffmpeg without them skips (with the names); the shipped
    n8.1.3 has them all (the [win-build] smoke check is the hard gate)."""
    filters, names = C.capabilities(ffmpeg_bin)
    if "xfade" not in filters:
        pytest.skip("this ffmpeg has no xfade filter: every kind above was skipped")
    lacking = sorted(set(R.catalog()["filters"]["xfade_names"]) - names)
    if lacking:
        pytest.skip(f"this ffmpeg's xfade lacks {', '.join(lacking)}")
    assert not names.isdisjoint(R.catalog()["filters"]["xfade_forbidden"])  # parsing really read the list


# ------------------------------------------------------------------------------- skips and the Node CLI

def test_missing_filters_and_names_become_skip_reasons(monkeypatch):
    every = frozenset({"trim", "settb", "setpts", "format", "xfade", "color", "concat", "reverse", "sendcmd",
                       "avgblur", "hflip", "vflip"})
    names = frozenset(R.catalog()["filters"]["xfade_names"])
    monkeypatch.setattr(C, "capabilities", lambda ff: (every - {"reverse"}, names - {"radial"}))
    assert C.missing("ffmpeg", "zoomOut") == ["reverse"]
    assert C.missing("ffmpeg", "clock") == ["xfade:radial"]
    assert C.missing("ffmpeg", "fade") == []
    assert C.required_filters("flash") >= {"color", "concat", "xfade"}
    assert C.required_filters("whipR") >= {"sendcmd", "avgblur", "xfade"}
    assert C.xfade_name("whipR") == "slideright" and C.xfade_name("zoomOut") == "zoomin"
    # pushL / whipL run mirrored: slideright between two hflips (exact at k = 0)
    assert C.xfade_name("pushL") == "slideright" and C.xfade_name("pushU") == "slidedown"
    assert C.required_filters("whipL") >= {"hflip", "avgblur"} and C.required_filters("pushU") >= {"vflip"}
    assert C.missing("ffmpeg", "pushL") == []


def _load_cli():
    name = "clipforge_parity_cli"
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, ROOT / "tools" / "parity" / "xfade_ref_cli.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
    return sys.modules[name]


def test_cli_ref_and_compare_round_trip(tmp_path, capsys):
    import json
    cli = _load_cli()
    assert cli.main(["kinds"]) == 0
    listed = json.loads(capsys.readouterr().out)
    assert [k["id"] for k in listed["kinds"]] == KIND_IDS
    assert {k["id"] for k in listed["kinds"] if k["skip_k0"]} == set(R.SKIP_K0)

    w, h, n = 32, 18, 4
    assert cli.main(["sources", "--synthetic", "--w", str(w), "--h", str(h), "--n", str(n),
                     "--out-dir", str(tmp_path / "src")]) == 0
    capsys.readouterr()
    a, b = str(tmp_path / "src" / "a.yuv"), str(tmp_path / "src" / "b.yuv")
    assert cli.main(["ref", "--kind", "pushL", "--w", str(w), "--h", str(h), "--a", a, "--b", b,
                     "--out", str(tmp_path / "r.yuv"), "--rgb", str(tmp_path / "r.rgb")]) == 0
    capsys.readouterr()
    want = R.window("pushL", R.synthetic_window(n, h, w, 0), R.synthetic_window(n, h, w, 1))
    assert (tmp_path / "r.yuv").read_bytes() == want.tobytes()
    # a readPixels-style RGBA dump, rows bottom-up: passes; with k = 0 spoiled it fails (no kind skips k = 0)
    rgb = np.frombuffer((tmp_path / "r.rgb").read_bytes(), np.uint8).reshape(n, h, w, 3).copy()
    spoiled = rgb.copy()
    spoiled[0] = 0
    (tmp_path / "s.rgba").write_bytes(np.concatenate([spoiled[:, ::-1], np.full((n, h, w, 1), 255, np.uint8)],
                                                     axis=3).tobytes())
    rgba = np.concatenate([rgb[:, ::-1], np.full((n, h, w, 1), 255, np.uint8)], axis=3)
    (tmp_path / "g.rgba").write_bytes(rgba.tobytes())
    args = ["compare", "--kind", "pushL", "--w", str(w), "--h", str(h), "--ref", str(tmp_path / "r.yuv"),
            "--got", str(tmp_path / "g.rgba"), "--flip-y"]
    assert cli.main(args) == 0
    res = json.loads(capsys.readouterr().out)
    assert res["pass"] is True and res["frames"][0]["skipped"] is False and res["threshold_db"] == 40.0
    assert cli.main([*args[:9], "--got", str(tmp_path / "s.rgba"), "--flip-y"]) == 0
    assert json.loads(capsys.readouterr().out)["pass"] is False
    # the same dump without the flip fails the G3 gate
    assert cli.main(args[:-1]) == 0
    assert json.loads(capsys.readouterr().out)["pass"] is False
    assert cli.main(["ref", "--kind", "nope", "--w", "1", "--h", "1", "--a", a, "--b", b, "--out", "x"]) == 2
