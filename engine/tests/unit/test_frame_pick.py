"""Frame pick by frame index (docs/05 §8.8 "Frame pick", §8.9 "Frame-pick test").

The real graph builder (timeline.build_video) runs on a synthetic recording whose frames carry their
own number in 16 px cells, at the left and the right edge of the picture. Every output frame's code
must equal the plan's srcFrame(k) = floor(s0 + k·speed + 1e−6): at speeds 0.25 … 4, with srcIn on a
frame and 0.6 frame past one, at 30/1 and 30000/1001, on both sides of a transition (a wipe: its left
edge shows A, its right edge B), with a 1-frame body and a 1-frame part of a split window. 0 frames off.
"""

from __future__ import annotations

import math
import subprocess
from pathlib import Path

import pytest

from clipforge_engine import media, timeline
from clipforge_engine.core import load_catalog

from tests.conftest import needs_ffmpeg

W, H = 128, 96          # the recording and the output (crop = the whole picture, scale 1:1)
CELL = 16               # code cells: 16 × 8 px, bits 0 … 10 down the left and the right edge
BITS = 11
SECONDS = 22


def _coded(path: Path, num: int, den: int) -> Path:
    n = math.ceil(SECONDS * num / den)
    frames = bytearray()
    for i in range(n):
        img = bytearray(b"\x80" * (W * H))
        for b in range(BITS):
            v = 0xFF if (i >> b) & 1 else 0x00
            for y in range(b * 8, b * 8 + 8):
                img[y * W:y * W + CELL] = bytes([v]) * CELL
                img[y * W + W - CELL:(y + 1) * W] = bytes([v]) * CELL
        frames += img
    args = ["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{H}",
            "-r", f"{num}/{den}", "-i", "-", "-c:v", "libx264", "-qp", "0", "-g", "30", "-pix_fmt", "yuv420p", str(path)]
    subprocess.run(args, input=bytes(frames), check=True, capture_output=True)
    return path


def _codes(raw: bytes) -> list[tuple[int, int]]:
    """(left code, right code) of every gray frame."""
    out = []
    for f in range(len(raw) // (W * H)):
        img = raw[f * W * H:(f + 1) * W * H]

        def read(x0: int) -> int:
            return sum(1 << b for b in range(BITS) if img[(b * 8 + 4) * W + x0 + CELL // 2] > 128)
        out.append((read(0), read(W - CELL)))
    return out


def _layer(clip: str, src_frame: float, speed: float, num: int, den: int) -> dict:
    return {"item": f"i_{clip}", "clip": clip, "srcIn": src_frame * den / num, "speed": speed,
            "crop": {"x": 0, "y": 0, "w": W, "h": H}}


def _plan(num: int, den: int, frac: float) -> tuple[dict, list[tuple[int, int, set[int] | None]]]:
    """A plan over every case + per output frame (left expected, right expected) as allowed sets."""
    video: list[dict] = []
    f = 0

    def clip(m: int, src: float, speed: float, name: str) -> None:
        nonlocal f
        video.append({"t": "clip", "f0": f, "f1": f + m, "layer": _layer(name, src, speed, num, den)})
        f += m

    def trans(n: int, a: tuple[float, float] | str, b: tuple[float, float] | str, splits: list[int]) -> None:
        """A wipe window of n frames whose sides start at source frame a[0] / b[0] (window frame 0),
        cut into spans at `splits` (window offsets)."""
        nonlocal f
        w0 = f
        edges = [0, *splits, n]
        for e0, e1 in zip(edges, edges[1:]):
            span = {"t": "trans", "f0": w0 + e0, "f1": w0 + e1, "w0": w0, "n": n, "kind": "wipeL", "params": {}}
            for side, v in (("a", a), ("b", b)):
                span[side] = "black" if v == "black" else _layer(f"c_{side}{w0}", v[0] + e0 * v[1], v[1], num, den)
            video.append(span)
        f += n

    clip(10, 100 + frac, 1.0, "c_s1")
    clip(9, 140 + frac, 0.25, "c_s025")
    clip(9, 160 + frac, 0.5, "c_s05")
    trans(8, (180 + frac, 1.0), (220 + frac, 1.5), [])
    clip(1, 240 + frac, 1.0, "c_one")                         # a 1-frame body beside two transitions
    trans(6, (250 + frac, 2.0), (300 + frac, 4.0), [1])      # a 1-frame part of a split window
    clip(8, 330 + frac, 2.0, "c_s2")
    clip(7, 360 + frac, 4.0, "c_s4")
    video.append({"t": "black", "f0": f, "f1": f + 3})
    f += 3
    trans(4, "black", (420 + frac, 1.5), [2])
    clip(5, 440 + frac, 1.5, "c_s15")
    plan = {"v": 1, "jobId": "j_t", "rev": 1, "rate": {"num": num, "den": den}, "frames": f,
            "out": {"aspect": "16x9", "w": W, "h": H}, "src": {"w": W, "h": H, "isVfr": False},
            "video": video, "overlay": [], "audio": []}

    def pick(layer: dict, k: int) -> int:
        return math.floor(layer["srcIn"] * num / den + k * layer["speed"] + 1e-6)

    expect: list[tuple[int, int, set[int] | None]] = []
    for s in video:
        for fr in range(s["f0"], s["f1"]):
            k = fr - s["f0"]
            if s["t"] == "black":
                expect.append((0, 0, None))
            elif s["t"] == "clip":
                n = pick(s["layer"], k)
                expect.append((n, n, None))
            else:
                ok = {pick(s[side], k) if s[side] != "black" else 0 for side in ("a", "b")}
                expect.append((-1, -1, ok))
    return plan, expect


def _run(plan: dict, vod: Path, tmp: Path) -> bytes:
    cat = load_catalog()
    g = timeline.build_video(plan, catalog=cat, vod_path=str(vod))
    script = timeline.write_script(tmp / "graph.txt", g.graph)
    args = [media.find_tool("ffmpeg"), "-nostdin", "-hide_banner", "-v", "error"]   # the engine's ffmpeg
    for inp in g.inputs:
        args += inp
    args += [*media.filter_script_args(script, media.ffmpeg_major()), "-map", "[vout]", "-frames:v", str(plan["frames"]),
             "-f", "rawvideo", "-pix_fmt", "gray", "-"]
    r = subprocess.run(args, capture_output=True)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")[-2000:]
    return r.stdout


@needs_ffmpeg
@pytest.mark.media
@pytest.mark.parametrize("num,den", [(30, 1), (30000, 1001)], ids=["30", "29.97"])
@pytest.mark.parametrize("frac", [0.0, 0.6], ids=["on-frame", "100.6"])
def test_every_output_frame_is_srcframe_k(tmp_path, num, den, frac):
    vod = _coded(tmp_path / "coded.mp4", num, den)
    plan, expect = _plan(num, den, frac)
    timeline.check_plan(plan, fmt="16x9", job_id="j_t", kinds=set(timeline.kinds_by_id(load_catalog())),
                        vod_duration=SECONDS, max_inputs=48)
    got = _codes(_run(plan, vod, tmp_path))
    assert len(got) == plan["frames"]
    off = []
    for fr, ((gl, gr), (el, er, allowed)) in enumerate(zip(got, expect)):
        if allowed is None:
            if (gl, gr) != (el, er):
                off.append((fr, (gl, gr), (el, er)))
        elif gl not in allowed or gr not in allowed:
            off.append((fr, (gl, gr), sorted(allowed)))
    assert off == [], f"{len(off)} frames off: {off[:8]}"


@needs_ffmpeg
@pytest.mark.media
def test_both_sides_of_a_wipe_are_seen(tmp_path):
    """The wipe test above is only as strong as the sides it shows: across a window the left edge
    shows A, the right edge B, for most frames (so both picks are checked, not just one)."""
    vod = _coded(tmp_path / "coded.mp4", 30, 1)
    plan, _ = _plan(30, 1, 0.0)
    got = _codes(_run(plan, vod, tmp_path))
    s = plan["video"][3]                                     # the 8-frame window, A at 180, B at 220 × 1.5
    a = [math.floor(180 + k) for k in range(8)]
    b = [math.floor(220 + 1.5 * k + 1e-6) for k in range(8)]
    window = got[s["f0"]:s["f1"]]
    assert sum(l == a[k] for k, (l, _) in enumerate(window)) >= 6
    assert sum(r == b[k] for k, (_, r) in enumerate(window)) >= 6


def test_src_frame_and_part_bounds():
    p = timeline.layer_part({"clip": "c", "srcIn": 100.6 / 30, "speed": 1.5, "crop": {"x": 0, "y": 0, "w": 2, "h": 2}},
                            frames=4, back=2, num=30, den=1)
    assert p.s0 == pytest.approx(100.6 - 3.0)
    assert [timeline.src_frame(p.s0, k, p.speed) for k in range(4)] == [97, 99, 100, 102]
    assert (p.start_frame, p.last_frame) == (97, 102)
    args = timeline.input_args(p, "v.mp4", 30, 1)
    assert args[args.index("-ss") + 1] == f"{96.5 / 30:.6f}"


@needs_ffmpeg
@pytest.mark.media
def test_part_is_cfr_reads_past_a_mid_gop_start(tmp_path):
    """ffprobe counts -read_intervals' +dur from the keyframe it seeks to: a part that starts 25 frames
    into a 30-frame GOP and runs 60 frames must still read as CFR (VOD #1: every part had fallen to
    the timestamp chain before this)."""
    from clipforge_engine.exporter import part_is_cfr
    from clipforge_engine.procs import CancelToken
    vod = _coded(tmp_path / "coded.mp4", 30, 1)                   # -g 30
    part = timeline.layer_part(_layer("c", 205, 1.0, 30, 1), frames=60, back=0, num=30, den=1)
    assert (part.start_frame, part.last_frame) == (205, 264)
    assert part_is_cfr(str(vod), part, 30, 1, CancelToken(), gop_s=1.0)
    assert part_is_cfr(str(vod), part, 30, 1, CancelToken())
