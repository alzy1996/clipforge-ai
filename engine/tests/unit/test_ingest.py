"""INGEST on synthetic media shaped like VOD #1 (1 programme track + 1 silent + 1 duplicate)."""

import sys
import threading
import time
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import media
from clipforge_engine.errors import EngineError
from clipforge_engine.procs import CancelToken
from clipforge_engine.stages import ingest
from tests.conftest import ffmpeg, needs_ffmpeg

pytestmark = [pytest.mark.media, needs_ffmpeg]


def test_fingerprint_is_stable_and_size_sensitive(tmp_path):
    f = tmp_path / "a.bin"
    f.write_bytes(np.random.default_rng(1).integers(0, 255, 5 << 20, dtype=np.uint8).tobytes())
    fp1, size = ingest.fingerprint(f)
    assert fp1.startswith("sha256:") and size == 5 << 20 and fp1 == ingest.fingerprint(f)[0]
    with open(f, "ab") as h:
        h.write(b"x")
    assert ingest.fingerprint(f)[0] != fp1


def test_add_vod_like_vod1(core, hd2_like_vod):
    res = core.add_vod(str(hd2_like_vod), recording_check_s=0.05)
    assert res["vod_id"].startswith("v_") and len(res["vod_id"]) == 14
    assert res["game"] == {"id": "helldivers2", "source": "filename", "confidence": 1.0}
    pr = res["probe"]
    assert (pr["width"], pr["height"], pr["fps"]) == (1280, 720, [30, 1])
    assert abs(pr["duration_s"] - 20.0) < 0.1
    assert pr["keyframe_gap_s"] == pytest.approx(1.0, abs=0.01) and pr["is_vfr"] is False
    roles = [(t["index"], t["role"], t["duplicate_of"]) for t in res["tracks"]]
    assert roles == [(0, "mix", None), (1, "silent", None), (2, "duplicate", 0)]
    assert res["mic_track"] is None
    assert "warn.no_mic_track" in res["warnings"] and "warn.low_res_916" in res["warnings"]
    assert "warn.vfr" not in res["warnings"] and "warn.keyframe_gap" not in res["warnings"]
    probe = core.paths.cache_for(core.get_vod(res["vod_id"])["fingerprint"]) / "probe.json"
    assert probe.exists()
    # same file again → the existing VOD, no re-probe
    again = core.add_vod(str(hd2_like_vod), recording_check_s=0)
    assert again["existing"] and again["vod_id"] == res["vod_id"]
    assert len(core.list_vods()) == 1


def test_moved_vod_is_relinked_by_fingerprint(core, hd2_like_vod, tmp_path):
    res = core.add_vod(str(hd2_like_vod), recording_check_s=0)
    moved = tmp_path / "moved" / hd2_like_vod.name
    moved.parent.mkdir()
    moved.write_bytes(hd2_like_vod.read_bytes())
    again = core.add_vod(str(moved), recording_check_s=0)
    assert again["vod_id"] == res["vod_id"] and core.get_vod(res["vod_id"])["path"] == str(moved)


def test_growing_file_is_still_recording(core, hd2_like_vod, tmp_path):
    f = tmp_path / "rec.mp4"
    f.write_bytes(hd2_like_vod.read_bytes()[: 1 << 20])
    stop = threading.Event()

    def grow():
        while not stop.is_set():
            with open(f, "ab") as h:
                h.write(b"\0" * 4096)
            time.sleep(0.02)
    t = threading.Thread(target=grow)
    t.start()
    try:
        with pytest.raises(EngineError) as e:
            core.add_vod(str(f), recording_check_s=0.3)
        assert e.value.code == "VOD_STILL_RECORDING"
    finally:
        stop.set()
        t.join()


def test_missing_index_is_still_recording(core, hd2_like_vod, tmp_path):
    f = tmp_path / "cut.mp4"
    f.write_bytes(hd2_like_vod.read_bytes()[: 1 << 20])   # moov is at the end → missing
    with pytest.raises(EngineError) as e:
        core.add_vod(str(f), recording_check_s=0)
    assert e.value.code == "VOD_STILL_RECORDING"


def test_not_a_video_is_unreadable(core, tmp_path):
    f = tmp_path / "notes.mp4"
    f.write_text("hello")
    with pytest.raises(EngineError) as e:
        core.add_vod(str(f), recording_check_s=0)
    assert e.value.code == "VOD_UNREADABLE"


def image_size(path: Path) -> tuple[str, int, int]:
    s = media.ffprobe_json(str(path), CancelToken())["streams"][0]
    return s["codec_name"], s["width"], s["height"]


def test_add_vod_makes_the_recordings_picture_and_lists_it(core, hd2_like_vod):
    res = core.add_vod(str(hd2_like_vod), recording_check_s=0)
    poster = core.paths.poster_for(core.get_vod(res["vod_id"])["fingerprint"])
    assert res["thumb_path"] == str(poster) and image_size(poster) == ("mjpeg", *ingest.POSTER)
    assert not list(poster.parent.glob("*.part.jpg"))
    assert [v["thumb_path"] for v in core.list_vods()] == [str(poster)]
    # a recording added before pictures existed gets one the next time it is added
    poster.unlink()
    assert [v["thumb_path"] for v in core.list_vods()] == [None]
    again = core.add_vod(str(hd2_like_vod), recording_check_s=0)
    assert again["existing"] and again["thumb_path"] == str(poster) and poster.is_file()


def test_the_picture_fills_its_frame_whatever_the_shape_and_length(tmp_path):
    src = tmp_path / "short 4x3.mp4"  # 15 frames: fewer than the POSTER_FRAMES it compares
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=640x480:rate=30:duration=0.5", "-c:v", "libx264",
           "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(src))
    assert ingest.make_poster(src, 0.5, tmp_path / "p" / "poster.jpg", CancelToken())
    assert image_size(tmp_path / "p" / "poster.jpg") == ("mjpeg", *ingest.POSTER)


def test_no_picture_is_not_an_error(core, hd2_like_vod, tmp_path, monkeypatch):
    pics = tmp_path / "pics"
    pics.mkdir()
    junk = pics / "junk.mp4"
    junk.write_text("hello")
    assert not ingest.make_poster(junk, None, pics / "poster.jpg", CancelToken())
    assert sorted(p.name for p in pics.iterdir()) == ["junk.mp4"]  # no picture, no half-written file
    res = core.add_vod(str(hd2_like_vod), recording_check_s=0)
    Path(res["thumb_path"]).unlink()
    monkeypatch.setattr(ingest.media, "ffmpeg_base", lambda: [sys.executable, "-c", "raise SystemExit(1)"])
    again = core.add_vod(str(hd2_like_vod), recording_check_s=0)  # probe cached: only the picture runs
    assert again["vod_id"] == res["vod_id"] and again["thumb_path"] is None


def test_vfr_and_keyframe_gap_detection(tmp_path, core):
    f = tmp_path / "vfr.mkv"
    # frame times jitter (VFR) and keyframes every 4 s
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=12",
           "-vf", "setpts='N/30/TB+0.01*mod(N,7)/TB'", "-fps_mode", "passthrough",
           "-c:v", "libx264", "-preset", "ultrafast", "-g", "120", "-keyint_min", "120", "-sc_threshold", "0",
           "-an", str(f))
    res = core.add_vod(str(f), recording_check_s=0)
    assert res["probe"]["is_vfr"] is True and "warn.vfr" in res["warnings"]
    assert res["probe"]["keyframe_gap_s"] == pytest.approx(4.0, abs=0.05)
    assert "warn.keyframe_gap" in res["warnings"] and "warn.no_audio" in res["warnings"]
    assert res["game"]["id"] is None


def test_classify_tracks_with_speech_shares():
    knobs = ingest.TRACK_DEFAULTS
    stats = [
        {"index": 0, "lufs": -20.0, "corr": {}, "speech_share": 0.2, "game_share": 0.6},
        {"index": 1, "lufs": -28.0, "corr": {0: 0.3}, "speech_share": 0.8, "game_share": 0.05},
    ]
    tracks, mic = ingest.classify_tracks(stats, knobs)
    assert mic == 1 and [t["role"] for t in tracks] == ["game", "mic"]


def test_sample_starts():
    assert ingest.sample_starts(2233.0, 3, 60) == [(528.25, 60), (1086.5, 60), (1644.75, 60)]
    assert ingest.sample_starts(100.0, 3, 60) == [(0.0, 100.0)]


@pytest.mark.parametrize("delay", [0, 168, -40])
def test_max_xcorr_finds_offset_duplicates(delay):
    rng = np.random.default_rng(7)
    a = rng.standard_normal(80000).astype(np.float32)
    b = np.roll(a, delay)                     # b = a delayed by `delay` samples
    c, lag = ingest.max_xcorr(a, b, 2000)
    assert c > 0.99 and lag == delay
    c0, _ = ingest.max_xcorr(a, rng.standard_normal(80000).astype(np.float32), 2000)
    assert c0 < 0.05


def test_scan_windows_cover_start_and_spread():
    w = ingest.scan_windows(2233.0)
    assert w[0] == (0.0, 120.0) and len(w) == 10
    assert all(0 < s0 < 2233 for s0, _ in w[1:])
    assert ingest.scan_windows(60.0) == [(0.0, 61.0)]
