"""PICK (docs/02 §4.4): anchors, merge / split / widen, the inactive rule, scores per mode, top N +
diversity, and a re-run that keeps what the user set. Signals are synthetic; constants come from
the shipped profiles, as in the engine."""

from __future__ import annotations

import io
import json

import numpy as np
import pytest

from clipforge_engine import jobs
from clipforge_engine.paths import DEFAULT_PROFILES_DIR
from clipforge_engine.procs import CancelToken
from clipforge_engine.profiles import Profile, Registry, deep_merge
from clipforge_engine.stages import pick as P
from clipforge_engine.util import utc_now

REG = Registry(DEFAULT_PROFILES_DIR)
GEN, HD2 = REG.get("generic"), REG.get("helldivers2")
PK = GEN["pick"]
D = 1200.0                                     # 20-min VOD → top N = clamp(⌈8 × 1/3⌉, 10, 20) = 10


def A(t, kind="loud", value=0.5, pre=6.0, post=6.0, name=""):
    return P.Anchor(float(t), kind, value, pre, post, name)


def fake_hear(duration, bursts=(), loud=(), mic=None):
    """YAMNet-like arrays: quiet background, group bursts (group, t0, t1, p), loudness bursts (t0, t1, +dB)
    on the primary track, and — when `mic` is a list of bursts — a separate mic track."""
    n = int((duration - 0.975) / 0.48) + 1
    t = 0.4875 + 0.48 * np.arange(n)
    arr = {"t": t.astype(np.float32)}
    for g in ("laugh", "scream", "cheer", "explosion", "gunfire", "speech"):
        arr[g] = np.full(n, 0.02, np.float16)
    for g, a, b, p in bursts:
        arr[g][(t >= a) & (t <= b)] = p
    tM = np.round(np.arange(0.1, duration, 0.1), 1)
    for key, track in (("", loud), ("_mic", mic)):
        if track is None:
            continue
        M = np.full(tM.size, -35.0)
        for a, b, db in track:
            M[(tM >= a) & (tM <= b)] += db
        arr[f"tM{key}"], arr[f"M{key}"] = tM.astype(np.float32), M.astype(np.float32)
    return arr


def fake_see(duration, motion=5.0):
    t = np.arange(0.0, duration, 1.0)
    mo = np.full(t.size, motion, np.float32)
    mo[0] = np.nan
    return {"t": t, "motion": mo, "luma": np.full(t.size, 0.3, np.float32),
            "luma_std": np.full(t.size, 0.2, np.float32)}


LAUGH_AND_LOUD = fake_hear(D, bursts=[("laugh", 300, 303, 0.6)], loud=[(800, 801, 12)])


# --- merge / split / widen -----------------------------------------------------------------
def test_merge_overlap_and_small_gap():
    ws = [P.Window(0, 10, [A(5)]), P.Window(12.5, 20, [A(16)]), P.Window(23, 30, [A(26)])]
    got = P.merge(ws, PK["merge_gap_s"])                    # gap 2.5 s merges; exactly 3 s does not
    assert [(w.t0, w.t1, len(w.anchors)) for w in got] == [(0, 20, 2), (23, 30, 1)]


def test_split_long_cuts_between_the_two_highest_anchors():
    w = P.Window(4, 76, [A(10, value=0.9), A(40, value=0.4), A(70, value=0.8)])   # 72 s > 60
    parts = P.split_long(w, PK["max_len_s"])
    assert [(p.t0, p.t1, len(p.anchors)) for p in parts] == [(4, 40, 2), (40, 76, 1)]


def test_split_long_recurses_until_every_part_fits():
    w = P.Window(0, 200, [A(t, value=0.5 + t / 1000) for t in (10, 60, 110, 160, 190)])
    parts = P.split_long(w, PK["max_len_s"])
    assert all(p.length <= PK["max_len_s"] for p in parts)
    assert sum(len(p.anchors) for p in parts) == 5


def test_split_single_long_anchor_keeps_its_post_roll():
    (p,) = P.split_long(P.Window(0, 80, [A(70, kind="hud", pre=70, post=10)]), 60)
    assert (p.t0, p.t1) == (20, 80)


@pytest.mark.parametrize("w,want", [((10, 12), (8, 14)), ((0.5, 2.5), (0, 6)), ((98, 100), (94, 100))])
def test_widen_evenly_inside_the_vod(w, want):
    got = P.widen(P.Window(w[0], w[1], [A(w[0])]), PK["min_len_s"], 100)
    assert (got.t0, got.t1) == pytest.approx(want)


def test_windows_are_clamped_to_the_vod():
    (w,) = P.make_windows([A(2, kind="laugh", pre=10, post=5)], GEN, D)
    assert (w.t0, w.t1) == (0.0, 7.0)


def test_settle_merges_widened_neighbours_that_overlap():
    ws = [P.Window(10, 16, [A(13)]), P.Window(14, 20, [A(17)])]
    (w,) = P.settle(ws, PK["max_len_s"])
    assert (w.t0, w.t1, len(w.anchors)) == (10, 20, 2)


def test_settle_cuts_halfway_when_a_merge_would_be_too_long():
    ws = [P.Window(0, 58, [A(10), A(57)]), P.Window(55, 70, [A(62)])]      # merged = 70 s > 60
    a, b = P.settle(ws, PK["max_len_s"])
    assert (a.t0, a.t1, b.t0, b.t1) == (0, 56.5, 56.5, 70)
    assert [x.t for x in a.anchors] == [10] and [x.t for x in b.anchors] == [57, 62]


def test_no_two_windows_share_a_second():
    rng = np.random.default_rng(7)
    anchors = [A(t, kind=k, pre=w[0], post=w[1])
               for t, k in zip(rng.uniform(0, D, 300), rng.choice(["loud", "laugh", "action"], 300))
               for w in [PK["window"][k]]]
    ws = P.make_windows(anchors, GEN, D)
    assert all(a.t1 <= b.t0 + 1e-9 for a, b in zip(ws, ws[1:]))
    assert all(w.length <= PK["max_len_s"] + 1e-9 for w in ws)
    assert sum(len(w.anchors) for w in ws) == 300


# --- can fire / anchors ----------------------------------------------------------------------
def test_can_fire_without_audio_or_hud():
    sg = P.build_signals(GEN, 600.0, {}, fake_see(600.0), [], [], [])
    assert P.can_fire(GEN, sg, set()) == {"funny": set(), "skill": {"motion"}}


def _hd2_with_banner():
    return Profile(deep_merge(HD2.data, {"rois": {"banner_top": [0.355, 0.066, 0.29, 0.036]}}))


def test_hud_event_fires_only_when_its_roi_was_scanned():
    prof = _hd2_with_banner()
    sg = P.build_signals(prof, D, LAUGH_AND_LOUD, fake_see(D), [], [], [])
    assert "event" in P.can_fire(prof, sg, {"banner_top"})["skill"]
    assert "event" not in P.can_fire(prof, sg, set())["skill"]
    assert "event" not in P.can_fire(prof, sg, {"banner_top"})["funny"]     # HD2 funny events: weight 0


def test_contrast_anchor_sits_on_the_outburst_not_before_it():
    sg = P.build_signals(GEN, D, fake_hear(D, loud=[(800, 801, 12)], mic=[(800, 801, 12)]), fake_see(D), [], [], [])
    weights = {k: GEN["weights"][k] for k in ("funny", "skill")}
    got = [a for a in P.find_anchors(sg, GEN, weights, "both") if a.kind == "contrast"]
    assert [round(a.t, 1) for a in got] == [800.0]
    assert "contrast" in P.can_fire(GEN, sg, set())["funny"]


def test_contrast_needs_a_mic_track():
    sg = P.build_signals(GEN, D, LAUGH_AND_LOUD, fake_see(D), [], [], [])      # mix only (VOD #1)
    assert "contrast" not in P.can_fire(GEN, sg, set())["funny"]
    weights = {k: GEN["weights"][k] for k in ("funny", "skill")}
    assert not [a for a in P.find_anchors(sg, GEN, weights, "both") if a.kind == "contrast"]


def test_mode_skill_uses_no_funny_anchors():
    sg = P.build_signals(GEN, D, LAUGH_AND_LOUD, fake_see(D), [], [], [])
    weights = {k: GEN["weights"][k] for k in ("funny", "skill")}
    kinds = {a.kind for a in P.find_anchors(sg, GEN, weights, "skill")}
    assert kinds == {"loud"}


# --- whole PICK on synthetic signals ---------------------------------------------------------------
def test_pick_both_ranks_a_laugh_and_a_loud_moment():
    sg = P.build_signals(GEN, D, LAUGH_AND_LOUD, fake_see(D), [], [], [])
    body = P.pick(GEN, "both", sg, set())
    assert body["top_n"] == 10
    assert body["can_fire"] == {"funny": ["laugh", "loud", "scream"], "skill": ["action", "loud", "motion"]}
    laugh, loud = sorted(body["windows"], key=lambda w: w["t0"])
    assert laugh["kind"] == "funny" and laugh["rank"] == 1 and laugh["funny_evidence"]
    assert laugh["signals"]["laugh"] == pytest.approx(1.0)
    assert laugh["signals"]["loud"] == 0.0                                   # no spike over +3 dB
    assert laugh["s_pre"] == pytest.approx(0.40 / 0.65, abs=1e-3)         # funny weights: no contrast, no event
    assert loud["kind"] == "skill" and loud["rank"] == 2 and not loud["funny_evidence"]
    assert {a["kind"] for a in loud["anchors"]} == {"loud"}
    assert loud["signals"]["loud_db"] == pytest.approx(12.0, abs=1e-3)
    assert loud["signals"]["loud"] == pytest.approx(119.5 / 120, abs=1e-4)  # loudest of 120 blocks
    assert loud["signals"]["contrast"] == 0.0                                # no mic track
    assert loud["signals"]["motion"] == pytest.approx(0.5)                   # every block equal → mid rank
    assert loud["s_skill"] == pytest.approx((0.10 * 119.5 / 120 + 0.10 * 0.5) / 0.35, abs=1e-3)


def test_funny_clip_is_cut_around_its_funny_anchors():
    sg = P.build_signals(GEN, D, LAUGH_AND_LOUD, fake_see(D), [], [], [])
    weights = {"funny": {"laugh": 1.0}, "skill": {"loud": 1.0}}
    laugh = A(300.2, kind="laugh", value=1.0, pre=10, post=5)
    w = P.Window(279.0, 335.0, [A(285), laugh, A(307), A(318), A(329)])     # a laugh inside a long fight
    v = P.funny_view(w, sg, GEN, weights)
    assert (v["t0"], v["t1"], v["anchor_s"]) == pytest.approx((290.2, 305.2, 300.2))
    assert v["s_funny"] == pytest.approx(1.0) and v["signals"]["laugh"] == pytest.approx(1.0)
    assert P.funny_view(P.Window(279.0, 335.0, [A(285)]), sg, GEN, weights) is None   # no funny evidence
    row = {"t0": 279.0, "t1": 335.0, "anchor_s": 300.2, "signals": {}, "funny_view": v}
    assert P.clip_of(row, "funny") is v and P.clip_of(row, "skill")["t1"] == 335.0


def _cand(t, s_funny, s_skill, funny):
    return {"t0": t, "anchor_s": t, "s_funny": s_funny, "s_skill": s_skill, "s_pre": max(s_funny, s_skill),
            "kind": "funny" if s_funny > s_skill else "skill", "funny_evidence": funny}


def test_both_mode_splits_the_slots_between_funny_and_skill():
    cands = [_cand(i * 300.0, 0.2, 0.9 - i * 0.01, False) for i in range(6)]           # strong skill
    cands += [_cand(2000.0 + i * 300, 0.4 - i * 0.01, 0.95, True) for i in range(3)]    # funny evidence
    chosen = P.select(cands, n=6, max_per_block=PK["max_per_5min"], funny_share=0.5)
    assert [(c["kind"], c["anchor_s"]) for c in chosen] == [
        ("funny", 2000.0), ("skill", 0.0), ("funny", 2300.0), ("skill", 300.0), ("funny", 2600.0), ("skill", 600.0)]
    assert chosen[0]["s_pre"] == pytest.approx(0.4)          # the slot's score, not max(S_funny, S_skill)


def test_both_mode_gives_unused_funny_slots_to_skill():
    cands = [_cand(i * 300.0, 0.1, 0.9 - i * 0.01, False) for i in range(6)] + [_cand(2000.0, 0.5, 0.1, True)]
    chosen = P.select(cands, n=4, max_per_block=PK["max_per_5min"], funny_share=0.5)
    assert [c["kind"] for c in chosen] == ["funny", "skill", "skill", "skill"]


def test_pick_funny_mode_scores_everything_as_funny():
    sg = P.build_signals(GEN, D, LAUGH_AND_LOUD, fake_see(D), [], [], [])
    body = P.pick(GEN, "funny", sg, set())
    assert [w["kind"] for w in sorted(body["windows"], key=lambda w: w["t0"])] == ["funny", "funny"]


def test_mostly_inactive_window_is_dropped_but_a_mark_is_kept():
    segs = [{"t0_s": 280.0, "t1_s": 310.0, "kind": "black"}, {"t0_s": 570.0, "t1_s": 610.0, "kind": "frozen"}]
    marks = [{"t_vod_s": 600.0, "label": "clutch"}]
    sg = P.build_signals(GEN, D, LAUGH_AND_LOUD, fake_see(D), [], segs, marks)
    body = P.pick(GEN, "both", sg, set())
    by_kind = {w["anchors"][0]["kind"]: w for w in body["windows"]}
    assert by_kind["laugh"]["dropped"] == "inactive" and "rank" not in by_kind["laugh"]
    mark = by_kind["mark"]
    assert (mark["t0"], mark["t1"]) == (575.0, 605.0)                       # mark window 25 / 5 s
    assert mark["dropped"] is None and mark["kind"] == "mark" and mark["s_pre"] >= GEN.tuning["mark_floor"]


def test_hud_event_window_and_hd2_skill_score():
    prof = _hd2_with_banner()
    rows = [{"t_s": 626.0, "dur_s": 4.0, "name": "bot_drop"},
            {"t_s": 900.0, "dur_s": 0.0, "name": "respawn_drop"},          # candidate (weight 0): no anchor
            {"t_s": 950.0, "dur_s": 0.0, "name": "removed_event"}]         # no longer in the profile: ignored
    sg = P.build_signals(prof, D, fake_hear(D), fake_see(D), rows, [], [])
    body = P.pick(prof, "both", sg, {"banner_top"})
    (w,) = body["windows"]
    assert (w["t0"], w["t1"]) == (624.0, 646.0)                             # bot_drop window 2 / 20 s
    assert w["signals"]["event_s"] == pytest.approx(0.6)
    assert w["s_skill"] == pytest.approx(0.35 * 0.6 + 0.20 * 0.5, abs=1e-3)
    assert w["kind"] == "skill"


def test_select_top_n_diversity_and_all_marks():
    cands = [{"t0": i * 10.0, "anchor_s": i * 10.0, "s_pre": 1 - i * 0.01, "kind": "skill"} for i in range(10)]
    cands += [{"t0": 400.0 + i, "anchor_s": 400.0 + i, "s_pre": 0.5, "kind": "funny"} for i in range(2)]
    cands += [{"t0": 50.0, "anchor_s": 50.0, "s_pre": 0.9, "kind": "mark"}]
    chosen = P.select(cands, n=4, max_per_block=PK["max_per_5min"])
    assert [(c["anchor_s"], c["rank"]) for c in chosen] == [(50.0, 1), (0.0, 2), (10.0, 3), (20.0, 4), (400.0, 5)]
    assert sum(1 for c in cands if c.get("skipped") == "diversity") == 7    # marks first, then the top n


def test_rescale_away_signals_that_cannot_fire():
    sg = P.build_signals(GEN, 600.0, {}, fake_see(600.0, motion=3.0), [], [], [])
    body = P.pick(GEN, "both", sg, set())
    assert body["weights"] == {"funny": {}, "skill": {"motion": 1.0}}
    assert body["windows"] == []                                            # motion is not an anchor


# --- the stage (DB + cache) --------------------------------------------------------------------------
@pytest.fixture()
def vod_job(core, tmp_path):
    vod_file = tmp_path / "game.mp4"
    vod_file.write_bytes(b"\0" * 1000)
    now = utc_now()
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, tracks_json, created_at, "
                   "updated_at) VALUES ('v_pick','sha256:pick',?,1000,?,'[]',?,?)", (str(vod_file), D, now, now))
    return core.create_job("v_pick", formats=["16x9"])


def _npz(path, arrays, meta):
    buf = io.BytesIO()
    np.savez_compressed(buf, meta=np.frombuffer(json.dumps(meta).encode("utf-8"), dtype=np.uint8), **arrays)
    path.write_bytes(buf.getvalue())


def _run_pick(core, job_id):
    core.store.run("DELETE FROM stage_runs WHERE job_id=? AND stage='pick'", (job_id,))   # force a re-run
    ctx = core.job_ctx(job_id, CancelToken())
    jobs.run(ctx, stages={"pick": P.run}, only=("pick",))
    return ctx


def test_stage_writes_clips_and_pick_json(core, vod_job):
    ctx = core.job_ctx(vod_job, CancelToken())
    _npz(ctx.cache / "hear.npz", LAUGH_AND_LOUD, {"decodes": []})
    _npz(ctx.cache / "see.npz", fake_see(D), {"rois": {}})
    _run_pick(core, vod_job)
    assert core.job_status(vod_job)["status"] == "done"
    clips = core.list_clips(vod_job)
    assert [(c["rank"], c["kind"]) for c in clips] == [(1, "funny"), (2, "skill")]
    assert all(c["s_final"] == c["s_pre"] and c["status"] == "candidate" for c in clips)   # P2: no Director
    assert clips[0]["signals"]["signals"]["laugh"] == pytest.approx(1.0)
    body = json.loads((ctx.cache / f"pick_{vod_job}.json").read_text(encoding="utf-8"))
    assert len(body["windows"]) == 2 and body["mode"] == "both"


def test_rerun_keeps_what_the_user_set(core, vod_job):
    ctx = core.job_ctx(vod_job, CancelToken())
    _npz(ctx.cache / "hear.npz", LAUGH_AND_LOUD, {"decodes": []})
    _npz(ctx.cache / "see.npz", fake_see(D), {"rois": {}})
    _run_pick(core, vod_job)
    first = core.list_clips(vod_job)
    core.set_label(first[0]["id"], "KEEP")
    core.store.run("UPDATE clips SET user_in_s=?, updated_by='user' WHERE id=?", (291.5, first[0]["id"]))
    # the laugh disappears in the new run → the user's clip stays, unranked; the loud clip is replaced
    _npz(ctx.cache / "hear.npz", fake_hear(D, loud=[(800, 801, 12)]), {"decodes": []})
    _run_pick(core, vod_job)
    again = {c["id"]: c for c in core.list_clips(vod_job)}
    mine = again[first[0]["id"]]
    assert mine["status"] == "kept" and mine["user_in_s"] == 291.5 and mine["rank"] is None
    assert first[1]["id"] not in again
    assert sorted(c["rank"] for c in again.values() if c["rank"] is not None) == [1]
    # the laugh comes back → the same row is updated in place (same id, status and trim kept)
    _npz(ctx.cache / "hear.npz", LAUGH_AND_LOUD, {"decodes": []})
    _run_pick(core, vod_job)
    final = {c["id"]: c for c in core.list_clips(vod_job)}
    assert final[first[0]["id"]]["rank"] == 1 and final[first[0]["id"]]["status"] == "kept"
    assert final[first[0]["id"]]["user_in_s"] == 291.5 and len(final) == 2
