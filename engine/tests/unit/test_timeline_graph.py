"""The montage graph builder (engine/clipforge_engine/timeline.py, docs/05 §8.5, §8.8): plan checks,
graph strings, the chunk strings tools/parity runs, LGPL only, script arguments by ffmpeg version."""

from __future__ import annotations

import copy
import re
import subprocess
import sys
from pathlib import Path

import pytest

from clipforge_engine import media, timeline
from clipforge_engine.core import load_catalog
from clipforge_engine.errors import EngineError

from tests.conftest import needs_ffmpeg
from tests.unit.test_ffmpeg_lgpl import GPL_ONLY, _filters_in

CAT = load_catalog()
KINDS = timeline.kinds_by_id(CAT)
ROOT = Path(__file__).resolve().parents[3]


def _layer(clip: str, src_s: float, speed: float = 1.0, crop=(0, 0, 1280, 720)) -> dict:
    x, y, w, h = crop
    return {"item": f"i_{clip}", "clip": clip, "srcIn": src_s, "speed": speed, "crop": {"x": x, "y": y, "w": w, "h": h}}


def plan(**over) -> dict:
    """30 fps, 1920×1080: clip a (frames 0–30), fade window [30, 40) cut by a split at 34, clip b to 70."""
    p = {"v": 1, "jobId": "j_1", "rev": 3, "rate": {"num": 30, "den": 1}, "frames": 70,
         "out": {"aspect": "16x9", "w": 1920, "h": 1080}, "src": {"w": 1280, "h": 720, "isVfr": False},
         "video": [
             {"t": "clip", "f0": 0, "f1": 30, "layer": _layer("c_a", 10.0)},
             {"t": "trans", "f0": 30, "f1": 34, "w0": 30, "n": 10, "kind": "fade", "params": {},
              "a": _layer("c_a", 11.0), "b": _layer("c_b", 20.0)},
             {"t": "trans", "f0": 34, "f1": 40, "w0": 30, "n": 10, "kind": "fade", "params": {},
              "a": _layer("c_a", 11.0 + 4 / 30), "b": _layer("c_b", 20.0 + 4 / 30)},
             {"t": "clip", "f0": 40, "f1": 70, "layer": _layer("c_b", 20.0 + 10 / 30)}],
         "overlay": [], "audio": [
             {"item": "i_c_a", "clip": "c_a", "f0": 0, "f1": 40, "srcIn": 10.0, "gain": 1.0, "fadeIn": 0,
              "fadeOut": 10, "curve": "qsin"},
             {"item": "i_c_b", "clip": "c_b", "f0": 30, "f1": 70, "srcIn": 20.0, "gain": 0.5, "fadeIn": 10,
              "fadeOut": 0, "curve": "qsin"}]}
    p.update(over)
    return p


def check(p, **kw):
    args = {"fmt": "16x9", "job_id": "j_1", "kinds": set(KINDS), "clip_ids": {"c_a", "c_b"}, "vod_duration": 60.0,
            "max_inputs": 48}
    args.update(kw)
    return timeline.check_plan(p, **args)


def why(p, **kw) -> tuple[str, str]:
    with pytest.raises(EngineError) as e:
        check(p, **kw)
    assert e.value.code == "PLAN_INVALID"
    return e.value.params["path"], e.value.params["why"]


# --- checks ------------------------------------------------------------------------------------------
def test_a_good_plan_passes():
    assert check(plan())["frames"] == 70


@pytest.mark.parametrize("mutate,path", [
    (lambda p: p.update(v=3), "v"),
    (lambda p: p.update(jobId="j_2"), "jobId"),
    (lambda p: p["out"].update(aspect="9x16"), "out"),
    (lambda p: p["out"].update(w=1921), "out"),
    (lambda p: p["rate"].update(den=0), "rate"),
    (lambda p: p.update(frames=71), "video"),
    (lambda p: p["video"][1].update(f0=31), "video[1]"),                    # a gap
    (lambda p: p["video"][1].update(kind="custom"), "video[1].kind"),       # not in the catalog
    (lambda p: p["video"][0]["layer"].update(clip="c_x"), "video[0].layer.clip"),
    (lambda p: p["video"][0]["layer"].update(srcIn=-0.5), "video[0].layer.srcIn"),
    (lambda p: p["video"][3]["layer"].update(srcIn=59.5), "video[3].layer.srcIn"),   # past the end
    (lambda p: p["video"][0]["layer"]["crop"].update(w=1281), "video[0].layer.crop"),
    (lambda p: p["video"][0]["layer"].update(speed=0), "video[0].layer"),
    (lambda p: p["video"][1].update(n=3), "video[1]"),                      # window shorter than its span
    (lambda p: p["video"][1].update(a="black", b="black"), "video[1]"),
    (lambda p: p["audio"][0].update(curve="exp"), "audio[0].curve"),
    (lambda p: p["audio"][0].update(clip="c_x"), "audio[0].clip"),
    (lambda p: p["audio"][1].update(f1=71), "audio[1]"),
    (lambda p: p["audio"][0].update(srcIn=59.0), "audio[0].srcIn"),
    (lambda p: p.update(video="x"), "video"),
])
def test_plan_invalid_names_the_path(mutate, path):
    p = plan()
    mutate(p)
    assert why(p)[0] == path


def test_timeline_too_long_counts_decoders():
    p = plan()
    assert timeline.count_inputs(p) == 6   # 2 bodies + 2 × 2 transition sides
    with pytest.raises(EngineError) as e:
        check(p, max_inputs=5)
    assert e.value.code == "TIMELINE_TOO_LONG" and e.value.params == {"inputs": 6, "max": 5}
    # 16 clips with a transition on every cut = 16 + 2 × 15 = 46 ≤ 48
    video, f = [], 0
    for i in range(16):
        video.append({"t": "clip", "f0": f, "f1": f + 10, "layer": _layer("c_a", 1.0 + i)})
        f += 10
        if i < 15:
            video.append({"t": "trans", "f0": f, "f1": f + 4, "w0": f, "n": 4, "kind": "fade", "params": {},
                          "a": _layer("c_a", 1.0), "b": _layer("c_b", 2.0)})
            f += 4
    big = plan(video=video, frames=f, audio=[])
    assert timeline.count_inputs(big) == 46
    check(big)


def _gfx(p, runs=None, files=None):
    files = files or ["t16x9_blank.png", "t16x9_00001.png"]
    return {"v": 1, "aspect": "16x9", "w": 1920, "h": 1080, "rate": {"num": 30, "den": 1}, "frames": p["frames"],
            "files": files, "runs": runs or [{"f0": 0, "f1": 10, "file": files[0]},
                                             {"f0": 10, "f1": 70, "file": files[1]}]}


def test_gfx_manifest_checks():
    p = plan()
    staged = {"t16x9_blank.png", "t16x9_00001.png"}
    assert timeline.check_gfx(_gfx(p), p, staged.__contains__)
    for bad, path in [
        (dict(_gfx(p), w=1080), "gfx.size"),
        (dict(_gfx(p), frames=69), "gfx.frames"),
        (dict(_gfx(p), rate={"num": 60, "den": 1}), "gfx.rate"),
        (_gfx(p, runs=[{"f0": 0, "f1": 10, "file": "t16x9_blank.png"}, {"f0": 11, "f1": 70, "file": "t16x9_blank.png"}]),
         "gfx.runs[1]"),
        (_gfx(p, runs=[{"f0": 0, "f1": 69, "file": "t16x9_blank.png"}]), "gfx.runs"),
        (_gfx(p, files=["t16x9_blank.png", "../x.png"]), "gfx.files"),
    ]:
        with pytest.raises(EngineError) as e:
            timeline.check_gfx(bad, p, staged.__contains__)
        assert e.value.params["path"] == path
    with pytest.raises(EngineError) as e:
        timeline.check_gfx(_gfx(p), p, {"t16x9_blank.png"}.__contains__)
    assert e.value.params["why"] == "not staged"
    assert not timeline.gfx_is_blank(_gfx(p))
    assert timeline.gfx_is_blank(_gfx(p, runs=[{"f0": 0, "f1": 70, "file": "t16x9_blank.png"}]))


# --- graph strings --------------------------------------------------------------------------------------
def test_graph_strings_for_a_split_window():
    g = timeline.build_video(check(plan()), catalog=CAT, vod_path="V.mp4")
    assert g.n_inputs == 6 and g.gfx_input is None and g.frames == 70
    # body a: 30 frames from source frame 300, an accurate seek half a frame before
    assert g.inputs[0] == ["-threads", "2", "-ss", f"{299.5 / 30:.6f}", "-t", f"{32 / 30:.6f}", "-i", "V.mp4"]
    lines = g.graph.strip().split(";\n")
    assert lines[0] == ("[0:v:0]format=yuv444p,crop=1280:720:0:0:exact=1,scale=1920:1080:flags=lanczos,setsar=1,"
                        "settb=1/30,setpts='max(0,ceil((N+300-300.0)/1.0-1e-6))',fps=30/1:round=down,"
                        "trim=end_frame=30[p0]")
    # the first span of the window: both sides from the window start (back 0), the chunk then keeps 0 … 3
    assert "[t1ain][t1bin]" not in g.graph   # sides go through the chunk's own prep
    assert "[t1ain]trim=end_frame=10,format=yuv444p,settb=1/30,setpts=N[t1a]" in g.graph
    assert "[t1a][t1b]xfade=transition=fade:duration=0.333333333:offset=0,format=yuv444p[t1v]" in g.graph
    assert "[t1v]trim=start_frame=0:end_frame=4,settb=1/30,setpts=N[p1]" in g.graph
    # the second span: its sides start 4 frames before its f0 (back = 4) → s0 = 34·30/30 … − 4
    i2 = next(i for i, p in enumerate(g.parts) if p.clip == "c_a" and p.start_frame == 330)
    assert g.parts[i2].s0 == pytest.approx(330.0)
    assert "[t2v]trim=start_frame=4:end_frame=10,settb=1/30,setpts=N[p2]" in g.graph
    assert lines[-1] == "[p0][p1][p2][p3]concat=n=4:v=1:a=0,settb=1/30,setpts=N,format=yuv420p[vout]"


def test_overlay_and_sharpen_and_timestamp_parts():
    p = check(plan(src={"w": 1280, "h": 720, "isVfr": True}))
    g = timeline.build_video(p, catalog=CAT, vod_path="V.mp4", gfx_list="gfx_16x9.ffconcat", sharpen="5:5:0.6:5:5:0.0")
    assert g.timestamp_parts == 6 and g.gfx_input == 6
    assert g.inputs[6] == ["-f", "concat", "-safe", "0", "-i", "gfx_16x9.ffconcat"]
    assert "unsharp=5:5:0.6:5:5:0.0" in g.graph                            # 720 → 1080 is an upscale
    assert "setpts='(PTS-STARTPTS)/1.0',fps=30/1:round=near" in g.graph
    assert ("[6:v:0]fps=30/1,scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuva444p[gfx]"
            in g.graph)
    assert g.graph.strip().endswith("[cat][gfx]overlay=0:0:format=yuv444:eof_action=pass,format=yuv420p[vout]")
    cfr = timeline.build_video(check(plan()), catalog=CAT, vod_path="V.mp4", cfr=lambda part: part.clip != "c_b")
    assert cfr.timestamp_parts == 3


def test_every_kind_builds_with_only_lgpl_catalog_filters():
    allowed = set(CAT["filters"]["lgpl_proven"]) | set(CAT["filters"]["lgpl_new"])
    xf = set(CAT["filters"]["xfade_names"])
    for kid, kind in KINDS.items():
        n = 2 if kind["export"] == "flash" else 9
        g = timeline.chunk_graph(kind, n, 30000, 1001, 640, 360, catalog=CAT, tag="t7")
        used = _filters_in(g)
        assert used <= allowed and not used & GPL_ONLY, (kid, used - allowed)
        assert timeline.kind_filters(kind) >= used - {"color"} or kind["export"] == "flash"
        names = set(re.findall(r"transition=([a-z]+)", g))
        assert names <= xf and not names & set(CAT["filters"]["xfade_forbidden"]), kid
        assert timeline.xfade_name(kind) in names
    whole = timeline.build_video(check(plan()), catalog=CAT, vod_path="V.mp4", gfx_list="g.ffconcat").graph
    assert _filters_in(whole) <= allowed


def test_whip_chunks_get_their_own_blur_instance():
    p = plan()
    p["video"][1]["kind"] = p["video"][2]["kind"] = "whipL"
    g = timeline.build_video(check(p), catalog=CAT, vod_path="V.mp4").graph
    assert "avgblur@whipt1=" in g and "avgblur@whipt2=" in g
    assert re.findall(r"avgblur@whip(t\d) sizeX", g) and set(re.findall(r"avgblur@whip(t\d) sizeX", g)) == {"t1", "t2"}


def test_chunk_strings_are_the_ones_tools_parity_runs():
    sys.path.insert(0, str(ROOT / "tools" / "parity"))
    try:
        import chunks  # noqa: PLC0415
    finally:
        sys.path.remove(str(ROOT / "tools" / "parity"))
    for kid, kind in KINDS.items():
        for n in (2, 15):
            assert chunks.chunk_graph(kid, n, 30, 1, 640, 360) == \
                timeline.chunk_graph(kind, n, 30, 1, 640, 360, catalog=CAT), kid


def test_ffconcat_name_and_script_args(tmp_path):
    gfx = {"rate": {"num": 30000, "den": 1001}, "runs": [{"f0": 0, "f1": 3, "file": "t16x9_blank.png"},
                                                         {"f0": 3, "f1": 4, "file": "t16x9_00003.png"}]}
    assert timeline.ffconcat(gfx) == ("ffconcat version 1.0\nfile t16x9_blank.png\noption framerate 30000/1001\n"
                                      "duration 0.100100000\nfile t16x9_00003.png\noption framerate 30000/1001\n"
                                      "duration 0.033366667\nfile t16x9_00003.png\noption framerate 30000/1001\n")
    assert timeline.output_name("Helldivers2", 1890, 30, 1, "9x16") == "Helldivers2_Montage_01-03_9x16"
    assert timeline.output_name("Clip", 1799, 30000, 1001, "16x9") == "Clip_Montage_01-00_16x9"
    s = tmp_path / "g.txt"
    assert media.filter_script_args(s, 8) == ["-/filter_complex", str(s)]
    assert media.filter_script_args(s, 7) == ["-/filter_complex", str(s)]
    assert media.filter_script_args(s, 6) == ["-filter_complex_script", str(s)]
    assert media.filter_script_args(s, 0) == ["-/filter_complex", str(s)]


@needs_ffmpeg
def test_whole_graph_runs_in_ffmpeg_with_text(tmp_path):
    """Synthetic recording + a two-entry sprite list: the graph runs, gives exactly `frames` frames,
    and the sprite lands at its run (frame 10 on)."""
    src = tmp_path / "src.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "color=c=0x404040:s=1280x720:r=30:d=40", "-c:v", "libx264", "-g", "30", "-pix_fmt", "yuv420p",
                    str(src)], check=True)
    # sprites: blank, and an opaque white 1920×1080 picture
    for name, color in (("t16x9_blank.png", "black@0.0"), ("t16x9_00001.png", "white")):
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", f"color=c={color}:s=1920x1080,format=rgba",
                        "-frames:v", "1", str(tmp_path / name)], check=True)
    p = check(plan())
    (tmp_path / "g.ffconcat").write_text(timeline.ffconcat(_gfx(p)), encoding="utf-8")
    g = timeline.build_video(p, catalog=CAT, vod_path=str(src), gfx_list=str(tmp_path / "g.ffconcat"))
    script = timeline.write_script(tmp_path / "graph.txt", g.graph)
    args = [media.find_tool("ffmpeg"), "-nostdin", "-v", "error"]
    for inp in g.inputs:
        args += inp
    args += media.filter_script_args(script, media.ffmpeg_major()) + [
        "-map", "[vout]", "-frames:v", str(p["frames"]), "-f", "rawvideo", "-"]
    r = subprocess.run(args, capture_output=True)
    assert r.returncode == 0, r.stderr.decode()[-1500:]
    frame = 1920 * 1080 * 3 // 2
    frames = [r.stdout[i:i + frame] for i in range(0, len(r.stdout), frame)]
    assert len(frames) == 70
    lum = [f[1920 * 540 + 960] for f in frames]
    assert all(abs(v - 0x40 * 219 / 255 - 16) <= 3 for v in lum[:10]), lum[:10]   # grey (limited range)
    assert all(v >= 233 for v in lum[10:]), lum[10:14]                             # white sprite → Y 235
