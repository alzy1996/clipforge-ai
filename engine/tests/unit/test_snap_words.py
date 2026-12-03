"""SNAP cut points (docs/02 §4.7) and the WORDS stage with a fake transcriber (§4.5). No model, no network."""

from __future__ import annotations

import json

import numpy as np
import pytest

from clipforge_engine import jobs
from clipforge_engine.paths import DEFAULT_PROFILES_DIR
from clipforge_engine.procs import CancelToken
from clipforge_engine.profiles import Registry
from clipforge_engine.stages import common, snap as SN, words as WD
from clipforge_engine.util import utc_now

from .test_pick import _npz, fake_hear

KN = Registry(DEFAULT_PROFILES_DIR).get("generic").tuning["snap"]
NO = np.zeros(0)


def W(t0, t1):
    return {"t0": t0, "t1": t1}


# --- intervals + silences ---------------------------------------------------------------------
def test_complement_and_intersect():
    assert SN.complement([(2, 3), (5, 6)], 0, 8) == [(0, 2), (3, 5), (6, 8)]
    assert SN.intersect([(0, 2), (3, 5)], [(1, 4)]) == [(1, 2), (3, 4)]


def test_silence_needs_no_speech_and_a_quiet_moment():
    tM = np.round(np.arange(0.1, 20, 0.1), 1)
    M = np.full(tM.size, -40.0)
    M[(tM > 12.2) & (tM < 13.4)] = -20.0          # the pause 12–13 s is loud (game noise) → no silence
    B = np.full(tM.size, -30.0)
    sil = SN.silences([(10, 12), (13, 15)], 9, 16, tM, M, B, 0.3)
    assert [(round(a, 1), round(b, 1)) for a, b in sil] == [(9.0, 10.0), (15.0, 16.0)]
    assert SN.silences([(10, 12)], 9, 16, NO, NO, NO, 0.3) == [(9, 10), (12, 16)]   # no loudness → VAD only
    assert SN.silences([(10, 12), (12.2, 15)], 9, 16, NO, NO, NO, 0.3) == [(9, 10), (15, 16)]  # 0.2 s gap < 0.3


# --- in-point -----------------------------------------------------------------------------------
def test_in_point_kept_inside_a_silence():
    assert SN.snap_in(12.5, [(12, 13)], [], KN) == (12.5, "in_silence")


def test_in_point_moves_to_the_middle_of_the_nearest_silence_in_its_window():
    t, why = SN.snap_in(11.0, [(9, 10), (12.5, 14)], [], KN)    # window [9, 12]
    assert (t, why) == (9.5, "silence")


def test_in_point_stays_when_no_silence_is_near():
    assert SN.snap_in(30.0, [(9, 10)], [], KN) == (30.0, "no_silence")


def test_in_point_never_inside_a_word():
    t, why = SN.snap_in(30.0, [(29.0, 29.6)], [W(29.2, 29.9)], KN)  # silence mid 29.3 is inside a word
    assert t == 29.2 and why.endswith("+word_start")


# --- out-point ----------------------------------------------------------------------------------
def test_out_point_after_word_then_nearest_silence_middle():
    t, why = SN.snap_out(30.0, [(31.0, 33.0)], [W(29.5, 30.4)], [], NO, NO, KN)
    assert why == ["after_word", "silence"] and t == pytest.approx((31.0 + 32.8) / 2)


def test_out_point_completes_the_sentence_within_the_cap():
    words = [W(28.0, 28.5), W(29.6, 30.2), W(30.3, 31.0), W(31.1, 32.0)]
    segs = [[28.0, 32.0, 0, 3]]
    t, why = SN.snap_out(30.0, [(32.4, 40.0)], words, segs, NO, NO, KN)
    assert why[:2] == ["sentence", "after_word"] and t == pytest.approx(32.4)


def test_out_point_does_not_chase_a_sentence_beyond_the_cap():
    words = [W(29.6, 30.2), W(36.5, 37.0)]                               # sentence ends 7 s after out > 6 s cap
    t, why = SN.snap_out(30.0, [], words, [[29.6, 37.0, 0, 1]], NO, NO, KN)
    assert "sentence" not in why and t == pytest.approx(30.6)


def test_out_point_waits_for_the_laugh_to_end():
    ts = np.arange(0.0, 60.0, 0.48)
    s = np.where((ts > 28) & (ts < 33.5), 0.9, 0.05)
    t, why = SN.snap_out(30.0, [], [], [], ts, s, KN)
    assert "laugh" in why and 33.5 <= t <= 34.0


def test_laugh_extension_is_capped():
    ts = np.arange(0.0, 90.0, 0.48)
    s = np.full(ts.size, 0.9)
    t, why = SN.snap_out(30.0, [], [], [], ts, s, KN)
    assert "laugh" in why and t == pytest.approx(30.0 + KN["laugh_max_extend_s"])


def test_snap_clip_is_frame_aligned_and_repeatable():
    sil = [(9.0, 10.0), (31.0, 33.0)]
    a = SN.snap_clip((11.0, 30.0), sil, [W(29.5, 30.4)], [], NO, NO, KN, 30.0, 100.0)
    b = SN.snap_clip((11.0, 30.0), sil, [W(29.5, 30.4)], [], NO, NO, KN, 30.0, 100.0)
    assert a == b
    for k in ("in", "out"):
        assert abs(a[k] * 30 - round(a[k] * 30)) < 1e-6
    assert a["in"] == 9.5


# --- stage level ----------------------------------------------------------------------------------
D = 600.0


@pytest.fixture()
def vod_job(core, tmp_path):
    vod_file = tmp_path / "game.mp4"
    vod_file.write_bytes(b"\0" * 1000)
    now = utc_now()
    tracks = json.dumps([{"index": 0, "role": "mix", "lufs": -30.0}])
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, fps_num, fps_den, tracks_json, "
                   "created_at, updated_at) VALUES ('v_sw','sha256:sw',?,1000,?,30,1,?,?,?)",
                   (str(vod_file), D, tracks, now, now))
    job = core.create_job("v_sw", formats=["16x9"])
    sig = json.dumps({"signals": {}, "anchors": [], "pick_span": [100.0, 120.0]})
    for cid, rank, span in (("c_1", 1, (100.0, 120.0)), ("c_2", 2, (300.0, 320.0))):
        core.store.run("INSERT INTO clips (id, job_id, rank, kind, anchor_s, in_s, out_s, s_pre, s_final, signals_json, "
                       "created_at, updated_at) VALUES (?,?,?, 'skill', ?,?,?, 0.5, 0.5, ?, ?, ?)",
                       (cid, job, rank, span[0] + 5, span[0], span[1],
                        sig.replace("[100.0, 120.0]", f"[{span[0]}, {span[1]}]"), now, now))
    return job


class FakeASR:
    def __init__(self):
        self.detected, self.calls = 0, []

    def detect(self, audio):
        self.detected += 1
        return {"en": 0.2, "ar": 0.7, "fr": 0.1}

    def transcribe(self, audio, lang):
        self.calls.append(lang)
        return [{"t0": 3.0, "t1": 4.2, "words": [(3.0, 3.4, " Hello", 0.9), (3.5, 4.2, " there.", 0.8)]},
                {"t0": 22.5, "t1": 23.9, "words": [(22.5, 23.9, " Again", 0.7)]}]

    def describe(self):
        return {"model": "fake"}


@pytest.fixture()
def fake_asr(monkeypatch):
    asr = FakeASR()
    monkeypatch.setattr(WD, "make_transcriber", lambda ctx: asr)
    monkeypatch.setattr(WD.media, "decode_audio", lambda *a, **k: np.zeros(16000 * 31, np.float32))
    monkeypatch.setattr(WD, "vad_parts", lambda audio, knobs: [(3.0, 4.2), (22.5, 23.9)])
    return asr


def _run(core, job_id, stages):
    for st in stages:
        core.store.run("DELETE FROM stage_runs WHERE job_id=? AND stage=?", (job_id, st))
    ctx = core.job_ctx(job_id, CancelToken())
    jobs.run(ctx, stages={"words": WD.run, "snap": SN.run}, only=stages)
    return ctx


def test_words_stage_detects_once_locks_and_stores_vod_time(core, vod_job, fake_asr):
    ctx = core.job_ctx(vod_job, CancelToken())
    _npz(ctx.cache / "hear.npz", fake_hear(D, bursts=[("speech", 90, 130, 0.8), ("speech", 290, 330, 0.8)]),
         {"decodes": []})
    _run(core, vod_job, ("words",))
    assert core.job_status(vod_job)["status"] == "done"
    assert fake_asr.detected == 1 and fake_asr.calls == ["ar", "ar"]     # argmax over {en, ar}, then locked
    w = core.store.all("SELECT * FROM words WHERE clip_id='c_1' ORDER BY i")
    assert [(x["t0_s"], x["text"]) for x in w] == [(100.0, "Hello"), (100.5, "there."), (119.5, "Again")]  # range 97…128
    opts = json.loads(core.store.one("SELECT options_json FROM jobs WHERE id=?", (vod_job,))["options_json"])
    assert opts["caption_lang_locked"] == "ar"
    body = WD.load(ctx.cache, vod_job)
    assert body["clips"]["c_1"]["range"] == [97.0, 128.0] and body["clips"]["c_1"]["vad"][0] == [100.0, 101.2]
    _run(core, vod_job, ("words",))                                       # re-run: no second detection
    assert fake_asr.detected == 1


def test_words_skip_quiet_clips_and_keep_user_edits(core, vod_job, fake_asr):
    ctx = core.job_ctx(vod_job, CancelToken())
    _npz(ctx.cache / "hear.npz", fake_hear(D, bursts=[("speech", 90, 130, 0.8)]), {"decodes": []})
    core.store.run("INSERT INTO words (clip_id, i, t0_s, t1_s, text, user_text) VALUES ('c_1', 0, 101, 102, 'x', 'mine')")
    _run(core, vod_job, ("words",))
    assert fake_asr.calls == []                                           # c_1 has user words, c_2 has no speech
    assert core.store.one("SELECT user_text FROM words WHERE clip_id='c_1'")["user_text"] == "mine"
    clips = {c["id"]: c for c in core.list_clips(vod_job)}
    assert clips["c_2"]["captions_on"] == 0 and clips["c_1"]["captions_on"] == 1


def test_snap_stage_moves_cuts_keeps_user_trims_and_is_repeatable(core, vod_job, fake_asr):
    ctx = core.job_ctx(vod_job, CancelToken())
    _npz(ctx.cache / "hear.npz", fake_hear(D, bursts=[("speech", 90, 130, 0.8), ("speech", 290, 330, 0.8)]),
         {"decodes": []})
    core.store.run("UPDATE clips SET user_in_s=305, user_out_s=318 WHERE id='c_2'")
    _run(core, vod_job, ("words", "snap"))
    first = {c["id"]: c for c in core.list_clips(vod_job)}
    c1 = first["c_1"]
    assert (c1["in_s"], c1["out_s"]) != (100.0, 120.0)
    assert c1["out_s"] >= 119.5 + 0.4 + 0.4 - 1e-6                       # "Again" ends 120.9 → ≥ 0.4 s after it
    assert first["c_2"]["in_s"] == 300.0 and first["c_2"]["out_s"] == 320.0   # user trim → never re-snapped
    _run(core, vod_job, ("snap",))
    again = {c["id"]: c for c in core.list_clips(vod_job)}
    assert (again["c_1"]["in_s"], again["c_1"]["out_s"]) == (c1["in_s"], c1["out_s"])
    assert common.pick_span(core.store.one("SELECT * FROM clips WHERE id='c_1'")) == (100.0, 120.0)
