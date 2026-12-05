"""Captions (.ass, docs/03 §14) and RENDER (docs/02 §12): unit math + libass / ffmpeg checks on synthetic media."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import captions_ass as C
from clipforge_engine import encoders
from clipforge_engine.paths import DEFAULT_FONTS_DIR as _DEFAULT_FONTS_DIR, DEFAULT_PROFILES_DIR
from clipforge_engine.procs import CancelToken
from clipforge_engine.profiles import Registry
from clipforge_engine.stages import render as R

from ..conftest import needs_ffmpeg

#: The fonts the engine itself uses (paths.Paths.make): CLIPFORGE_FONTS when set (the Windows build
#: points it at the bundled fonts), else the repo's folder.
DEFAULT_FONTS_DIR = Path(os.environ.get("CLIPFORGE_FONTS") or _DEFAULT_FONTS_DIR)

GEN = Registry(DEFAULT_PROFILES_DIR).get("generic")
CAP = GEN.tuning["captions"]
REN = GEN.tuning["render"]
AUD = REN["audio"]
HAVE_FONTS = (DEFAULT_FONTS_DIR / "Cairo-Black.ttf").exists() and (DEFAULT_FONTS_DIR / "Montserrat-ExtraBold.ttf").exists()
needs_fonts = pytest.mark.skipif(not HAVE_FONTS, reason="caption fonts not fetched (python tools/fetch_fonts.py)")


# --- small helpers -----------------------------------------------------------------------------
def test_ass_colour_is_alpha_blue_green_red():
    assert C.ass_color("#FFD60A") == "&H000AD6FF" and C.ass_color("#FFFFFF") == "&H00FFFFFF"


def test_ass_and_srt_times():
    assert C.ass_time(3725.456) == "1:02:05.46" and C.srt_time(3725.456) == "01:02:05,456"


def test_clean_word_uppercases_english_only_and_strips_edge_punctuation():
    assert C.clean_word(" hello,", "en", CAP) == "HELLO"
    assert C.clean_word("what?", "en", CAP) == "WHAT?"
    assert C.clean_word("مرحبا،", "ar", CAP) == "مرحبا"


def test_clip_words_are_clip_relative_and_respect_user_edits():
    rows = [{"t0_s": 99.0, "t1_s": 100.4, "text": "early", "hidden": 0},
            {"t0_s": 101.0, "t1_s": 101.5, "text": "go", "user_text": "GO!", "hidden": 0},
            {"t0_s": 102.0, "t1_s": 102.5, "text": "secret", "hidden": 1}]
    out = C.clip_words(rows, 100.0, 110.0, "en", CAP)
    assert out == [{"t0": 0.0, "t1": 0.4, "text": "EARLY"}, {"t0": 1.0, "t1": 1.5, "text": "GO!"}]


# --- layout ------------------------------------------------------------------------------------
@needs_fonts
def test_style_sizes_follow_the_measured_font_factors():
    st = C.style_for("en", 1080, 1920, "916", 0.68, CAP)
    assert st.visible_px == pytest.approx(72.0)                       # 3.75 % of 1920
    assert st.fs == pytest.approx(72.0 / CAP["fonts"]["Montserrat ExtraBold"]["visible_per_fs"], abs=0.01)
    assert st.outline_px == pytest.approx(6.0) and st.max_w_px == pytest.approx(800.0, abs=0.1)
    ar = C.style_for("ar", 1080, 1920, "916", 0.95, CAP)
    assert ar.visible_px == pytest.approx(80.64) and ar.y == pytest.approx(0.75 * 1920)   # clamped to the safe zone
    s169 = C.style_for("en", 1280, 720, "169", 0.85, CAP)
    assert s169.visible_px == pytest.approx(36.0) and s169.outline_px == pytest.approx(2.67, abs=0.01)


@needs_fonts
def test_lines_hold_1_to_3_words_and_fit_the_measured_width():
    st = C.style_for("en", 1080, 1920, "916", 0.68, CAP)
    shp = C.shaper(str(DEFAULT_FONTS_DIR / st.font_file))
    texts = ["EXTRACTION", "IS", "INCOMING", "GET", "TO", "THE", "PELICAN", "RIGHT", "NOW", "SUPERCALIFRAGILISTIC"]
    words = [{"t0": 0.4 * i, "t1": 0.4 * i + 0.35, "text": t} for i, t in enumerate(texts)]
    lines = C.make_lines(words, st, shp, CAP, 10.0)
    assert sum(len(ln.words) for ln in lines) == len(texts)
    for ln in lines:
        assert 1 <= len(ln.words) <= 3
        if len(ln.words) > 1:
            assert C.line_width_px([w["text"] for w in ln.words], st, shp) <= st.max_w_px
    assert all(a.t1 <= b.t0 + 1e-9 for a, b in zip(lines, lines[1:]))   # never two lines at once


@needs_fonts
def test_a_pause_starts_a_new_line_and_lines_stay_at_least_min_time():
    st = C.style_for("en", 1080, 1920, "916", 0.68, CAP)
    shp = C.shaper(str(DEFAULT_FONTS_DIR / st.font_file))
    words = [{"t0": 0.0, "t1": 0.2, "text": "GO"}, {"t0": 2.0, "t1": 2.3, "text": "NOW"}]
    lines = C.make_lines(words, st, shp, CAP, 10.0)
    assert [len(ln.words) for ln in lines] == [1, 1]
    assert lines[0].t1 - lines[0].t0 == pytest.approx(CAP["min_line_s"])


@needs_fonts
def test_build_ass_highlights_one_word_per_event():
    st = C.style_for("en", 1080, 1920, "916", 0.25, CAP)
    words = [{"t0": 0.0, "t1": 0.3, "text": "WE"}, {"t0": 0.35, "t1": 0.7, "text": "GOT"}, {"t0": 0.75, "t1": 1.2, "text": "THIS"}]
    text, lines = C.build_ass(words, st, CAP, DEFAULT_FONTS_DIR, 5.0)
    events = [ln for ln in text.splitlines() if ln.startswith("Dialogue:")]
    assert len(lines) == 1 and len(events) == 3
    assert "{\\1c&H000AD6FF&}" not in text and "{\\1c&H000AD6FF}WE{\\1c&H00FFFFFF}" in events[0]
    assert "PlayResX: 1080" in text and ",Montserrat ExtraBold," in text and "\\pos(540,480)" in events[0]


# --- libass on real frames --------------------------------------------------------------------
@needs_ffmpeg
@needs_fonts
def test_stored_font_factors_match_a_fresh_libass_measurement(tmp_path):
    fonts = {k: {"file": v["file"], "visible_glyph": v["visible_glyph"]} for k, v in CAP["fonts"].items()}
    cal = C.calibrate(DEFAULT_FONTS_DIR, fonts, tmp_path)
    for fam, v in cal.items():
        assert v["visible_per_fs"] == pytest.approx(CAP["fonts"][fam]["visible_per_fs"], rel=0.03)
        assert v["em_per_fs"] == pytest.approx(CAP["fonts"][fam]["em_per_fs"], rel=0.03)


@needs_ffmpeg
@needs_fonts
def test_arabic_renders_joined_right_to_left_with_solid_letters(tmp_path):
    res = C.verify_arabic(DEFAULT_FONTS_DIR, "Cairo Black", "Cairo-Black.ttf", tmp_path)
    assert res["ok"], res
    assert res["first_word_pos"] >= 0.6   # highlighted (wide) first word on the right: measured 0.754


@needs_ffmpeg
@needs_fonts
def test_the_old_style_encoding_is_caught_by_the_order_check(tmp_path, monkeypatch):
    """Encoding 1 = left-to-right base: the highlighted first Arabic word lands on the left (measured 0.06)."""
    monkeypatch.setattr(C, "ENCODING_AUTO_DIR", 1)
    res = C.verify_arabic(DEFAULT_FONTS_DIR, "Cairo Black", "Cairo-Black.ttf", tmp_path)
    assert res["order"] is False and res["ok"] is False and res["first_word_pos"] < 0.4


@needs_ffmpeg
@needs_fonts
def test_the_subtitles_filter_would_have_drawn_boxes(tmp_path):
    """Why RENDER uses `ass=…:shaping=complex`: the plain subtitles filter shapes 'simple' → isolated alif = box."""
    work = tmp_path / "w"
    C.copy_fonts(DEFAULT_FONTS_DIR, work / "fonts")
    (work / "p.ass").write_text(C._probe_ass("Cairo Black", 300, "ا", 600, 600), encoding="utf-8")
    def fill(vf):
        r = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=black:s=600x600:d=1:r=10",
                            "-vf", vf, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                           cwd=work, capture_output=True, check=True)
        return C.inner_fill(np.frombuffer(r.stdout, np.uint8).reshape(600, 600))
    assert fill(C.burn_filter("p.ass")) > 0.9
    assert fill("subtitles=p.ass:fontsdir=fonts") < 0.5


# --- render math --------------------------------------------------------------------------------
def test_next_gain_uses_half_slope_first_then_the_measured_slope():
    p1 = [{"gain": 10.0, "i": -16.0}]
    assert R.next_gain(p1, AUD) == pytest.approx(10.0 + 2.0 / 0.5)
    p2 = p1 + [{"gain": 14.0, "i": -14.8}]                               # slope 0.3
    assert R.next_gain(p2, AUD) == pytest.approx(14.0 + 0.8 / 0.3)
    p3 = p1 + [{"gain": 14.0, "i": -15.96}]                              # slope 0.01 → clamped to 0.2
    assert R.next_gain(p3, AUD) == pytest.approx(14.0 + 1.96 / 0.2)


def test_best_pass_prefers_a_legal_peak_then_the_closest_loudness():
    ps = [{"gain": 1, "i": -14.1, "tp": -0.5}, {"gain": 2, "i": -14.6, "tp": -1.6}, {"gain": 3, "i": -15.5, "tp": -2.0}]
    assert R.best_pass(ps, AUD)["gain"] == 2


@pytest.mark.parametrize("w,h,fps,mbps", [(1280, 720, 30, 5), (1080, 1920, 30, 8), (1920, 1080, 60, 12),
                                          (2560, 1440, 30, 16), (3840, 2160, 60, 53)])
def test_bitrate_follows_the_short_side_and_fps(w, h, fps, mbps):
    assert encoders.bitrate_bps(w, h, fps, REN["bitrate_mbps"]) == mbps * 1_000_000


def test_vertical_crop_geometry_for_720p():
    chain, ow, oh = R.video_chain("9x16", "A", 1280, 720, 0.5, REN["vertical"])
    assert (ow, oh) == (1080, 1920) and "crop=404:720:438:0" in chain and "unsharp" in chain
    chain, *_ = R.video_chain("9x16", "A", 1280, 720, 0.0, REN["vertical"])
    assert "crop=404:720:0:0" in chain
    chain, *_ = R.video_chain("9x16", "C", 1280, 720, 0.5, REN["vertical"])
    assert "scale=1080:608" in chain and "overlay=0:656" in chain


def test_file_names_never_overwrite(tmp_path):
    (tmp_path / "Helldivers2_Skill_01_10m26s_16x9.mp4").write_bytes(b"x")
    (tmp_path / "Helldivers2_Skill_01_10m26s_16x9_v2.mp4").write_bytes(b"x")
    assert R.unique_path(tmp_path, "Helldivers2_Skill_01_10m26s_16x9").name == "Helldivers2_Skill_01_10m26s_16x9_v3.mp4"


# --- end to end on a synthetic clip -----------------------------------------------------------
@needs_ffmpeg
@needs_fonts
def test_render_stage_on_a_synthetic_vod(core, tmp_path):
    from clipforge_engine import jobs
    from clipforge_engine.util import utc_now
    vod = tmp_path / "Synth.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=12",
                    "-f", "lavfi", "-i", "sine=f=440:r=44100:d=12", "-filter_complex", "[1:a]volume=-30dB,aformat=channel_layouts=stereo[a]",
                    "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", str(vod)],
                   check=True, capture_output=True)
    now = utc_now()
    tracks = json.dumps([{"index": 0, "role": "mix", "lufs": -33.0, "rate": 44100}])
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, width, height, fps_num, fps_den, "
                   "tracks_json, created_at, updated_at) VALUES ('v_r','sha256:r',?,1,12,1280,720,30,1,?,?,?)",
                   (str(vod), tracks, now, now))
    job = core.create_job("v_r", formats=["16x9", "9x16"], options={"out_dir": str(tmp_path / "out"), "layout": "A"})
    core.store.run("INSERT INTO clips (id, job_id, rank, kind, anchor_s, in_s, out_s, s_pre, s_final, signals_json, "
                   "caption_lang, created_at, updated_at) VALUES ('c_r', ?, 1, 'funny', 4, 2.0, 8.0, 0.5, 0.5, '{}', "
                   "'en', ?, ?)", (job, now, now))
    core.store.run("INSERT INTO words (clip_id, i, t0_s, t1_s, text) VALUES ('c_r',0,3.0,3.4,'hold'),"
                   "('c_r',1,3.5,3.9,'the'),('c_r',2,4.0,4.6,'line')")
    ctx = core.job_ctx(job, CancelToken())
    jobs.run(ctx, stages={"render": R.run}, only=("render",))
    assert core.job_status(job)["status"] == "done"
    ex = core.store.all("SELECT * FROM exports ORDER BY format")
    assert [e["format"] for e in ex] == ["16x9", "9x16"]
    for e in ex:
        q = json.loads(e["qc_json"])
        assert q["pass"], q
        assert q["frames"] == 180 and abs(q["lufs"] + 14) <= 1 and q["true_peak_db"] <= -1
    assert (json.loads(ex[1]["qc_json"])["width"], json.loads(ex[1]["qc_json"])["height"]) == (1080, 1920)
    assert {p.name for p in (tmp_path / "out").iterdir()} == {"Clip_Funny_01_0m02s_16x9.mp4", "Clip_Funny_01_0m02s_9x16.mp4"}
