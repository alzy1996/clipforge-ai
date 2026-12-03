"""SEE (docs/02 §4.3): packed-frame layout, text-presence OCR trigger, inactive parts, and the stage
end to end on synthetic VODs (real HUD-like text read back by RapidOCR)."""

from __future__ import annotations

import json

import numpy as np
import pytest

from clipforge_engine.paths import DEFAULT_PROFILES_DIR
from clipforge_engine.profiles import Registry
from clipforge_engine.stages import see

from tests.conftest import ffmpeg, needs_ffmpeg

REG = Registry(DEFAULT_PROFILES_DIR)
GEN, HD2 = REG.get("generic"), REG.get("helldivers2")
INACTIVE = GEN.tuning["inactive"]
OCR = HD2.tuning["ocr"]


# --- layout + graph ---------------------------------------------------------------------------
def test_roi_pixels_clamped_and_null_skipped():
    px = see.roi_pixels({"a": [0.355, 0.066, 0.290, 0.036], "b": None, "edge": [0.9, 0.9, 0.5, 0.5]}, 1280, 720)
    assert px["a"] == (454, 48, 371, 26)
    assert "b" not in px
    x, y, w, h = px["edge"]
    assert x + w <= 1280 and y + h <= 720


def test_layout_scales_rois_to_the_reference_height():
    px = see.roi_pixels(dict(HD2["rois"]), 1920, 1080)
    lay = see.make_layout({k: px[k] for k in ("banner_top", "world_center")}, scale=720 / 1080)
    banner, world = lay.rois
    assert (banner.w, banner.h) == (557, 39) and (banner.ow, banner.oh) == (371, 26)   # = the 720p crop
    assert (world.ow, world.oh) == (512, 252)
    assert lay.width == 512 and lay.height == see.THUMB_H + 26 + 252
    g = see.build_graph(lay, "keyframes")
    assert "crop=557:39:682:71,scale=371:26:flags=area,pad=512:26:0:0" in g


def test_layout_at_reference_size_has_no_scale_filter():
    px = see.roi_pixels({"banner_top": HD2["rois"]["banner_top"]}, 1280, 720)
    g = see.build_graph(see.make_layout(px, scale=1.0), "fps1")
    assert g.startswith("[0:v]fps=1,format=gray,split=2") and ",scale=371" not in g


# --- text trigger -----------------------------------------------------------------------------
def test_edge_share_flat_vs_text_like():
    flat = np.full((26, 371), 60, np.uint8)
    text = flat.copy()
    text[8:18, 20:200:6] = 230                        # thin bright strokes on a dark band
    assert see.edge_share(flat, OCR["edge_min"]) == 0.0
    assert see.edge_share(text, OCR["edge_min"]) > OCR["text_on"]["banner_top"]


def test_text_trigger_fires_on_appear_then_every_refresh():
    trig = see.TextTrigger(text_on=0.05, refresh=3)
    shares = [0.0, 0.1, 0.1, 0.1, 0.1, 0.1, 0.0, 0.1, 0.1]
    assert [trig.step(s) for s in shares] == [False, True, False, False, True, False, False, True, False]


def test_scan_mode():
    knobs = GEN.tuning["see"]
    assert see.scan_mode({"timing": {"keyframe_gap_max_s": 1.0}}, knobs) == "keyframes"
    assert see.scan_mode({"timing": {"keyframe_gap_max_s": 4.2}}, knobs) == "fps1"
    assert see.scan_mode({}, knobs) == "fps1"


# --- inactive parts + events --------------------------------------------------------------------
def test_inactive_segments_black_and_frozen():
    t = np.arange(15.0)
    luma = np.r_[np.full(5, 0.0), np.full(5, 0.5), np.full(5, 0.4)]
    std = np.r_[np.zeros(10), np.full(5, 0.2)]
    motion = np.r_[np.nan, np.zeros(4), 128.0, np.zeros(4), 60.0, np.full(4, 9.0)]
    segs = see.inactive_segments(t, motion, luma, std, INACTIVE, 15.0)
    assert segs == [(0.0, 4.0, "frozen"), (0.0, 5.0, "black"), (5.0, 9.0, "frozen")]


def test_short_still_part_is_not_frozen():
    t = np.arange(6.0)
    motion = np.array([np.nan, 9, 0, 0, 9, 9])        # still for 2 s < frozen_s
    assert see.inactive_segments(t, motion, np.full(6, 0.4), np.full(6, 0.2), INACTIVE, 6.0) == []


def test_match_events_pattern_and_exclude():
    evs = {e["id"]: e for e in HD2["events"]}
    assert see.match_events("ACQUIRED RARE SAMPLE", [evs["rare_sample"]])
    assert not see.match_events("DROPPED RARE SAMPLE", [evs["rare_sample"]])
    assert see.match_events("REINFORCE 320m", [evs["respawn_drop"]])
    assert not see.match_events("REINFORCE DEAD TEAMMATES", [evs["respawn_drop"]])
    assert see.match_events("ELIMINATED Killed by Explosion ITEMS DROPPED", [evs["player_down"]])
    assert not see.match_events("Democracy Officer Let nothing stand in the way of Liberty.", [evs["mission_end"]])
    assert see.match_events("Democracy Officer You may extract with honor.", [evs["mission_end"]])


def test_merge_hits_same_event_within_merge_window():
    ev = {e["id"]: e for e in HD2["events"]}
    hits = [(5.0, ev["bot_drop"], "Bot Drop Detected"), (10.0, ev["bot_drop"], "Bot Drop Detected"),
            (40.0, ev["bot_drop"], "Bot Drop Detected"), (12.0, ev["rare_sample"], "ACQUIRED RARE SAMPLE")]
    got = see.merge_hits(hits, OCR["event_merge_s"])
    assert [(m["id"], m["t"], m["t_last"], m["seen"]) for m in got] == \
        [("bot_drop", 5.0, 10.0, 2), ("rare_sample", 12.0, 12.0, 1), ("bot_drop", 40.0, 40.0, 1)]


# --- the stage on synthetic VODs ----------------------------------------------------------------------
@pytest.fixture(scope="module")
def inactive_vod(media_dir):
    """15 s, 1 keyframe/s: 5 s black → 5 s still grey → 5 s moving test pattern."""
    out = media_dir / "inactive_test.mp4"
    if not out.exists():
        ffmpeg("-f", "lavfi", "-i", "color=c=black:s=640x360:r=30:d=5", "-f", "lavfi", "-i", "color=c=0x808080:s=640x360:r=30:d=5",
               "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=5",
               "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]", "-map", "[v]",
               "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", str(out))
    return out


def _hud_vod(media_dir, w, h):
    """Dark noisy 'world' + 'Bot Drop Detected' drawn in HD2's banner_top box from 5 s to 10 s."""
    import cv2
    out = media_dir / f"HELLDIVERS 2 hud {h}p.mp4"
    if out.exists():
        return out
    x, y, bw, bh = see.roi_pixels({"b": HD2["rois"]["banner_top"]}, w, h)["b"]
    s = h / 720
    img = np.zeros((bh, bw, 4), np.uint8)
    cv2.putText(img, "Bot Drop Detected", (round(30 * s), round(19 * s)), cv2.FONT_HERSHEY_SIMPLEX, 0.6 * s,
                (235, 235, 235, 255), max(1, round(1.6 * s)), cv2.LINE_AA)
    png = media_dir / f"banner_{h}.png"
    cv2.imwrite(str(png), img)
    ffmpeg("-f", "lavfi", "-i", f"color=c=0x303830:s={w}x{h}:r=30:d=14,noise=alls=12:allf=t", "-i", str(png),
           "-filter_complex", f"[0:v][1:v]overlay={x}:{y}:enable='between(t,5,10)',format=yuv420p[v]", "-map", "[v]",
           "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0",
           "-t", "14", str(out))
    return out


def _run_see(core, path):
    info = core.add_vod(str(path), recording_check_s=0.0)
    job_id = core.create_job(info["vod_id"], formats=["16x9"])
    job = core.run_job(job_id, only=("ingest", "see"))
    assert job["status"] == "done", job
    cache = core.paths.cache_for(core.get_vod(info["vod_id"])["fingerprint"])
    return job_id, see.load(cache), cache


@needs_ffmpeg
@pytest.mark.media
def test_stage_finds_black_and_frozen_parts(core, inactive_vod):
    job_id, (a, meta), _ = _run_see(core, inactive_vod)
    assert meta["mode"] == "keyframes" and meta["frames"] == 15 and meta["ocr_calls"] == 0   # generic: no ROIs
    np.testing.assert_allclose(a["t"], np.arange(15.0), atol=0.02)
    segs = core.store.all("SELECT t0_s, t1_s, kind FROM segments WHERE job_id=? ORDER BY t0_s, kind", (job_id,))
    assert [(round(s["t0_s"]), round(s["t1_s"]), s["kind"]) for s in segs] == \
        [(0, 5, "black"), (0, 4, "frozen"), (5, 9, "frozen")]


@needs_ffmpeg
@pytest.mark.media
@pytest.mark.parametrize("w,h", [(1280, 720), (1920, 1080)])
def test_stage_reads_hud_text_into_an_event(core, media_dir, w, h):
    job_id, (a, meta), cache = _run_see(core, _hud_vod(media_dir, w, h))
    assert core.get_vod(core.store.one("SELECT vod_id FROM jobs WHERE id=?", (job_id,))["vod_id"])["game_id"] == "helldivers2"
    assert meta["roi_scale"] == pytest.approx(720 / h, abs=1e-3)
    assert set(meta["rois"]) == {"banner_top", "comms_bottom", "pickup_right", "world_center"}
    banner = a["edge_banner_top"].astype(float)
    on = OCR["text_on"]["banner_top"]
    assert (banner[5:11] >= on).all() and (banner[:5] < on).all() and (banner[11:] < on).all()
    ev = core.store.all("SELECT t_s, dur_s, name, value, payload_json FROM events WHERE job_id=?", (job_id,))
    assert [(e["name"], round(e["t_s"]), round(e["dur_s"])) for e in ev] == [("bot_drop", 5, 5)]
    assert ev[0]["value"] == 0.6 and json.loads(ev[0]["payload_json"])["roi"] == "banner_top"
    assert meta["ocr_calls"] <= meta["ocr_budget"]
    lines = [json.loads(x) for x in (cache / "ocr.jsonl").read_text(encoding="utf-8").splitlines()]
    assert any(x["events"] == ["bot_drop"] for x in lines)
