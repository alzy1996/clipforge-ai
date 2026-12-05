"""The montage export through Core (docs/05 §8.8, §8.9): export.stage / put / timeline / cancel, the
checks, the heavy lane, remove_vod, the INTERRUPTED rows, and real montages on a synthetic recording
(a one-clip montage against T2's single-clip export; cancel mid-encode)."""

from __future__ import annotations

import base64
import json
import subprocess
import threading
import time
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import media
from clipforge_engine.core import APP_JOB_OPTIONS, Core
from clipforge_engine.errors import EngineError
from clipforge_engine.procs import CancelToken
from clipforge_engine.util import utc_now

from tests.conftest import needs_ffmpeg
from tests.unit.test_app_commands import Events, _clip, _fake_vod


def b64(b: bytes) -> str:
    return base64.b64encode(b).decode("ascii")


def blank_png(w: int, h: int) -> bytes:
    r = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", f"color=c=black@0.0:s={w}x{h},format=rgba",
                        "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"], capture_output=True, check=True)
    return r.stdout


def layer(clip: str, src: float, w: int = 1280, h: int = 720, speed: float = 1.0) -> dict:
    return {"item": f"i_{clip}", "clip": clip, "srcIn": src, "speed": speed, "crop": {"x": 0, "y": 0, "w": w, "h": h}}


def one_clip_plan(job_id: str, clip: str, src: float, frames: int, fmt: str = "16x9", out=(1280, 720),
                  fade_in: int = 0, fade_out: int = 0, curve: str = "cut") -> dict:
    w, h = out
    crop_w = 1280 if fmt == "16x9" else 404
    return {"v": 1, "jobId": job_id, "rev": 7, "rate": {"num": 30, "den": 1}, "frames": frames,
            "out": {"aspect": fmt, "w": w, "h": h}, "src": {"w": 1280, "h": 720, "isVfr": False},
            "video": [{"t": "clip", "f0": 0, "f1": frames,
                       "layer": {**layer(clip, src), "crop": {"x": (1280 - crop_w) // 2, "y": 0, "w": crop_w, "h": 720}}}],
            "overlay": [], "audio": [{"item": f"i_{clip}", "clip": clip, "f0": 0, "f1": frames, "srcIn": src,
                                      "gain": 1.0, "fadeIn": fade_in, "fadeOut": fade_out, "curve": curve}]}


def gfx_for(plan: dict) -> dict:
    a = plan["out"]["aspect"]
    return {"v": 1, "aspect": a, "w": plan["out"]["w"], "h": plan["out"]["h"], "rate": plan["rate"],
            "frames": plan["frames"], "files": [f"t{a}_blank.png"],
            "runs": [{"f0": 0, "f1": plan["frames"], "file": f"t{a}_blank.png"}]}


def stage(core: Core, job_id: str, plans: dict[str, dict], png: bytes | None = None) -> str:
    sid = core.export_stage(job_id)["stage_id"]
    for fmt, p in plans.items():
        core.export_put(sid, f"plan_{fmt}.json", b64(json.dumps(p).encode()))
        core.export_put(sid, f"gfx_{fmt}.json", b64(json.dumps(gfx_for(p)).encode()))
        core.export_put(sid, f"t{fmt}_blank.png", b64(png or blank_png(p["out"]["w"], p["out"]["h"])))
    return sid


def busy_lane(core: Core):
    gate = threading.Event()
    core._current, core._current_kind = ("j_busy", CancelToken()), "job"
    with core._qlock:
        core._worker = threading.Thread(target=gate.wait)
        core._worker.start()
    return gate


@pytest.fixture()
def ev_core(paths):
    ev = Events()
    c = Core(paths, emit=ev)
    yield c, ev
    c.shutdown()


PNG = b"\x89PNG\r\n\x1a\n0000"


# --- commands and checks (no ffmpeg) --------------------------------------------------------------------
def test_checks_before_anything_is_queued(ev_core, tmp_path):
    core, _ = ev_core
    vid = _fake_vod(core, tmp_path)                                   # 60 s
    job = core.create_job(vid, formats=["16x9"])
    _clip(core, job, "c_1", 1, 1.0, 5.0)
    with pytest.raises(EngineError) as e:
        core.export_stage("j_nope")
    assert e.value.code == "NOT_FOUND"
    good = one_clip_plan(job, "c_1", 1.0, 60)
    sid = stage(core, job, {"16x9": good}, PNG)
    out = str(tmp_path / "out")
    for args, arg in [((sid, job, 1, [], out), "formats"), ((sid, job, 1, ["4x3"], out), "formats"),
                      ((sid, job, -1, ["16x9"], out), "rev"), ((sid, job, 1, ["16x9"], "rel/dir"), "out_dir")]:
        with pytest.raises(EngineError) as e:
            core.export_timeline(*args)
        assert (e.value.code, e.value.params) == ("BAD_ARGS", {"arg": arg})
    # 9:16 was asked but not staged
    with pytest.raises(EngineError) as e:
        core.export_timeline(sid, job, 1, ["16x9", "9x16"], out)
    assert e.value.code == "PLAN_INVALID" and e.value.params == {"path": "plan_9x16.json", "why": "not staged"}
    # a clip of another job; the refused start leaves the stage usable
    bad = one_clip_plan(job, "c_other", 1.0, 60)
    core.export_put(sid, "plan_16x9.json", b64(json.dumps(bad).encode()))
    with pytest.raises(EngineError) as e:
        core.export_timeline(sid, job, 1, ["16x9"], out)
    assert e.value.params == {"path": "plan_16x9.json:video[0].layer.clip", "why": "not a clip of this job"}
    # past the recording's end
    core.export_put(sid, "plan_16x9.json", b64(json.dumps(one_clip_plan(job, "c_1", 59.0, 60)).encode()))
    with pytest.raises(EngineError) as e:
        core.export_timeline(sid, job, 1, ["16x9"], out)
    assert e.value.params["why"] == "outside the recording"
    # a sprite that is not a PNG
    core.export_put(sid, "plan_16x9.json", b64(json.dumps(good).encode()))
    core.export_put(sid, "t16x9_blank.png", b64(b"GIF89a"))
    with pytest.raises(EngineError) as e:
        core.export_timeline(sid, job, 1, ["16x9"], out)
    assert e.value.params == {"path": "t16x9_blank.png", "why": "not a PNG"}
    core.export_put(sid, "t16x9_blank.png", b64(PNG))
    assert core.store.one("SELECT COUNT(*) AS n FROM timeline_exports")["n"] == 0
    assert core.export_stage_drop(sid) == {"stage_id": sid, "dropped": True}


def test_timeline_too_long(core, tmp_path):
    """T6 lifts the T3 cap of 48 inputs for the montage: it holds per chunk (one ffmpeg run each)."""
    vid = _fake_vod(core, tmp_path)
    job = core.create_job(vid, formats=["16x9"])
    _clip(core, job, "c_1", 1, 1.0, 50.0)
    p = one_clip_plan(job, "c_1", 1.0, 10)
    p["video"] = [{"t": "clip", "f0": i, "f1": i + 1, "layer": layer("c_1", 1.0 + i / 30)} for i in range(49)]
    p["frames"] = 49
    p["audio"] = []
    sid = stage(core, job, {"16x9": p}, PNG)
    r = core.export_timeline(sid, job, 1, ["16x9"], str(tmp_path / "o"))     # 49 inputs: two chunks
    assert core.export_timeline_cancel(r["batch_id"])["status"] in ("cancelled", "cancelling")
    # back-to-back transitions leave no place to cut: that one chunk needs 25 × 2 + 24 = 74 decoders
    video, f = [], 0
    for i in range(25):
        if i:
            video.append({"t": "clip", "f0": f, "f1": f + 1, "layer": layer("c_1", 1.0 + f / 30)})
            f += 1
        video.append({"t": "trans", "f0": f, "f1": f + 2, "w0": f, "n": 2, "kind": "fade", "params": {},
                      "a": layer("c_1", 1.0 + f / 30), "b": layer("c_1", 2.0 + f / 30)})
        f += 2
    p = {**p, "video": video, "frames": f}
    sid = stage(core, job, {"16x9": p}, PNG)
    with pytest.raises(EngineError) as e:
        core.export_timeline(sid, job, 1, ["16x9"], str(tmp_path / "o"))
    assert (e.value.code, e.value.params) == ("TIMELINE_TOO_LONG", {"inputs": 74, "max": 48})


def test_queued_montage_blocks_remove_vod_then_cancel_and_cascade(ev_core, tmp_path):
    core, ev = ev_core
    vid = _fake_vod(core, tmp_path)
    job = core.create_job(vid, formats=["16x9"])
    _clip(core, job, "c_1", 1, 1.0, 5.0)
    sid = stage(core, job, {"16x9": one_clip_plan(job, "c_1", 1.0, 30), "9x16": one_clip_plan(
        job, "c_1", 1.0, 30, "9x16", (1080, 1920))}, PNG)
    gate = busy_lane(core)
    try:
        r = core.export_timeline(sid, job, 7, ["9x16", "16x9"], str(tmp_path / "out"))
        assert r["queue_position"] == 1 and r["batch_id"].startswith("m_")
        rows = core.store.all("SELECT format, status, rev FROM timeline_exports ORDER BY format")
        assert rows == [{"format": "16x9", "status": "queued", "rev": 7}, {"format": "9x16", "status": "queued", "rev": 7}]
        assert core._timeline_exports[r["batch_id"]]["formats"] == ["16x9", "9x16"]
        with pytest.raises(EngineError) as e:                                     # no KeyError on clip_ids
            core.remove_vod(vid)
        assert (e.value.code, e.value.params) == ("BUSY", {"what": "vod", "id": vid, "why": "export"})
        with pytest.raises(EngineError) as e:
            core.export_put(sid, "x.json", b64(b"{}"))
        assert e.value.code == "BUSY"
        assert core.export_timeline_cancel(r["batch_id"]) == {"batch_id": r["batch_id"], "status": "cancelled"}
        assert ev.of("export.timeline.failed")[-1] == {"batch_id": r["batch_id"], "code": "CANCELLED",
                                                       "key": "err.cancelled", "params": {}}
        assert {x["status"] for x in core.store.all("SELECT status FROM timeline_exports")} == {"cancelled"}
        assert not (core.paths.cache / "stage" / sid).exists()
        with pytest.raises(EngineError):
            core.export_timeline_cancel(r["batch_id"])
    finally:
        gate.set()
        core._current, core._current_kind = None, None
    core.remove_vod(vid)
    assert core.store.one("SELECT COUNT(*) AS n FROM timeline_exports")["n"] == 0   # vods → jobs → rows


def test_heartbeat_names_the_montage_and_engine_start_marks_rows_interrupted(paths, tmp_path, monkeypatch):
    ev = Events()
    core = Core(paths, emit=ev)
    vid = _fake_vod(core, tmp_path)
    job = core.create_job(vid, formats=["16x9"])
    _clip(core, job, "c_1", 1, 1.0, 5.0)
    sid = stage(core, job, {"16x9": one_clip_plan(job, "c_1", 1.0, 30)}, PNG)
    inside, release = threading.Event(), threading.Event()

    def fake(c, b, token):
        inside.set()
        release.wait(10)
    from clipforge_engine import exporter
    monkeypatch.setattr(exporter, "run_timeline_batch", fake)
    bid = core.export_timeline(sid, job, 1, ["16x9"], str(tmp_path / "o"))["batch_id"]
    assert inside.wait(10)
    assert core.heartbeat() == {"batch_id": bid, "stage": "export", "downloads": []}
    core.store.run("UPDATE timeline_exports SET status='running'")
    (paths.cache / "stage" / "s_stale").mkdir(parents=True)
    release.set()
    core.shutdown()
    again = Core(paths)
    try:
        row = again.store.one("SELECT status, error_code FROM timeline_exports")
        assert row == {"status": "failed", "error_code": "INTERRUPTED"}
        assert list((paths.cache / "stage").iterdir()) == []             # stages go at engine start
    finally:
        again.shutdown()


def test_protocol_commands_exist():
    import clipforge_engine.engine as eng
    src = Path(eng.__file__).read_text(encoding="utf-8")
    for cmd in ("export.stage", "export.put", "export.stage.drop", "export.timeline", "export.timeline.cancel"):
        assert f'"{cmd}": lambda a: core.' in src, cmd


# --- real montages ------------------------------------------------------------------------------------------
@pytest.fixture(scope="module")
def noisy_vod(tmp_path_factory) -> Path:
    """12 s, 1280×720 testsrc2 at 30 fps, keyframe every 1 s; one stereo track of seeded pink noise
    (a pure tone would make the lag check ambiguous)."""
    out = tmp_path_factory.mktemp("montage") / "HELLDIVERS 2_noise.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=12",
                    "-f", "lavfi", "-i", "anoisesrc=d=12:c=pink:r=44100:a=0.2:seed=7,aformat=channel_layouts=stereo",
                    "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "192k", str(out)], check=True)
    return out


def _gray_frames(path: str, w: int = 160, h: int = 90) -> np.ndarray:
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-vf", f"scale={w}:{h}:flags=area",
                          "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, h, w).astype(np.float64)


def _pcm(path: str) -> np.ndarray:
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "44100",
                          "-f", "f32le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype="<f4").astype(np.float64)


def _psnr(a: np.ndarray, b: np.ndarray) -> float:
    mse = float(np.mean((a - b) ** 2))
    return 99.0 if mse == 0 else 10 * np.log10(255 ** 2 / mse)


@needs_ffmpeg
@pytest.mark.media
def test_a_one_clip_montage_matches_t2s_single_clip_export(ev_core, noisy_vod, tmp_path):
    core, ev = ev_core
    vod = core.add_vod(str(noisy_vod), recording_check_s=0.0)
    job = core.create_job(vod["vod_id"], formats=["16x9"], options=dict(APP_JOB_OPTIONS))
    _clip(core, job, "c_1", 1, 2.0, 6.0)
    t2 = core.start_export(["c_1"], ["16x9"], "A", str(tmp_path / "t2"))
    ev.wait_for("export.done", 300)
    t2_path = ev.of("export.file")[-1]["path"]

    plan = one_clip_plan(job, "c_1", 2.0, 120)
    sid = stage(core, job, {"16x9": plan})
    r = core.export_timeline(sid, job, 7, ["16x9"], str(tmp_path / "m"))
    done = ev.wait_for("export.timeline.done", 300)
    assert done["batch_id"] == r["batch_id"] and (done["files_ok"], done["files_failed"]) == (1, 0)
    f = ev.of("export.timeline.file")[-1]
    assert f["qc_pass"] and f["error"] is None and f["frames"] == 120 and f["encoder"]
    assert Path(f["path"]).name == "Helldivers2_Montage_00-04_16x9.mp4"
    prog = ev.of("export.timeline.progress")
    assert [p["stage"] for p in prog][0] == "audio" and prog[-1]["overall_pct"] == 100.0
    assert all(b["overall_pct"] <= a["overall_pct"] for b, a in zip(prog, prog[1:]))
    row = core.store.one("SELECT * FROM timeline_exports")
    assert row["status"] == "done" and row["rev"] == 7 and row["size_bytes"] == Path(f["path"]).stat().st_size
    assert json.loads(row["qc_json"])["pass"] is True
    assert not (core.paths.cache / "stage" / sid).exists() and not list(Path(f["path"]).parent.glob("*.part"))

    # 2 channels; loudness within 0.5 LU of T2's file
    probe = media.ffprobe_json(f["path"], CancelToken())
    a = next(s for s in probe["streams"] if s["codec_type"] == "audio")
    assert a["channels"] == 2 and int(a["sample_rate"]) == 44100
    lt2 = media.loudness(t2_path, CancelToken(), true_peak=True)
    assert abs(f["lufs"] - lt2["i"]) <= 0.5
    # audio lag 0 ± 1 ms by cross-correlation (middle 2 s, away from the edges)
    x, y = _pcm(f["path"]), _pcm(t2_path)
    seg = slice(44100, 3 * 44100)
    best = max(range(-200, 201), key=lambda d: float(np.dot(x[seg], y[seg.start + d:seg.stop + d])))
    assert abs(best) <= 44, best
    # identical frames: each montage frame matches T2's same frame better than its neighbours
    m, t = _gray_frames(f["path"]), _gray_frames(t2_path)
    assert len(m) == len(t) == 120
    for k in range(1, 119):
        same = _psnr(m[k], t[k])
        assert same > 38 and same > _psnr(m[k], t[k - 1]) and same > _psnr(m[k], t[k + 1]), k


@needs_ffmpeg
@pytest.mark.media
def test_cancel_mid_encode_leaves_no_half_file(ev_core, noisy_vod, tmp_path):
    core, ev = ev_core
    vod = core.add_vod(str(noisy_vod), recording_check_s=0.0)
    job = core.create_job(vod["vod_id"], formats=["16x9"], options=dict(APP_JOB_OPTIONS))
    _clip(core, job, "c_1", 1, 0.5, 11.0)
    plan = one_clip_plan(job, "c_1", 0.5, 300, "9x16", (1080, 1920))
    sid = stage(core, job, {"9x16": plan})
    out = tmp_path / "m"
    bid = core.export_timeline(sid, job, 1, ["9x16"], str(out))["batch_id"]
    end = time.monotonic() + 120
    while not any(p["stage"] == "video" and p["file_pct"] > 0 for p in ev.of("export.timeline.progress")):
        assert time.monotonic() < end, ev.names()
        time.sleep(0.05)
    t0 = time.monotonic()
    assert core.export_timeline_cancel(bid)["status"] == "cancelling"
    failed = ev.wait_for("export.timeline.failed", 10)
    assert time.monotonic() - t0 < 2.0
    assert failed["code"] == "CANCELLED"
    assert list(out.glob("*")) == []
    assert core.store.one("SELECT status FROM timeline_exports")["status"] == "cancelled"
    assert not (core.paths.cache / "stage" / sid).exists()
    for _ in range(200):
        if core.busy is None:
            break
        time.sleep(0.01)
    assert core.busy is None
