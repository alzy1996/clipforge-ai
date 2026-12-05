"""T5: imported videos and images in the montage video (docs/05 §9.2). app/src/editor/export/fixtures/
plan_t5_media.json is written by the app test planMedia.t5.test.ts: a VOD #1 clip, then an imported video
("vid") and an imported image ("img") on MEDIA 1, wired for the engine. Their layers carry origin "file"
and the asset id as `clip`: check_plan must take them (not "not a clip of this job"), and build_video must
decode the asset's own file. A short real render runs on a test video and image made here (ffmpeg lavfi)."""

from __future__ import annotations

import copy
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from clipforge_engine import timeline
from clipforge_engine.core import load_catalog
from clipforge_engine.errors import EngineError

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = ROOT / "app" / "src" / "editor" / "export" / "fixtures" / "plan_t5_media.json"
SAMPLES = ROOT / "app" / "src" / "engine" / "fixtures" / "vod1_samples.json"


def load() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def check(plan: dict, assets: dict | None) -> dict:
    samples = json.loads(SAMPLES.read_text(encoding="utf-8"))
    return timeline.check_plan(plan, fmt="16x9", job_id=samples["job"]["id"],
                               kinds=set(timeline.kinds_by_id(load_catalog())),
                               clip_ids={c["id"] for c in samples["clips"]},
                               vod_duration=samples["vods"][0]["duration_s"], max_inputs=48, assets=assets)


def media_layers(plan: dict) -> list[dict]:
    return [lay for s in plan["video"] for lay in s.get("layers", []) if lay.get("origin")]


def test_app_plan_with_imported_video_and_image_passes_check_plan():
    doc = load()
    assert check(doc["plan"], doc["assets"]) is doc["plan"]
    lays = {lay["clip"]: lay for lay in media_layers(doc["plan"])}
    assert set(lays) == {"vid", "img"}
    assert lays["img"].get("still") is True and not lays["vid"].get("still")
    assert timeline.layer_assets(doc["plan"]) == {"vid", "img"}


def test_check_plan_refuses_bad_imported_layers():
    doc = load()
    for patch, why in (({"clip": "nope"}, "not an imported file"), ({"origin": "sfx"}, "unknown"),
                       ({"srcIn": 19.5}, "outside the file")):
        plan = copy.deepcopy(doc["plan"])
        lay = next(x for x in media_layers(plan) if x["clip"] == "vid")
        lay.update(patch)
        with pytest.raises(EngineError) as e:
            check(plan, doc["assets"])
        assert e.value.params["why"] == why
    # Without origin the asset id is not a clip of this job (what T5 sent before).
    plan = copy.deepcopy(doc["plan"])
    del next(x for x in media_layers(plan) if x["clip"] == "vid")["origin"]
    with pytest.raises(EngineError) as e:
        check(plan, doc["assets"])
    assert e.value.params["why"] == "not a clip of this job"


def test_build_video_decodes_the_asset_files():
    doc = load()
    g = timeline.build_video(doc["plan"], catalog=load_catalog(), vod_path="/vod.mp4",
                             asset_files={"vid": "/a/vid.mp4", "img": "/a/img.png"})
    paths = [inp[inp.index("-i") + 1] for inp in g.inputs]
    assert paths == ["/vod.mp4", "/a/vid.mp4", "/a/img.png"]
    assert "scale=1280:720:flags=bicubic" in g.graph                # stretched to the recording's size
    with pytest.raises(EngineError):
        timeline.build_video(doc["plan"], catalog=load_catalog(), vod_path="/vod.mp4", asset_files={"vid": "/a"})


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_short_real_render_of_an_imported_video_and_image(tmp_path: Path):
    ff = shutil.which("ffmpeg")
    vid, img = tmp_path / "vid.mp4", tmp_path / "img.png"
    subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "testsrc=s=160x120:r=25:d=2", "-pix_fmt", "yuv420p",
                    "-c:v", "libx264", str(vid)], check=True)
    subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=96x64", "-frames:v", "1", str(img)], check=True)
    doc = load()
    lays = {lay["clip"]: lay for lay in media_layers(doc["plan"])}
    plan = {**doc["plan"], "frames": 24, "out": {"aspect": "16x9", "w": 128, "h": 72}, "audio": [], "overlay": [],
            "video": [{"t": "clip", "f0": 0, "f1": 12, "layers": [{**lays["vid"], "srcIn": 0.5}]},
                      {"t": "clip", "f0": 12, "f1": 24, "layers": [lays["img"]]}]}
    check(plan, {"vid": 2.0, "img": 0.0})
    g = timeline.build_video(plan, catalog=load_catalog(), vod_path=str(tmp_path / "none.mp4"),
                             asset_files={"vid": str(vid), "img": str(img)})
    graph = tmp_path / "g.txt"
    graph.write_text(g.graph, encoding="utf-8")
    out = tmp_path / "out.mp4"
    args = [ff, "-v", "error", "-y"]
    for inp in g.inputs:
        args += inp
    args += ["-filter_complex_script", str(graph), "-map", "[vout]", "-frames:v", "24",
             "-fps_mode", "cfr", "-r", f"{plan['rate']['num']}/{plan['rate']['den']}", "-c:v", "libx264", str(out)]
    r = subprocess.run(args, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr[-1500:]
    n = subprocess.run([shutil.which("ffprobe") or "ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
                        "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(out)],
                       capture_output=True, text=True, check=True).stdout.strip()
    assert int(n) == 24
    # The last frame is the red image.
    px = subprocess.run([ff, "-v", "error", "-sseof", "-0.05", "-i", str(out), "-frames:v", "1", "-vf", "scale=1:1",
                         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    assert px[0] > 180 and px[1] < 80 and px[2] < 80
