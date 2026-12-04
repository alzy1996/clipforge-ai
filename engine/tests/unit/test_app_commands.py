"""Engine commands added for the "App first" v0.1 app (docs/02 §7.1, docs/04 step 2).

Pure logic runs everywhere; the proxy + export tests make a synthetic 20-s video with ffmpeg
(no real recording, no models needed).
"""

from __future__ import annotations

import hashlib
import io
import json
import threading
import time
import zipfile
from pathlib import Path

import pytest

from clipforge_engine import hardware, jobs, models
from clipforge_engine.core import APP_JOB_OPTIONS, Core
from clipforge_engine.errors import Cancelled, EngineError
from clipforge_engine.procs import CancelToken
from clipforge_engine.stages import words
from clipforge_engine.util import utc_now

from tests.conftest import needs_ffmpeg


class Events:
    """Thread-safe event sink with a wait helper."""

    def __init__(self) -> None:
        self.items: list[tuple[str, dict]] = []
        self._cv = threading.Condition()

    def __call__(self, name: str, data: dict) -> None:
        with self._cv:
            self.items.append((name, data))
            self._cv.notify_all()

    def names(self) -> list[str]:
        with self._cv:
            return [n for n, _ in self.items]

    def of(self, name: str) -> list[dict]:
        with self._cv:
            return [d for n, d in self.items if n == name]

    def wait_for(self, name: str, timeout: float = 120.0) -> dict:
        end = time.monotonic() + timeout
        with self._cv:
            while True:
                hits = [d for n, d in self.items if n == name]
                if hits:
                    return hits[-1]
                left = end - time.monotonic()
                if left <= 0:
                    raise AssertionError(f"no {name} event; got {[n for n, _ in self.items]}")
                self._cv.wait(left)


@pytest.fixture()
def ev_core(paths):
    ev = Events()
    c = Core(paths, emit=ev)
    yield c, ev
    c.shutdown()


def _fake_vod(core: Core, tmp_path: Path, vid: str = "v_a", fp: str = "sha256:aa") -> str:
    f = tmp_path / f"{vid}.mp4"
    f.write_bytes(b"\0" * 100)
    now = utc_now()
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, tracks_json, created_at, "
                   "updated_at) VALUES (?,?,?,100,60,'[]',?,?)", (vid, fp, str(f), now, now))
    return vid


def _clip(core: Core, job_id: str, cid: str, rank: int, t0: float, t1: float, status: str = "kept") -> None:
    now = utc_now()
    core.store.run("INSERT INTO clips (id, job_id, kind, anchor_s, in_s, out_s, s_skill, s_funny, s_pre, s_final, "
                   "rank, status, signals_json, captions_on, created_at, updated_at) "
                   "VALUES (?,?,'skill',?,?,?,0.5,0.1,0.5,0.5,?,?,'{}',0,?,?)",
                   (cid, job_id, (t0 + t1) / 2, t0, t1, rank, status, now, now))


# --- plan: app jobs stop before RENDER ----------------------------------------------------------
def test_plan_for_stops_before_render_and_progress_reaches_100(core, tmp_path):
    assert jobs.plan_for({}) == jobs.STAGE_ORDER
    assert jobs.plan_for(APP_JOB_OPTIONS) == jobs.STAGE_ORDER[:-1]
    vid = _fake_vod(core, tmp_path)
    job_id = core.create_job(vid, formats=["16x9"], options=dict(APP_JOB_OPTIONS))
    calls, events = [], []

    def make(name):
        def fn(ctx):
            calls.append(name)
            (ctx.cache / f"{name}.out").write_text(name)
            return f"{name}.out"
        return fn
    ctx = core.job_ctx(job_id, CancelToken(), lambda e, d: events.append((e, d)))
    jobs.run(ctx, stages={n: make(n) for n in jobs.STAGE_ORDER})
    assert calls == list(jobs.STAGE_ORDER[:-1])               # no render
    assert core.store.one("SELECT status FROM jobs WHERE id=?", (job_id,))["status"] == "done"
    pcts = [d["overall_pct"] for e, d in events if e == "job.progress"]
    assert pcts == sorted(pcts) and pcts[-1] == 100.0
    assert ("job.done", {"job_id": job_id, "clips": 0}) in events


# --- settings defaults ---------------------------------------------------------------------------
def test_settings_get_fills_the_export_folder_default(core):
    r = core.settings_get("export.out_dir")
    assert r["is_default"] is True and r["value"].endswith("ClipForge")
    core.settings_set("export.out_dir", "D:/Clips")
    assert core.settings_get("export.out_dir") == {"key": "export.out_dir", "value": "D:/Clips", "is_default": False}
    assert core.settings_get("ui.lang") == {"key": "ui.lang", "value": None, "is_default": True}


# --- job.list + vod.remove -------------------------------------------------------------------------
def test_job_list_counts_clips_and_names_the_recording(core, tmp_path):
    vid = _fake_vod(core, tmp_path, "v_b", "sha256:bb")
    job_id = core.create_job(vid, formats=["16x9", "9x16"])
    _clip(core, job_id, "c_1", 1, 1.0, 5.0, "kept")
    _clip(core, job_id, "c_2", 2, 9.0, 15.0, "deleted")
    _clip(core, job_id, "c_3", 3, 20.0, 25.0, "candidate")
    rows = core.list_jobs()
    assert len(rows) == 1
    r = rows[0]
    assert (r["job_id"], r["vod_id"], r["vod_name"]) == (job_id, vid, "v_b.mp4")
    assert (r["clips"], r["kept"], r["deleted"], r["formats"]) == (3, 1, 1, ["16x9", "9x16"])
    with pytest.raises(EngineError) as e:
        core.list_jobs(0)
    assert e.value.code == "BAD_ARGS"


def test_vod_remove_is_busy_while_queued_then_forgets_rows_keeps_labels(core, tmp_path):
    vid = _fake_vod(core, tmp_path, "v_c", "sha256:cc")
    job_id = core.create_job(vid, formats=["16x9"])
    _clip(core, job_id, "c_9", 1, 1.0, 5.0)
    core.set_label("c_9", "KEEP")
    with core._qlock:
        core._queue.append(("job", job_id))
    with pytest.raises(EngineError) as e:
        core.remove_vod(vid)
    assert e.value.code == "BUSY"
    with core._qlock:
        core._queue.clear()
    cache = core.paths.cache_for("sha256:cc")
    (cache / "previews").mkdir(parents=True)
    vod_file = Path(core.get_vod(vid)["path"])
    assert core.remove_vod(vid, delete_cache=True) == {"vod_id": vid, "removed": True}
    assert core.store.one("SELECT COUNT(*) AS n FROM jobs")["n"] == 0
    assert core.store.one("SELECT COUNT(*) AS n FROM clips")["n"] == 0
    assert core.store.one("SELECT COUNT(*) AS n FROM labels")["n"] == 1     # Sam's verdicts stay
    assert not cache.exists()
    assert vod_file.exists()                                                # the recording is never touched


def test_label_none_unkeeps_without_leaving_a_delete(core, tmp_path):
    """Un-ticking a kept clip (Enter / the tick, docs/03 §9) is NONE: back to a candidate, no label row."""
    vid = _fake_vod(core, tmp_path, "v_l", "sha256:ll")
    job_id = core.create_job(vid, formats=["16x9"])
    _clip(core, job_id, "c_l", 1, 1.0, 5.0)

    def state():
        status = core.store.one("SELECT status FROM clips WHERE id='c_l'")["status"]
        return status, [r["verdict"] for r in core.store.all("SELECT verdict FROM labels")]

    assert core.set_label("c_l", "KEEP") == {"clip_id": "c_l", "verdict": "KEEP"}
    assert state() == ("kept", ["KEEP"])
    assert core.set_label("c_l", "NONE") == {"clip_id": "c_l", "verdict": "NONE"}
    assert state() == ("candidate", [])
    core.set_label("c_l", "DELETE")
    assert state() == ("deleted", ["DELETE"])
    with pytest.raises(EngineError) as e:
        core.set_label("c_l", "MAYBE")
    assert e.value.code == "BAD_ARGS"


# --- exports: argument checks + queue cancel ---------------------------------------------------------
def test_export_start_checks_arguments(core, tmp_path):
    vid = _fake_vod(core, tmp_path, "v_d", "sha256:dd")
    job_id = core.create_job(vid, formats=["16x9"])
    _clip(core, job_id, "c_d", 1, 1.0, 5.0)
    out = str(tmp_path / "out")
    for args, bad in [(([], ["16x9"], "A", out), "clip_ids"), ((["c_d", "c_d"], ["16x9"], "A", out), "clip_ids"),
                      ((["c_d"], [], "A", out), "formats"), ((["c_d"], ["4x3"], "A", out), "formats"),
                      ((["c_d"], ["16x9"], "B", out), "layout"), ((["c_d"], ["16x9"], "A", "rel/dir"), "out_dir")]:
        with pytest.raises(EngineError) as e:
            core.start_export(*args)
        assert (e.value.code, e.value.params) == ("BAD_ARGS", {"arg": bad})
    with pytest.raises(EngineError) as e:
        core.start_export(["c_nope"], ["16x9"], "A", out)
    assert e.value.code == "NOT_FOUND"


def test_export_cancel_while_queued(ev_core, tmp_path):
    core, ev = ev_core
    vid = _fake_vod(core, tmp_path, "v_e", "sha256:ee")
    job_id = core.create_job(vid, formats=["16x9"])
    _clip(core, job_id, "c_e", 1, 1.0, 5.0)
    gate = threading.Event()
    core._current, core._current_kind = ("j_busy", CancelToken()), "job"   # pretend the lane is busy
    with core._qlock:
        core._worker = threading.Thread(target=gate.wait)                    # a worker that never pops
        core._worker.start()
    try:
        r = core.start_export(["c_e"], ["16x9"], "A", str(tmp_path / "out"))
        assert r["queue_position"] == 1                                      # first in line
        assert core.cancel_export(r["batch_id"]) == {"batch_id": r["batch_id"], "status": "cancelled"}
        assert ev.of("export.failed")[-1] == {"batch_id": r["batch_id"], "code": "CANCELLED",
                                              "key": "err.cancelled", "params": {}}
        with pytest.raises(EngineError):
            core.cancel_export(r["batch_id"])
    finally:
        gate.set()
        core._current, core._current_kind = None, None


def test_queue_position_counts_the_items_ahead(ev_core, tmp_path):
    """0 = the lane was idle and the item starts now, n = n-th in line, the same count job.status gives.
    The UI marks a scan or an export "queued" only for n > 0: a 1 for an idle lane showed a running
    export as "waits for the current scan"."""
    core, _ = ev_core
    vid = _fake_vod(core, tmp_path, "v_q", "sha256:qq")
    job_id = core.create_job(vid, formats=["16x9"])
    _clip(core, job_id, "c_q", 1, 1.0, 5.0)
    gate = threading.Event()
    with core._qlock:
        core._worker = threading.Thread(target=gate.wait)                    # a worker that never pops
        core._worker.start()
    out = str(tmp_path / "out")
    try:
        first = core.start_export(["c_q"], ["16x9"], "A", out)
        assert first["queue_position"] == 0                                  # idle lane: starts now
        core._current, core._current_kind = ("j_busy", CancelToken()), "job"  # now the lane is busy
        second = core.start_export(["c_q"], ["16x9"], "A", out)
        assert second["queue_position"] == 2                                 # behind `first`
        scan = core.start_job(vod_id=vid, formats=["16x9"])
        assert scan["queue_position"] == 3 == core.job_status(scan["job_id"])["queue_position"]
        assert core.cancel_job(scan["job_id"])["status"] == "cancelled"
        for b in (first, second):
            assert core.cancel_export(b["batch_id"])["status"] == "cancelled"
    finally:
        gate.set()
        core._current, core._current_kind = None, None


def test_cancel_lands_the_moment_an_item_leaves_the_queue(ev_core, tmp_path, monkeypatch):
    """No gap between "not queued any more" and "running": a cancel sent as the heavy lane picks the
    item up reaches its token (export batch and job)."""
    core, _ = ev_core
    vid = _fake_vod(core, tmp_path, "v_g", "sha256:gg")
    job_id = core.create_job(vid, formats=["16x9"])
    _clip(core, job_id, "c_g", 1, 1.0, 5.0)
    seen, done = {}, threading.Event()

    def fake_export(batch_id, token=None):
        seen["export"] = (core.cancel_export(batch_id), token.cancelled)
        done.set()

    def fake_job(ident, token=None, emit=None, only=None):
        seen["job"] = (core.cancel_job(ident), token.cancelled)
        done.set()

    monkeypatch.setattr(core, "_run_export", fake_export)
    monkeypatch.setattr(core, "run_job", fake_job)
    b = core.start_export(["c_g"], ["16x9"], "A", str(tmp_path / "out"))["batch_id"]
    assert done.wait(10)
    assert seen["export"] == ({"batch_id": b, "status": "cancelling"}, True)
    done.clear()
    core.enqueue(job_id)
    assert done.wait(10)
    assert seen["job"] == ({"job_id": job_id, "status": "cancelling"}, True)
    for _ in range(200):                      # the lane clears "current" right after the item
        if core.busy is None:
            break
        time.sleep(0.01)
    assert core.busy is None


# --- heartbeat + hardware helpers ---------------------------------------------------------------------
def test_heartbeat_is_sent_idle_and_names_downloads(core):
    assert core.heartbeat() == {"downloads": []}
    core._current, core._current_kind = ("b_1", CancelToken()), "export"
    try:
        assert core.heartbeat() == {"batch_id": "b_1", "stage": "export", "downloads": []}
    finally:
        core._current, core._current_kind = None, None


def test_driver_check_and_disk_low(tmp_path, monkeypatch):
    assert hardware.driver_ok("566.36", "win32") and not hardware.driver_ok("517.00", "win32")
    assert hardware.driver_ok("525.60.13", "linux") and not hardware.driver_ok("bad", "linux")
    monkeypatch.setattr(hardware, "disk_free_mb", lambda p: 1500)
    hardware.check_disk(tmp_path, 400)
    with pytest.raises(EngineError) as e:
        hardware.check_disk(tmp_path, 600)
    assert e.value.code == "DISK_LOW" and e.value.params["need_gb"] == 1.6 and e.value.params["free_gb"] == 1.5


# --- GPU_BUSY pause ----------------------------------------------------------------------------------
class _Ctx:
    def __init__(self) -> None:
        self.job_id, self.stage, self.token = "j_x", "words", CancelToken()
        self.events: list[tuple[str, dict]] = []
        self.progressed: list[float] = []

    def emit(self, e: str, d: dict) -> None:
        self.events.append((e, d))

    def progress(self, pct: float, force: bool = False) -> None:
        self.progressed.append(pct)


def test_vram_gate_pauses_until_the_game_frees_memory():
    ctx = _Ctx()
    seq = iter([2000, 2500, 7000])
    gpus = lambda: [{"name": "RTX 3070", "vram_mb": 8192, "free_mb": next(seq)}]   # noqa: E731
    words.vram_gate(ctx, 2560, poll_s=0.0, gpus_fn=gpus)
    paused = [d for e, d in ctx.events if e == "job.paused"]
    assert len(paused) == 2 and paused[0]["key"] == "err.gpu_busy"
    assert paused[0]["params"] == {"need_gb": 3.0, "free_gb": 2.0}
    assert ctx.progressed == [0]                       # one progress event clears the pause in the app


def test_vram_gate_cancel_and_no_gpu():
    ctx = _Ctx()
    words.vram_gate(ctx, 2560, poll_s=0.0, gpus_fn=lambda: [])      # nothing to measure → go on
    assert ctx.events == []
    ctx.token.cancel()
    with pytest.raises(Cancelled):
        words.vram_gate(ctx, 2560, poll_s=0.0, gpus_fn=lambda: [{"vram_mb": 8192, "free_mb": 100}])


# --- models: status + the cuBLAS wheel pack ----------------------------------------------------------
def _wheel(members: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for n, b in members.items():
            z.writestr(n, b)
        z.writestr("nvidia/cublas/bin/nvblas64_12.dll", b"not needed")
    return buf.getvalue()


def _wheel_spec(whl: bytes, dlls: dict[str, bytes]) -> dict:
    return {"name": "nvidia-cublas-test", "licence": "test",
            "wheel": {"url": "https://example.invalid/pkg/test.whl", "file": "test.whl", "size": len(whl),
                      "sha256": hashlib.sha256(whl).hexdigest()},
            "files": {n: (len(b), hashlib.sha256(b).hexdigest()) for n, b in dlls.items()},
            "members": {n: f"nvidia/cublas/bin/{n}" for n in dlls}}


class _Srv:
    def __init__(self, data: bytes) -> None:
        self.data, self.calls = data, []

    def __call__(self, url: str, start: int, timeout: float):
        self.calls.append(start)

        class R(io.BytesIO):
            status = 206 if start else 200
        return R(self.data[start:])


def _noise(n: int, salt: str) -> bytes:
    """Incompressible test bytes (so the wheel is as big as its content)."""
    return b"".join(hashlib.sha256(f"{salt}{i}".encode()).digest() for i in range(n // 32 + 1))[:n]


def test_fetch_wheel_unpacks_only_the_pinned_dlls_and_deletes_the_wheel(tmp_path):
    dlls = {"cublas64_12.dll": _noise(5000, "a"), "cublasLt64_12.dll": _noise(9000, "b")}
    whl = _wheel({f"nvidia/cublas/bin/{n}": b for n, b in dlls.items()})
    spec = _wheel_spec(whl, dlls)
    folder = tmp_path / "cuda"
    folder.mkdir()
    (folder / "test.whl.part").write_bytes(whl[:1000])          # a stopped download resumes
    srv = _Srv(whl)
    seen = []
    models.fetch_wheel(spec, folder, progress=lambda d, t: seen.append((d, t)), opener=srv)
    assert len(whl) > 14000 and srv.calls == [1000]
    assert sorted(p.name for p in folder.iterdir()) == ["cublas64_12.dll", "cublasLt64_12.dll", "manifest.json"]
    models.verify_manifest(folder)
    assert seen[-1] == (len(whl), len(whl))
    mf = json.loads((folder / "manifest.json").read_text())
    assert mf["source"] == spec["wheel"]["url"] and set(mf["files"]) == set(dlls)


def test_fetch_wheel_rejects_a_bad_member(tmp_path):
    dlls = {"cublas64_12.dll": b"A" * 100}
    whl = _wheel({"nvidia/cublas/bin/cublas64_12.dll": b"X" * 100})   # wheel ok, DLL content wrong
    spec = _wheel_spec(whl, dlls)
    with pytest.raises(EngineError) as e:
        models.fetch_wheel(spec, tmp_path, opener=_Srv(whl))
    assert e.value.code == "MODEL_DOWNLOAD"
    assert not (tmp_path / "cublas64_12.dll").exists()


def test_models_status_states(paths, monkeypatch):
    monkeypatch.setattr(models, "cuda_needed", lambda: False)
    st = models.status(paths)
    w = st["models"][0]
    assert (w["name"], w["kind"], w["state"], w["needed"], w["done_bytes"]) == ("whisper", "model", "missing", True, 0)
    assert w["size_bytes"] == sum(s for s, _ in models.WHISPER["files"].values())
    c = st["models"][1]
    assert (c["name"], c["kind"], c["needed"], c["size_bytes"]) == ("cuda", "gpu_lib", False, models.CUDA["wheel"]["size"])
    assert st["ready"] is False
    d = models.whisper_dir(paths)
    d.mkdir(parents=True)
    (d / "model.bin.part").write_bytes(b"\0" * 1234)
    assert models.status(paths)["models"][0]["state"] == "partial"
    assert models.status(paths)["models"][0]["done_bytes"] == 1234
    assert models.status(paths, frozenset({"whisper"}))["models"][0]["state"] == "downloading"


def test_whisper_device_on_windows_needs_the_pack(paths, monkeypatch):
    monkeypatch.setattr(models.sys, "platform", "win32")
    assert models.whisper_device(paths) == ("cpu", "int8", 1)       # no cuBLAS pack → CPU, never a crash
    assert models.whisper_device(None) == ("cpu", "int8", 1)


def test_models_download_events_and_cancel(ev_core, monkeypatch):
    core, ev = ev_core
    started = threading.Event()

    def fake_download(paths, name, progress, check):
        progress(10, 100)
        started.set()
        for _ in range(500):
            check()
            time.sleep(0.01)
        progress(100, 100)
    monkeypatch.setattr(models, "download", fake_download)
    monkeypatch.setattr(hardware, "check_disk", lambda p, n: None)
    assert core.models_download("whisper") == {"name": "whisper", "state": "downloading"}
    assert started.wait(5)
    assert core.models_status()["models"][0]["state"] == "downloading"
    assert core.models_cancel("whisper")["state"] == "cancelling"
    failed = ev.wait_for("models.failed", 10)
    assert failed == {"name": "whisper", "code": "CANCELLED", "key": "err.cancelled", "params": {}}
    assert ev.of("models.progress")[0] == {"name": "whisper", "done_bytes": 10, "total_bytes": 100, "pct": 10.0}
    with pytest.raises(EngineError):
        core.models_download("llama")


# --- logs ----------------------------------------------------------------------------------------------
def test_logs_export_zips_the_log_folder(core):
    (core.paths.logs / "engine-20261204.log").write_text("hello log", encoding="utf-8")
    z = core.logs_export()["zip_path"]
    assert Path(z).parent == core.paths.root / "exports"
    with zipfile.ZipFile(z) as f:
        names = f.namelist()
        assert "logs/engine-20261204.log" in names and "about.json" in names
        assert json.loads(f.read("about.json"))["protocol"] == 1


# --- with ffmpeg: proxy + export end to end -------------------------------------------------------------
@needs_ffmpeg
@pytest.mark.media
def test_clip_preview_proxy_then_export_batch(ev_core, hd2_like_vod, tmp_path):
    from clipforge_engine import media
    core, ev = ev_core
    vod = core.add_vod(str(hd2_like_vod), recording_check_s=0.0)
    job_id = core.create_job(vod["vod_id"], formats=["16x9", "9x16"], options=dict(APP_JOB_OPTIONS))
    _clip(core, job_id, "c_p1", 1, 2.0, 6.0)

    # clip.preview makes the 540p proxy over [in − 10, out + 10] (clamped to the video)
    pv = core.clip_preview("c_p1")
    assert pv["proxy_t0_s"] == 0.0 and abs(pv["proxy_duration_s"] - 16.0) < 0.01
    probe = media.ffprobe_json(pv["proxy_path"], CancelToken())
    v = next(s for s in probe["streams"] if s["codec_type"] == "video")
    assert (v["height"], v["codec_name"]) == (540, "h264")
    assert any(s["codec_type"] == "audio" for s in probe["streams"])
    row = next(r for r in core.list_clips(job_id) if r["id"] == "c_p1")
    assert row["proxy_path"] == pv["proxy_path"] and row["proxy_t0_s"] == 0.0
    mtime = Path(pv["proxy_path"]).stat().st_mtime
    assert core.clip_preview("c_p1")["proxy_path"] == pv["proxy_path"]
    assert Path(pv["proxy_path"]).stat().st_mtime == mtime           # still covers the clip → not re-made

    # export.start renders the kept clip in both formats, file by file, with QC
    out = tmp_path / "exports"
    r = core.start_export(["c_p1"], ["16x9", "9x16"], "C", str(out))
    done = ev.wait_for("export.done", 300)
    assert done == {"batch_id": r["batch_id"], "out_dir": str(out), "files_ok": 2, "files_failed": 0}
    files = ev.of("export.file")
    assert [f["format"] for f in files] == ["16x9", "9x16"]
    assert all(f["qc_pass"] and Path(f["path"]).exists() and f["captions"] == "none" for f in files)
    # the sound check's own targets travel with each file, so the app never keeps a copy (generic profile)
    assert {(f["target_lufs"], f["tp_max_db"]) for f in files} == {(-14, -1.0)}
    prog = ev.of("export.progress")
    assert [(p["files_done"], p["files_total"]) for p in prog] == [(0, 2), (1, 2)]
    assert not list(out.glob("*.part"))
    assert core.store.one("SELECT COUNT(*) AS n FROM exports WHERE status='done'")["n"] == 2


@needs_ffmpeg
@pytest.mark.media
def test_export_cancel_mid_file_leaves_no_half_file(ev_core, hd2_like_vod, tmp_path):
    core, ev = ev_core
    vod = core.add_vod(str(hd2_like_vod), recording_check_s=0.0)
    job_id = core.create_job(vod["vod_id"], formats=["16x9"], options=dict(APP_JOB_OPTIONS))
    _clip(core, job_id, "c_c1", 1, 0.0, 18.0)
    out = tmp_path / "exports"
    r = core.start_export(["c_c1"], ["16x9"], "A", str(out))
    ev.wait_for("export.progress", 60)
    # The progress comes before the file's loudness passes: wait until the encode is writing its .part.
    deadline = time.monotonic() + 60
    while not list(out.glob("*.part")) and time.monotonic() < deadline:
        time.sleep(0.02)
    assert list(out.glob("*.part")), "the encode never started"
    assert core.cancel_export(r["batch_id"])["status"] in ("cancelling", "cancelled")
    failed = ev.wait_for("export.failed", 60)
    assert failed["code"] == "CANCELLED"
    assert not list(out.glob("*.mp4")) and not list(out.glob("*.part"))
    assert core.store.one("SELECT status FROM exports")["status"] == "cancelled"
