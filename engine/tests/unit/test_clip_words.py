"""clip.words (docs/05 §8.2): a clip's caption words for the editor's word-by-word captions, and the
job profile's caption preset. No media: vod, job, clip and word rows are inserted directly."""

from __future__ import annotations

import io

import pytest

from clipforge_engine.core import Core
from clipforge_engine.engine import Engine
from clipforge_engine.errors import EngineError
from clipforge_engine.util import utc_now


def _scan(core: Core, profile: str = "generic", job_id: str = "j_w1", clip_id: str = "c_w1") -> str:
    now = utc_now()
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, tracks_json, created_at, "
                   "updated_at) VALUES ('v_w1','sha256:w1','/rec/w1.mp4',100,600,'[]',?,?)", (now, now))
    core.store.run("INSERT INTO jobs (id, vod_id, mode, formats_json, profile_id, profile_version, tier, "
                   "engine_version, status, created_at) VALUES (?,'v_w1','both','[\"16x9\"]',?,1,'T1','0','done',?)",
                   (job_id, profile, now))
    core.store.run("INSERT INTO clips (id, job_id, kind, anchor_s, in_s, out_s, s_skill, s_funny, s_pre, s_final, "
                   "rank, status, signals_json, captions_on, created_at, updated_at) "
                   "VALUES (?,?,'funny',105,100,110,0.1,0.8,0.5,0.5,1,'kept','{}',1,?,?)", (clip_id, job_id, now, now))
    return clip_id


def _words(core: Core, clip_id: str, rows: list[tuple]) -> None:
    """Word rows (i, t0_s, t1_s, text, prob, user_text, hidden), VOD seconds."""
    for r in rows:
        core.store.run("INSERT INTO words (clip_id, i, t0_s, t1_s, text, prob, user_text, hidden) "
                       "VALUES (?,?,?,?,?,?,?,?)", (clip_id, *r))


def test_words_in_order_user_text_wins_hidden_and_empty_left_out(core):
    cid = _scan(core)
    _words(core, cid, [
        (2, 101.5, 101.9, "shot", 0.9, None, 0),
        (0, 100.2, 100.6, "nice", 0.9, None, 0),
        (1, 100.7, 101.1, "uh", 0.4, None, 1),          # hidden by the user
        (3, 102.0, 102.4, "mate", 0.8, "team", 0),       # edited: the user's text
        (4, 102.5, 102.9, "x", 0.8, "  ", 0),            # edited to nothing
        (5, 103.0, 103.4, " لقطة ", 0.8, None, 0),
    ])
    r = core.clip_words(cid)
    assert r["words"] == [
        {"i": 0, "t0_s": 100.2, "t1_s": 100.6, "text": "nice"},
        {"i": 2, "t0_s": 101.5, "t1_s": 101.9, "text": "shot"},
        {"i": 3, "t0_s": 102.0, "t1_s": 102.4, "text": "team"},
        {"i": 5, "t0_s": 103.0, "t1_s": 103.4, "text": "لقطة"},
    ]


def test_no_words_is_an_empty_list_with_the_preset(core):
    cid = _scan(core)
    r = core.clip_words(cid)
    assert r["words"] == []
    cap = r["captions"]
    assert "font" not in cap and "fonts" not in cap  # the export's font files are not the app's business
    assert cap["words_per_line"] == [1, 3]
    assert cap["gap_new_line_s"] == 0.6 and cap["hold_after_s"] == 0.4 and cap["min_line_s"] == 1.0
    assert cap["uppercase_en"] is True
    assert cap["colors"] == {"text": "#FFFFFF", "current": "#FFD60A", "outline": "#000000"}
    assert cap["size_pct"] == {"916": {"en": 3.75, "ar": 4.2}, "169": {"en": 5.0, "ar": 5.6}}
    assert cap["caption_y"]["169"] == 0.85 and cap["caption_y"]["916_A"] == 0.68


def test_caption_y_comes_from_the_job_profile(core):
    cid = _scan(core, profile="helldivers2")
    cap = core.clip_words(cid)["captions"]
    assert cap["caption_y"]["916_A"] == 0.25  # Helldivers 2's own (docs/05 §8.2)
    assert cap["caption_y"]["169"] == 0.85     # inherited from generic


def test_unknown_clip_is_not_found(core):
    with pytest.raises(EngineError) as e:
        core.clip_words("c_nope")
    assert (e.value.code, e.value.params) == ("NOT_FOUND", {"what": "clip", "id": "c_nope"})


def test_clip_words_over_json_lines(core):
    from .test_projects import Lines, _cmd
    cid = _scan(core)
    _words(core, cid, [(0, 100.2, 100.6, "nice", 0.9, None, 0)])
    out = Lines()
    eng = Engine(core, out)  # type: ignore[arg-type]  # Lines stands in for protocol.Writer
    try:
        cmds = [_cmd("h1", "hello", {"app_version": "0.1.0"}), _cmd("w1", "clip.words", {"clip_id": cid}),
                _cmd("w2", "clip.words", {}), _cmd("w3", "clip.words", {"clip_id": "c_nope"})]
        eng.serve(io.BytesIO(b"".join(cmds)))
        r = out.replies(["h1", "w1", "w2", "w3"])
        assert r["w1"]["ok"] and r["w1"]["data"]["words"] == [{"i": 0, "t0_s": 100.2, "t1_s": 100.6, "text": "nice"}]
        assert r["w1"]["data"]["captions"]["caption_y"]["169"] == 0.85
        assert r["w2"]["error"]["params"] == {"arg": "clip_id"}
        assert r["w3"]["error"]["code"] == "NOT_FOUND"
    finally:
        eng.stopping.set()
