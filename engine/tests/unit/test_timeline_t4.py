"""T4 export graph (docs/05 §9.1 "Export"): plan v2 checks, graph strings, the ramp / still frame pick
by frame code, transform geometry, every effect and look running in ffmpeg, the mirrored push chunks.

The frame-code recording is test_frame_pick's (each frame carries its own number in 16 px cells at the
left and the right edge). Runs on the engine's ffmpeg (CLIPFORGE_FFMPEG for the pinned LGPL n8.1.3)."""

from __future__ import annotations

import copy
import math
import subprocess
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import looks, media, timeline
from clipforge_engine.core import load_catalog
from clipforge_engine.errors import EngineError

from tests.conftest import needs_ffmpeg
from tests.unit.test_ffmpeg_lgpl import GPL_ONLY, _filters_in
from tests.unit.test_frame_pick import BITS, CELL, H, W, _codes, _coded

CAT = load_catalog()
KINDS = set(timeline.kinds_by_id(CAT))


def lay(clip: str, src_frame: float, speed: float = 1.0, num: int = 30, den: int = 1, **extra) -> dict:
    d = {"item": f"i_{clip}", "clip": clip, "srcIn": src_frame * den / num, "speed": speed,
         "crop": {"x": 0, "y": 0, "w": W, "h": H}}
    d.update(extra)
    return d


def plan_v2(video: list[dict], frames: int, out=(W, H), audio=None, num: int = 30, den: int = 1) -> dict:
    return {"v": 2, "jobId": "j_t", "rev": 1, "rate": {"num": num, "den": den}, "frames": frames,
            "out": {"aspect": "16x9", "w": out[0], "h": out[1]}, "src": {"w": W, "h": H, "isVfr": False},
            "video": video, "overlay": [], "audio": audio or []}


def check(p: dict, **kw) -> dict:
    args = dict(fmt="16x9", job_id="j_t", kinds=KINDS, vod_duration=22.0, max_inputs=48)
    args.update(kw)
    return timeline.check_plan(p, **args)


def why(p: dict) -> tuple[str, str]:
    with pytest.raises(EngineError) as e:
        check(p)
    return e.value.params["path"], e.value.params["why"]


def run(plan: dict, vod: Path, tmp: Path, pix: str = "gray", **kw) -> bytes:
    g = timeline.build_video(plan, catalog=CAT, vod_path=str(vod), **kw)
    script = timeline.write_script(tmp / "graph.txt", g.graph)
    args = [media.find_tool("ffmpeg"), "-nostdin", "-hide_banner", "-v", "error"]
    for inp in g.inputs:
        args += inp
    args += [*media.filter_script_args(script, media.ffmpeg_major()), "-map", "[vout]", "-frames:v",
             str(plan["frames"]), "-f", "rawvideo", "-pix_fmt", pix, "-"]
    r = subprocess.run(args, capture_output=True, timeout=120)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")[-2000:] + "\n" + g.graph[:3000]
    return r.stdout


def ramp_frames(s0: int, speeds: list[float]) -> list[int]:
    """The app's frame-pick list for a ramp, here simply floor(Σ speed) from s0 (any non-decreasing list
    is valid; the export must show exactly these frames)."""
    out, acc = [], float(s0)
    for v in speeds:
        out.append(math.floor(acc + 1e-6))
        acc += v
    return out


# ------------------------------------------------------------------------------------------- pure

def test_ramp_pts_is_the_step_sum_k_first():
    sf = [100, 100, 100, 100, 101, 103, 107, 107, 108]
    expr = timeline.ramp_pts(sf)
    assert expr == "4*lt(0,N)+lt(1,N)+lt(3,N)+2*lt(7,N)+lt(8,N)"
    for n in range(100, 110):
        # the expression at N = n − 100 equals k_first(n) = #{k : sf[k] < n}
        want = timeline.k_first(sf, n)
        N = n - 100
        got = sum((c if c else 1) * (v < N) for c, v in
                  ((int(t.split("*")[0]) if "*" in t else 0, int(t.split("(")[1].split(",")[0]))
                   for t in expr.split("+")))
        assert got == want
    # the slot k gets the last frame with k_first <= k: exactly sf[k]
    for k in range(len(sf)):
        assert max(n for n in range(100, 110) if timeline.k_first(sf, n) <= k) == sf[k]


def test_parts_of_ramps_and_stills():
    p = timeline.layer_part(lay("c", 50, srcFrames=[50, 50, 51, 53]), 4, 2, 30, 1)
    assert (p.start_frame, p.last_frame, p.src_frames) == (50, 53, (50, 50, 51, 53))
    s = timeline.layer_part(lay("c", 70.4, still=True), 30, 5, 30, 1)
    assert (s.start_frame, s.last_frame, s.still) == (70, 70, True)
    assert "tpad=stop_mode=clone:stop=29" in timeline.time_tail(s, 30, 1)
    assert timeline.input_args(s, "v.mp4", 30, 1)[1:6:2] == ["2", "2.316667", "0.100000"]


def test_colour_maths_tables():
    t = timeline.exposure_contrast_lut(0.0, 1.0)
    assert t == list(range(256))                     # neutral: identity (round half up of v)
    t = timeline.exposure_contrast_lut(1.0, 1.0)
    assert t[0] == 0 and t[100] == 200 and t[128] == 255
    m = timeline.saturation_matrix(0.0)
    assert all(abs(sum(row) - 1) < 1e-12 for row in m) and m[0] == m[1] == m[2]
    assert timeline.saturation_matrix(1.0) == [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    assert timeline.glow_lut(200)[:201] == [0] * 201 and timeline.glow_lut(200)[255] == 255


def test_filter_path_escapes_drive_colons_and_quotes():
    assert timeline.filter_path(Path("/a/b c/x.cube")) == "/a/b c/x.cube"
    assert timeline.filter_path("C:/Users/x'y/l.cube") == "C\\\\:/Users/x\\\\\\'y/l.cube"


def test_v2_checks_name_the_path():
    base = plan_v2([{"t": "clip", "f0": 0, "f1": 4, "layers": [lay("c", 10)]}], 4)
    assert check(copy.deepcopy(base))
    cases = [
        (lambda s: s["layers"][0].update(srcFrames=[10, 9, 11, 12]), "video[0].layers[0].srcFrames"),
        (lambda s: s["layers"][0].update(srcFrames=[10, 11]), "video[0].layers[0].srcFrames"),
        (lambda s: s["layers"][0].update(still=True, srcFrames=[1, 1, 1, 1]), "video[0].layers[0]"),
        (lambda s: s["layers"][0].update(tf={"x": 0, "y": 0, "w": 3, "h": 2, "rot": 0, "opacity": 1}),
         "video[0].layers[0].tf.w"),
        (lambda s: s["layers"][0].update(tf={"x": [0, 1], "y": 0, "w": 2, "h": 2, "rot": 0, "opacity": 1}),
         "video[0].layers[0].tf.x"),
        (lambda s: s["layers"][0].update(color={"look": "sepia", "strength": 1, "exposure": 0, "contrast": 1,
                                                "saturation": 1}), "video[0].layers[0].color.look"),
        (lambda s: s["layers"][0].update(color={"look": None, "strength": 1, "exposure": 3, "contrast": 1,
                                                "saturation": 1}), "video[0].layers[0].color.exposure"),
        (lambda s: s["layers"][0].update(mask="m.png"), "video[0].layers[0].mask"),
        (lambda s: s.update(fx=[{"fx": "wobble"}]), "video[0].fx[0]"),
        (lambda s: s.update(fx=[{"fx": "shake", "w": W + 8, "h": H + 8, "x": 9, "y": 0}]), "video[0].fx[0]"),
        (lambda s: s.update(layers=[]), "video[0].layers"),
    ]
    for mutate, path in cases:
        p = copy.deepcopy(base)
        mutate(p["video"][0])
        assert why(p)[0] == path, path
    p = copy.deepcopy(base)
    p["audio"] = [{"item": "i", "clip": "c", "f0": 0, "f1": 4, "srcIn": 1.0, "gain": 1, "fadeIn": 0, "fadeOut": 0,
                   "curve": "cut", "src": [1.0, 1.1, 1.0, 1.2, 1.3]}]
    assert why(p)[0] == "audio[0].src"
    p["audio"][0]["src"] = [1.0, 1.1, 1.2, 1.3, 1.4]
    assert check(p)


def _effects_plan() -> dict:
    tf = {"x": [0, 8, 16, 24], "y": 4, "w": [64, 64, 80, 96], "h": [48, 48, 60, 72], "rot": [0, 0, 15, 30],
          "opacity": [1, 0.5, 0.5, 1]}
    col = {"look": "tealOrange", "strength": 0.5, "exposure": 0.5, "contrast": 1.2, "saturation": 1.3}
    return plan_v2([
        {"t": "clip", "f0": 0, "f1": 4, "layers": [
            lay("c1", 30, bg={"crop": {"x": 16, "y": 0, "w": 96, "h": 96}, "r": 4, "dark": 30}),
            lay("c2", 60, tf=tf, color=col)],
         "fx": [{"fx": "shake", "w": W + 8, "h": H + 6, "x": [0, 8, 3, 4], "y": [6, 0, 2, 3]},
                {"fx": "blur", "r": [0, 1, 3, 3]}, {"fx": "glow", "thr": 180, "r": 2, "o": [0.3, 0.3, 0.6, 0.3]},
                {"fx": "rgbSplit", "d": [0, 2, 4, 2]}]},
        {"t": "trans", "f0": 4, "f1": 8, "w0": 4, "n": 4, "kind": "pushL", "params": {}, "a": lay("c3", 90),
         "b": lay("c4", 120, color={"look": "noir", "strength": 1, "exposure": 0, "contrast": 1, "saturation": 1}),
         "layers": [lay("c5", 150, tf={"x": 80, "y": 8, "w": 40, "h": 30, "rot": 0, "opacity": 1}, mask="pip.png")]},
        {"t": "trans", "f0": 8, "f1": 11, "w0": 8, "n": 3, "kind": "fade", "params": {}, "a": lay("c6", 180),
         "b": "black", "layers": [lay("c7", 200, tf={"x": 4, "y": 4, "w": 32, "h": 24, "rot": 0, "opacity": 1})]},
        {"t": "clip", "f0": 11, "f1": 14, "layers": [lay("c8", 230, still=True)]},
    ], 14)


def test_an_unstaged_mask_is_plan_invalid(tmp_path):
    p = check(_effects_plan())
    with pytest.raises(EngineError) as e:
        timeline.build_video(p, catalog=CAT, vod_path="V.mp4", stage_dir=tmp_path)
    assert e.value.code == "PLAN_INVALID" and e.value.params["why"] == "not staged"


def test_v2_graph_uses_only_lgpl_smoke_listed_filters(tmp_path):
    (tmp_path / "pip.png").write_bytes(b"")
    p = check(_effects_plan())
    g = timeline.build_video(p, catalog=CAT, vod_path="V.mp4", stage_dir=tmp_path)
    used = _filters_in(g.graph)
    allowed = set(CAT["filters"]["lgpl_proven"]) | set(CAT["filters"]["lgpl_new"])
    assert used <= allowed and not used & GPL_ONLY, sorted(used - allowed)
    for want in ("scale@c0l1s=64:48", "rotate@c0l1r", "lutyuv@c0l1a=a='val*1.0'", "overlay@c0l1v",
                 "lut3d=file=", ":interp=trilinear", "all_opacity=0.5", "lutrgb=", "colorchannelmixer=",
                 "crop@c0x0=128:96:0:6:exact=1", "avgblur@c0x1a=sizeX=1:sizeY=1:planes=0",
                 "c0_mode=addition:c0_opacity=0.3", "rgbashift@c0x3=rh=0:bh=0", "alphamerge",
                 "tpad=stop_mode=clone:stop=2", "hflip", "xfade=transition=slideright"):
        assert want in g.graph, want
    # frame k's value is sent half a frame before k (frame-exact, §8 measurements)
    assert "0.016666667 scale@c0l1s w 64" not in g.graph and "0.050000000 scale@c0l1s w 80" in g.graph
    assert "0.016666667 avgblur@c0x1a planes 15" in g.graph
    # the edge fade's upper layer is composited into side a before the fade (the whole picture fades)
    assert "[t2al1o]null[t2ain]" in g.graph
    assert timeline.count_inputs(p) == 8 and len(g.inputs) == 9       # + the mask PNG


def test_v1_plans_and_plain_v2_layers_keep_the_t3_strings():
    v1 = plan_v2([{"t": "clip", "f0": 0, "f1": 4, "layer": lay("c", 10)}], 4)
    v1["v"] = 1
    v2 = plan_v2([{"t": "clip", "f0": 0, "f1": 4, "layers": [lay("c", 10, color={
        "look": None, "strength": 1, "exposure": 0, "contrast": 1, "saturation": 1})]}], 4)
    a = timeline.build_video(check(v1), catalog=CAT, vod_path="V.mp4").graph
    b = timeline.build_video(check(v2), catalog=CAT, vod_path="V.mp4").graph
    assert a == b and "lanczos" in a and "@" not in a


# ------------------------------------------------------------------------------------ in ffmpeg

@pytest.fixture(scope="module")
def coded(tmp_path_factory) -> Path:
    if not _have_ffmpeg():
        pytest.skip("ffmpeg not found")
    return _coded(tmp_path_factory.mktemp("t4") / "coded.mp4", 30, 1)


def _have_ffmpeg() -> bool:
    try:
        media.find_tool("ffmpeg")
        return True
    except Exception:  # noqa: BLE001
        return False


@needs_ffmpeg
@pytest.mark.media
def test_ramp_and_still_frame_pick_by_frame_code(coded, tmp_path):
    """§9.1 "Ramp video": every output frame shows exactly the plan's srcFrames[k]; a still shows its one
    frame; a ramped side of a wipe and a ramped upper layer too. 0 frames off."""
    slow_fast = ramp_frames(100, [1, 1, 0.5, 0.25, 0.25, 0.25, 0.5, 1, 2, 3, 4, 4, 2, 1, 0.3, 0.3, 1, 1])
    speed_up = ramp_frames(200, [1, 2.5, 2.5, 2.5, 2.5, 1, 1, 1])
    side_b = ramp_frames(300, [0.25, 0.5, 1, 2, 4, 4])
    video = [
        {"t": "clip", "f0": 0, "f1": 18, "layers": [lay("c_r1", 100, srcFrames=slow_fast)]},
        {"t": "clip", "f0": 18, "f1": 26, "layers": [lay("c_r2", 200, srcFrames=speed_up)]},
        {"t": "clip", "f0": 26, "f1": 33, "layers": [lay("c_st", 250.7, still=True)]},
        {"t": "trans", "f0": 33, "f1": 36, "w0": 33, "n": 6, "kind": "wipeL", "params": {},
         "a": lay("c_a", 280), "b": lay("c_b", 300, srcFrames=side_b)},
        {"t": "trans", "f0": 36, "f1": 39, "w0": 33, "n": 6, "kind": "wipeL", "params": {},
         "a": lay("c_a", 283), "b": lay("c_b", 300, srcFrames=side_b)},
    ]
    p = check(plan_v2(video, 39))
    got = _codes(run(p, coded, tmp_path))
    want: list[set[int]] = [{v} for v in slow_fast] + [{v} for v in speed_up] + [{250}] * 7
    for k in range(6):
        want.append({280 + k, side_b[k]})
    assert len(got) == 39
    off = [(f, g, sorted(w)) for f, (g, w) in enumerate(zip(got, want)) if g[0] not in w or g[1] not in w]
    assert off == [], off[:8]
    # the wipe shows B (right edge) on most window frames: the ramp side is really checked
    assert sum(got[33 + k][1] == side_b[k] for k in range(6)) >= 4


@needs_ffmpeg
@pytest.mark.media
def test_transform_geometry_is_exact_on_the_pixel_grid(coded, tmp_path):
    """A half-size layer moving 6 px a frame over black: its left edge is at x_k exactly (0 px off)."""
    xs = [0, 6, 12, 18, 24, 30]
    tf = {"x": xs, "y": [10, 12, 14, 16, 18, 20], "w": 64, "h": 48, "rot": 0, "opacity": 1}
    p = check(plan_v2([{"t": "clip", "f0": 0, "f1": 6, "layers": [lay("c", 40, tf=tf)]}], 6, out=(W, H)))
    raw = np.frombuffer(run(p, coded, tmp_path), np.uint8).reshape(6, H, W)
    for k in range(6):
        row = raw[k, tf["y"][k] + 45]                      # below the code cells: the plain gray body
        lit = np.nonzero(row > 60)[0]
        assert lit.min() == xs[k] and lit.max() == xs[k] + 63, (k, lit.min(), lit.max())
        col = raw[k, :, xs[k] + 32]
        lit = np.nonzero(col > 60)[0]
        assert lit.min() == tf["y"][k] and lit.max() == tf["y"][k] + 47


@needs_ffmpeg
@pytest.mark.media
def test_every_effect_look_and_layer_kind_runs(coded, tmp_path):
    """The whole §9.1 menu in one graph (transform keys, rotation, opacity, blur-fit, a look at 50 %,
    exposure / contrast / saturation, shake, blur, glow, RGB split, PiP with a mask, an edge fade of the
    composite, a still, the mirrored pushL): runs and gives exactly the plan's frames."""
    from PIL import Image
    Image.new("L", (40, 30), 255).save(tmp_path / "pip.png")
    p = check(_effects_plan())
    raw = run(p, coded, tmp_path, pix="yuv420p", stage_dir=tmp_path)
    assert len(raw) == p["frames"] * W * H * 3 // 2


@needs_ffmpeg
@pytest.mark.media
def test_ffmpeg_lutrgb_and_mixer_match_the_tables(tmp_path):
    """lutrgb truncates as exposure_contrast_lut says; colorchannelmixer is out = Y + (in − Y)·sat."""
    ramp = np.zeros((3, 4, 256), np.uint8)
    ramp[:, :, :] = np.arange(256, dtype=np.uint8)
    ramp[1, 1] = 255 - np.arange(256)                         # varied rows for the mixer
    ramp[2, 2] = (np.arange(256) * 7) % 256
    src = tmp_path / "g.raw"
    src.write_bytes(ramp.tobytes())
    for ev, c, sat in ((0.5, 1.2, 1.0), (-1.0, 0.7, 1.0), (0.0, 1.0, 1.6)):
        expr = timeline._ec_expr(ev, c)
        m = timeline.saturation_matrix(sat)
        mix = ":".join(f"{o}{i}={m[a][b]!r}" for a, o in enumerate("rgb") for b, i in enumerate("rgb"))
        vf = f"lutrgb=r='{expr}':g='{expr}':b='{expr}'" if sat == 1 else f"colorchannelmixer={mix}"
        r = subprocess.run([media.find_tool("ffmpeg"), "-v", "error", "-f", "rawvideo", "-pix_fmt", "gbrp", "-s", "256x4",
                            "-i", str(src), "-vf", vf, "-f", "rawvideo", "-pix_fmt", "gbrp", "-"], capture_output=True)
        assert r.returncode == 0, r.stderr
        out = np.frombuffer(r.stdout, np.uint8).reshape(3, 4, 256)     # planes G, B, R
        g_, b_, r_ = ramp.astype(np.float64)
        if sat == 1:
            t = np.array(timeline.exposure_contrast_lut(ev, c))
            assert (out == t[ramp]).all()
        else:
            want_r = np.clip(np.rint(m[0][0] * r_) + np.rint(m[0][1] * g_) + np.rint(m[0][2] * b_), 0, 255)
            assert np.abs(out[2].astype(int) - want_r).max() <= 1


def test_luts_exist_for_every_catalog_look():
    for k in CAT["looks"]["kinds"]:
        assert looks.cube_path(k["id"]).is_file()
    assert set(looks.LOOKS) == {k["id"] for k in CAT["looks"]["kinds"]} and looks.SIZE == CAT["looks"]["size"]


_ = (BITS, CELL)  # the frame-code layout is test_frame_pick's
