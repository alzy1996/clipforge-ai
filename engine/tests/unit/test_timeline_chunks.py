"""T6 whole-montage export (docs/05 §9.3): chunk boundaries (never inside a transition, ≤ 8 media items,
≤ 60 s), each chunk a plan of its own that picks exactly the frames the whole plan picks, the progress
units, the restart recovery of interrupted rows, and real chunked montages on a synthetic recording
(stitched frame count exact, frames equal to a one-run render, cancel mid-chunk, the QC re-render)."""

from __future__ import annotations

import json
import random
import time
from pathlib import Path

import pytest

from clipforge_engine import exporter, timeline
from clipforge_engine.core import APP_JOB_OPTIONS, Core, load_catalog
from clipforge_engine.util import utc_now

from tests.conftest import needs_ffmpeg
from tests.unit.test_app_commands import Events, _clip, _fake_vod
from tests.unit.test_timeline_export import _gray_frames, _psnr, noisy_vod, stage  # noqa: F401 (fixture)

KINDS = set(timeline.kinds_by_id(load_catalog()))


def lay(item: str, clip: str, src: float, speed: float = 1.0, crop=(0, 0, 1280, 720)) -> dict:
    x, y, w, h = crop
    return {"item": item, "clip": clip, "srcIn": src, "speed": speed, "crop": {"x": x, "y": y, "w": w, "h": h}}


def montage(lengths: list[int], *, num: int = 30, den: int = 1, every: int = 3, n: int = 14, seed: int = 0,
            fmt: str = "16x9") -> dict:
    """An Auto-Montage-like plan: clips back to back, a crossfade of n frames on every `every`-th cut
    (k = 2, 5, 8 … as autoMontage), clean cuts elsewhere, fade in / out from black at the ends."""
    rnd = random.Random(seed)
    clips = []
    for i, m in enumerate(lengths):
        speed = rnd.choice([1.0, 1.0, 1.5, 0.5])
        clips.append({"item": f"i{i}", "clip": f"c{i % 5}", "src": round(rnd.uniform(0, 40), 3), "speed": speed, "m": m})
    rate = num / den
    video, f = [], 0
    fi = 8
    pre_cut: dict[int, int] = {}
    for k in range(1, len(clips)):
        if (k - 2) % every == 0 and k >= 2:
            pre_cut[k] = n
    for i, c in enumerate(clips):
        L = lay(c["item"], c["clip"], c["src"], c["speed"])
        head = n - n // 2 if i in pre_cut else 0
        tail = n // 2 if (i + 1) in pre_cut else 0
        body0, body1 = f + head, f + c["m"] - tail
        if i == 0:
            video.append({"t": "trans", "f0": 0, "f1": fi, "w0": 0, "n": fi, "kind": "fade", "params": {},
                          "a": "black", "b": L})
            body0 = fi
        if i in pre_cut:
            pass  # the window was written by the previous clip
        start_src = c["src"] + (body0 - f) * c["speed"] / rate
        if body1 > body0:
            video.append({"t": "clip", "f0": body0, "f1": body1, "layer": {**L, "srcIn": start_src}})
        if (i + 1) in pre_cut:
            nxt = clips[i + 1]
            w0 = body1
            a = {**L, "srcIn": c["src"] + (w0 - f) * c["speed"] / rate}
            b = lay(nxt["item"], nxt["clip"], nxt["src"] - (n // 2) * nxt["speed"] / rate + 1.0, nxt["speed"])
            video.append({"t": "trans", "f0": w0, "f1": w0 + n, "w0": w0, "n": n, "kind": "fade", "params": {},
                          "a": a, "b": b})
        f += c["m"]
    last = video[-1]
    fo = 10
    if last["t"] == "clip" and last["f1"] - last["f0"] > fo:
        last["f1"] -= fo
        video.append({"t": "trans", "f0": last["f1"], "f1": f, "w0": last["f1"], "n": fo, "kind": "fade",
                      "params": {}, "a": {**last["layer"], "srcIn": last["layer"]["srcIn"]
                                          + (last["f1"] - last["f0"]) * last["layer"]["speed"] / rate}, "b": "black"})
    return {"v": 2, "jobId": "j1", "rev": 1, "rate": {"num": num, "den": den}, "frames": f,
            "out": {"aspect": fmt, "w": 1280, "h": 720}, "src": {"w": 1280, "h": 720, "isVfr": False},
            "video": video, "overlay": [], "audio": []}


def pick(plan: dict, k: int) -> tuple:
    """What output frame k shows: (span kind, item, source frame) for a clip span, the transition and
    its window slot for a trans span, black for a black span."""
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    s = next(s for s in plan["video"] if s["f0"] <= k < s["f1"])
    if s["t"] == "black":
        return ("black",)
    if s["t"] == "trans":
        sides = tuple((s[x]["item"], round(s[x]["srcIn"] * num / den - (s["f0"] - s["w0"]) * s[x]["speed"], 6))
                      if s[x] != "black" else "black" for x in ("a", "b"))
        return ("trans", s["kind"], k - s["f0"] + (s["f0"] - s["w0"]), sides)
    out = []
    for L in timeline.span_layers(s):
        part = timeline.layer_part(L, s["f1"] - s["f0"], 0, num, den)
        j = k - s["f0"]
        if part.src_frames:
            sf = part.src_frames[j]
        elif part.still:
            sf = part.start_frame
        else:
            sf = timeline.src_frame(part.s0, j, part.speed)
        tf = {key: (v[j] if isinstance(v, list) else v) for key, v in (L.get("tf") or {}).items()}
        out.append((L["item"], sf, json.dumps(tf, sort_keys=True)))
    fx = [{key: (v[k - s["f0"]] if isinstance(v, list) else v) for key, v in e.items()} for e in s.get("fx", [])]
    return ("clip", tuple(out), json.dumps(fx, sort_keys=True))


def windows(plan: dict) -> list[tuple[int, int]]:
    return [(min(s["f0"], s["w0"]), max(s["f1"], s["w0"] + s["n"])) for s in plan["video"] if s["t"] == "trans"]


def check_chunks(plan: dict, chunks: list[timeline.Chunk], max_s: float = timeline.CHUNK_MAX_S) -> None:
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    guard = round(timeline.CHUNK_GUARD_S * num / den)
    assert chunks[0].f0 == 0 and chunks[-1].f1 == plan["frames"]
    assert all(a.f1 == b.f0 for a, b in zip(chunks, chunks[1:]))
    for c in chunks[:-1]:
        b = c.f1
        # never inside a transition, and ≥ 1 s from every window
        assert all(b <= w0 - guard or b >= w1 + guard for w0, w1 in windows(plan)), (b, windows(plan))
        left = next(s for s in plan["video"] if s["f0"] < b <= s["f1"])
        right = next(s for s in plan["video"] if s["f0"] <= b < s["f1"])
        assert left["t"] == right["t"] == "clip"
    for c in chunks:
        assert c.items <= timeline.CHUNK_MAX_ITEMS
        assert c.frames * den / num <= max_s + 1e-9
    sub_ok(plan, chunks)


def sub_ok(plan: dict, chunks: list[timeline.Chunk]) -> None:
    """Every chunk's own plan passes the checks and shows, frame for frame, what the whole plan shows."""
    for c in chunks:
        sub = timeline.sub_plan(plan, c.f0, c.f1)
        timeline.check_plan(sub, fmt=plan["out"]["aspect"], job_id=plan["jobId"], kinds=KINDS)
        for k in range(c.f0, c.f1):
            assert pick(sub, k - c.f0) == pick(plan, k), (c, k)


# --- chunk maths (no ffmpeg) ----------------------------------------------------------------------------
def test_a_short_montage_is_one_chunk():
    p = montage([150, 120, 200, 90])
    assert timeline.plan_chunks(p) == [timeline.Chunk(0, p["frames"], 4, timeline.count_inputs(p))]


@pytest.mark.parametrize("rate", [(30, 1), (30000, 1001), (60, 1)])
def test_boundaries_on_a_long_montage(rate):
    num, den = rate
    rnd = random.Random(num)
    lengths = [rnd.randint(int(3 * num / den), int(14 * num / den)) for _ in range(40)]     # ~6 min
    p = montage(lengths, num=num, den=den, n=round(0.5 * num / den))
    chunks = timeline.plan_chunks(p)
    assert len(chunks) >= 6
    check_chunks(p, chunks)


def test_fuzz_chunks_of_random_montages():
    for seed in range(60):
        rnd = random.Random(seed)
        n = rnd.choice([2, 14, 30])
        lengths = [rnd.randint(2 * n + 2, 400) for _ in range(rnd.randint(1, 30))]
        p = montage(lengths, seed=seed, every=rnd.choice([1, 2, 3]), n=n)
        max_s = rnd.choice([2.0, 5.0, 60.0])
        chunks = timeline.plan_chunks(p, max_s=max_s, max_items=rnd.choice([1, 3, 8]))
        assert chunks[0].f0 == 0 and chunks[-1].f1 == p["frames"]
        assert all(a.f1 == b.f0 and a.f1 > a.f0 for a, b in zip(chunks, chunks[1:]))
        guard = 30
        for c in chunks[:-1]:
            assert all(c.f1 <= w0 - guard or c.f1 >= w1 + guard for w0, w1 in windows(p)), (seed, c)
        sub_ok(p, chunks)


def test_no_place_to_cut_keeps_the_chunk_whole():
    """Back-to-back transitions (clips shorter than 2 s between crossfades): the chunk runs on to the
    first allowed boundary instead of splitting a transition."""
    p = montage([40] * 12 + [900], every=1, n=14)
    chunks = timeline.plan_chunks(p, max_s=2.0)
    xf = [w for w in windows(p) if w[0] > 8 and w[1] < p["frames"] - 10]           # the crossfades
    long = [c for c in chunks if c.frames > 60]
    assert len(long) == 1 and long[0].f0 <= xf[0][0] and long[0].f1 == xf[-1][1] + 30   # the first allowed frame
    assert all(c.f1 <= w0 - 30 or c.f1 >= w1 + 30 for c in chunks[:-1] for w0, w1 in windows(p))
    sub_ok(p, chunks)


def test_a_cut_clip_slices_its_ramp_transform_and_effects():
    m = 200
    sf = [100 + (k * 3) // 2 for k in range(m)]
    L = {**lay("i0", "c0", 100 / 30), "srcFrames": sf, "speed": 1.5,
         "tf": {"x": list(range(m)), "y": 10, "w": 640, "h": 360, "rot": [0.5 * k for k in range(m)], "opacity": 1}}
    p = montage([m, 200])
    p["video"] = [{"t": "clip", "f0": 0, "f1": m, "layers": [L, lay("i9", "c1", 5.0, 0.5)],
                   "fx": [{"fx": "shake", "w": 1344, "h": 756, "x": [k % 7 for k in range(m)], "y": 3}]},
                  {"t": "clip", "f0": m, "f1": 2 * m, "layer": lay("i1", "c2", 9.0)}]
    p["frames"] = 2 * m
    chunks = timeline.plan_chunks(p, max_s=3.0)
    assert [c.f1 for c in chunks] == [90, 180, 270, 360, 400]
    sub_ok(p, chunks)
    s = timeline.sub_plan(p, 90, 180)["video"][0]
    assert s["layers"][0]["srcFrames"] == sf[90:180] and s["layers"][0]["tf"]["x"] == list(range(90, 180))
    assert s["layers"][0]["tf"]["y"] == 10 and s["fx"][0]["x"] == [k % 7 for k in range(90, 180)]
    assert s["layers"][1]["srcIn"] == pytest.approx(5.0 + 90 * 0.5 / 30)


def test_sub_gfx_and_chunk_list():
    gfx = {"v": 1, "aspect": "16x9", "w": 64, "h": 36, "rate": {"num": 30, "den": 1}, "frames": 100,
           "files": ["a.png", "b.png", "c.png"],
           "runs": [{"f0": 0, "f1": 40, "file": "a.png"}, {"f0": 40, "f1": 70, "file": "b.png"},
                    {"f0": 70, "f1": 100, "file": "c.png"}]}
    g = timeline.sub_gfx(gfx, 50, 80)
    assert g["frames"] == 30 and g["files"] == ["b.png", "c.png"]
    assert g["runs"] == [{"f0": 0, "f1": 20, "file": "b.png"}, {"f0": 20, "f1": 30, "file": "c.png"}]
    text = timeline.chunk_list(["x_000.ts", "x_001.ts"], [1001, 30], 30000, 1001)
    assert text.splitlines() == ["ffconcat version 1.0", "file x_000.ts", "duration 33.400033333",
                                 "file x_001.ts", "duration 1.001000000"]


def test_progress_units_count_audio_chunks_stitch_and_qc_for_both_formats():
    assert exporter.progress_units(300, 2, [True, False]) == 300 * (1 + 3 + 2)
    assert exporter.progress_units(300, 1, [False]) == 900


def test_engine_start_recovers_interrupted_rows_and_their_part(paths, tmp_path):
    core = Core(paths)
    vid = _fake_vod(core, tmp_path)
    job = core.create_job(vid, formats=["16x9"])
    out = tmp_path / "out"
    out.mkdir()
    part = out / "Game_Montage_05-00_16x9.part"
    part.write_bytes(b"\0" * 1000)
    done = out / "Game_Montage_05-00_9x16.mp4"
    done.write_bytes(b"\0" * 10)
    now = utc_now()
    for rid, fmt, status, path in (("te_1", "16x9", "running", str(part)), ("te_2", "9x16", "done", str(done)),
                                   ("te_3", "9x16", "queued", None)):
        core.store.run("INSERT INTO timeline_exports (id, job_id, rev, batch_id, format, status, path, created_at, "
                       "updated_at) VALUES (?,?,1,'m_1',?,?,?,?,?)", (rid, job, fmt, status, path, now, now))
    core.shutdown()
    again = Core(paths)
    try:
        rows = {r["id"]: r for r in again.store.all("SELECT id, status, error_code, path FROM timeline_exports")}
        assert rows["te_1"] == {"id": "te_1", "status": "failed", "error_code": "INTERRUPTED", "path": None}
        assert rows["te_3"]["status"] == "failed" and rows["te_3"]["error_code"] == "INTERRUPTED"
        assert rows["te_2"] == {"id": "te_2", "status": "done", "error_code": None, "path": str(done)}
        assert not part.exists() and done.exists()
    finally:
        again.shutdown()


# --- real chunked montages ---------------------------------------------------------------------------------
@pytest.fixture()
def ev_core(paths):
    ev = Events()
    c = Core(paths, emit=ev)
    yield c, ev
    c.shutdown()


def real_plan(job: str, fmt: str, out: tuple[int, int]) -> dict:
    """8 s on the 12 s noisy recording: c_1, a 10-frame crossfade, c_2, a clean cut, c_3."""
    cw = 1280 if fmt == "16x9" else 404
    crop = ((1280 - cw) // 2, 0, cw, 720)
    L = lambda c, s: lay(f"i_{c}", c, s, crop=crop)  # noqa: E731
    video = [{"t": "clip", "f0": 0, "f1": 60, "layer": L("c_1", 1.0)},
             {"t": "trans", "f0": 60, "f1": 70, "w0": 60, "n": 10, "kind": "fade", "params": {},
              "a": L("c_1", 3.0), "b": L("c_2", 4.5)},
             {"t": "clip", "f0": 70, "f1": 150, "layer": L("c_2", 4.8333)},
             {"t": "clip", "f0": 150, "f1": 240, "layer": L("c_3", 8.0)}]
    audio = [{"item": f"i_{c}", "clip": c, "f0": a, "f1": b, "srcIn": s, "gain": 1.0, "fadeIn": 0, "fadeOut": 0,
              "curve": "cut"} for c, a, b, s in (("c_1", 0, 65, 1.0), ("c_2", 65, 150, 4.6667), ("c_3", 150, 240, 8.0))]
    return {"v": 2, "jobId": job, "rev": 3, "rate": {"num": 30, "den": 1}, "frames": 240,
            "out": {"aspect": fmt, "w": out[0], "h": out[1]}, "src": {"w": 1280, "h": 720, "isVfr": False},
            "video": video, "overlay": [], "audio": audio}


def setup_job(core, vod: Path) -> str:
    v = core.add_vod(str(vod), recording_check_s=0.0)
    job = core.create_job(v["vod_id"], formats=["16x9"], options=dict(APP_JOB_OPTIONS))
    for cid, r, a, b in (("c_1", 1, 0.5, 4.0), ("c_2", 2, 4.0, 8.0), ("c_3", 3, 8.0, 11.5)):
        _clip(core, job, cid, r, a, b)
    return job


def run_real(core, ev, job: str, tmp_path: Path, name: str, formats=("16x9", "9x16")) -> tuple[dict, list]:
    sizes = {"16x9": (640, 360), "9x16": (360, 640)}
    sid = stage(core, job, {f: real_plan(job, f, sizes[f]) for f in formats})
    n0 = len(ev.of("export.timeline.done"))
    bid = core.export_timeline(sid, job, 3, list(formats), str(tmp_path / name))["batch_id"]
    end = time.monotonic() + 300
    while len(ev.of("export.timeline.done")) == n0:
        assert time.monotonic() < end and not ev.of("export.timeline.failed"), ev.of("export.timeline.failed")
        time.sleep(0.05)
    done = ev.of("export.timeline.done")[-1]
    files = [f for f in ev.of("export.timeline.file") if f["batch_id"] == bid]
    return done, files


@needs_ffmpeg
@pytest.mark.media
def test_stitched_montage_has_exact_frames_equal_to_a_one_run_render(ev_core, noisy_vod, tmp_path, monkeypatch):
    core, ev = ev_core
    monkeypatch.setattr(timeline, "CHUNK_MAX_S", 2.0)                    # 8 s → 5 chunks (one runs long)
    assert [c.f1 for c in timeline.plan_chunks(real_plan("j", "16x9", (640, 360)))] == [30, 100, 160, 220, 240]
    job = setup_job(core, noisy_vod)
    done, files = run_real(core, ev, job, tmp_path, "chunked")
    assert (done["files_ok"], done["files_failed"]) == (2, 0)
    prog = [p for p in ev.of("export.timeline.progress")]
    assert prog[0]["stage"] == "audio" and prog[-1]["overall_pct"] == 100.0
    assert all(b["overall_pct"] <= a["overall_pct"] for b, a in zip(prog, prog[1:]))
    assert {p.get("chunks") for p in prog if p["stage"] == "video"} >= {5}
    for f in files:
        assert f["qc_pass"] and f["frames"] == 240 and not f["rerendered"]
        assert not list(Path(f["path"]).parent.glob("*.part"))
    rows = core.store.all("SELECT format, qc_json, path FROM timeline_exports ORDER BY format")
    assert [json.loads(r["qc_json"])["chunks"] for r in rows] == [5, 5]
    chunked = {f["format"]: f["path"] for f in files}

    monkeypatch.setattr(timeline, "CHUNK_MAX_S", 600.0)                  # the same plan in one run
    _, files1 = run_real(core, ev, job, tmp_path, "whole")
    for f in files1:
        a, b = _gray_frames(chunked[f["format"]]), _gray_frames(f["path"])
        assert len(a) == len(b) == 240
        for k in range(1, 239):
            same = _psnr(a[k], b[k])
            assert same > 35 and same > _psnr(a[k], b[k - 1]) and same > _psnr(a[k], b[k + 1]), (f["format"], k)


@needs_ffmpeg
@pytest.mark.media
def test_a_format_that_fails_qc_is_rendered_once_more(ev_core, noisy_vod, tmp_path, monkeypatch):
    core, ev = ev_core
    monkeypatch.setattr(timeline, "CHUNK_MAX_S", 3.0)
    real_qc = exporter.montage_qc
    calls = []

    def flaky(path, *a, **kw):
        q = real_qc(path, *a, **kw)
        calls.append(path)
        if len(calls) == 1:
            q = {**q, "frames_ok": False, "pass": False, "frames": 239}
        return q
    monkeypatch.setattr(exporter, "montage_qc", flaky)
    done, files = run_real(core, ev, setup_job(core, noisy_vod), tmp_path, "retry", formats=("16x9",))
    assert len(calls) == 2 and done["files_ok"] == 1
    assert files[0]["qc_pass"] and files[0]["rerendered"] is True
    q = json.loads(core.store.one("SELECT qc_json FROM timeline_exports")["qc_json"])
    assert q["attempts"] == 2 and q["rerendered"] and q["first_qc"]["what"] == "frames"
    assert [p.name for p in (tmp_path / "retry").iterdir()] == [Path(files[0]["path"]).name]


@needs_ffmpeg
@pytest.mark.media
def test_cancel_mid_chunk_leaves_no_part(ev_core, noisy_vod, tmp_path, monkeypatch):
    core, ev = ev_core
    monkeypatch.setattr(timeline, "CHUNK_MAX_S", 1.0)
    job = setup_job(core, noisy_vod)
    plan = real_plan(job, "9x16", (1080, 1920))
    sid = stage(core, job, {"9x16": plan})
    out = tmp_path / "m"
    bid = core.export_timeline(sid, job, 1, ["9x16"], str(out))["batch_id"]
    end = time.monotonic() + 120
    while not any(p.get("chunk", 0) >= 2 and p["file_pct"] > 0 for p in ev.of("export.timeline.progress")):
        assert time.monotonic() < end and not ev.of("export.timeline.done"), ev.names()
        time.sleep(0.02)
    work = core.paths.cache / "stage" / sid / "work"
    assert list(work.glob("chunk_9x16_000.ts"))                          # the first chunk is done
    t0 = time.monotonic()
    assert core.export_timeline_cancel(bid)["status"] == "cancelling"
    failed = ev.wait_for("export.timeline.failed", 10)
    assert time.monotonic() - t0 < 2.0 and failed["code"] == "CANCELLED"
    assert list(out.glob("*")) == []
    assert not (core.paths.cache / "stage" / sid).exists()
    row = core.store.one("SELECT status, path FROM timeline_exports")
    assert row == {"status": "cancelled", "path": None}


def test_smoke_lists_the_chunk_muxer_and_demuxer():
    import importlib.util
    root = Path(__file__).resolve().parents[3]
    spec = importlib.util.spec_from_file_location("smoke_bundle", root / "tools" / "win" / "smoke_bundle.py")
    smoke = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(smoke)
    assert {"mp4", "mpegts"} <= smoke.MUXERS and {"mpegts", "concat", "mov"} <= smoke.DEMUXERS
    listing = " File formats:\n D. = Demuxing supported\n .E = Muxing supported\n ---\n  E mp4             MP4\n  E mpegts          MPEG-TS\n"
    assert smoke.Smoke.names(listing) == {"mp4", "mpegts"}
