"""T5 engine assets (docs/05 §9.2): asset.import / list / remove, job.speech, job.loudness.

Every test file is made here: numpy writes a short "song" (sines, no third-party music), ffmpeg converts it to
each accepted format in a tmp folder. No real recording is needed.
"""

from __future__ import annotations

import io
import json
import math
import wave
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import assets, media
from clipforge_engine.errors import EngineError
from clipforge_engine.procs import CancelToken
from clipforge_engine.stages import hear
from clipforge_engine.util import utc_now

from tests.conftest import HAVE_FFMPEG, ffmpeg, needs_ffmpeg

RATE = 44100


# --- pure maths -----------------------------------------------------------------------------------
def test_speech_spans_cover_hops_merge_gaps_and_drop_short_ones():
    hop = 0.48
    t = 0.4875 + hop * np.arange(12)
    s = np.array([0, 1, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0], np.float32)  # hops 1-2 + 4 (gap 0.48), 8 alone
    out = assets.speech_spans(t, s, 0.5, hop, merge_gap_s=0.5, min_s=0.3, duration=100)
    assert np.allclose(out, [(t[1] - 0.24, t[4] + 0.24), (t[8] - 0.24, t[8] + 0.24)], atol=1e-3)
    # a tighter merge gap splits the first span; a longer min_s drops the single hops
    out = assets.speech_spans(t, s, 0.5, hop, merge_gap_s=0.1, min_s=0.5, duration=100)
    assert np.allclose(out, [(t[1] - 0.24, t[2] + 0.24)], atol=1e-3)
    # clipped to the recording
    assert assets.speech_spans(np.array([0.1, 9.9]), np.array([1, 1]), 0.5, hop, 0.0, 0.0, duration=10.0) == [
        (0.0, 0.34), (9.66, 10.0)]
    assert assets.speech_spans(t, np.zeros(12), 0.5, hop, 0.5, 0.3) == []


def test_integrated_lufs_gates_like_bs1770():
    # steady blocks: I = their loudness; silent blocks (−120) never count
    assert assets.integrated_lufs(np.array([-20.0] * 50 + [-120.0] * 50)) == pytest.approx(-20.0, abs=1e-6)
    # relative gate: blocks 10 LU or more under the ungated mean are left out
    m = np.array([-20.0] * 50 + [-40.0] * 50)
    assert assets.integrated_lufs(m) == pytest.approx(-20.0, abs=1e-6)
    # two levels inside the gate: energy mean
    m = np.array([-20.0] * 50 + [-23.0] * 50)
    want = -0.691 + 10 * math.log10(np.mean(10 ** ((m + 0.691) / 10)))
    assert assets.integrated_lufs(m) == pytest.approx(want, abs=0.01)
    assert assets.integrated_lufs(np.array([-80.0, -np.inf])) is None


def test_fit_image_and_proxy_height():
    assert assets.fit_image(8000, 2000) == (4096, 1024)
    assert assets.fit_image(1000, 5000) == (819, 4096)
    assert assets.fit_image(640, 480) == (640, 480)
    assert assets.proxy_height(1080) == 540 and assets.proxy_height(361) == 360
    assert assets.has_alpha("rgba") and assets.has_alpha("ya8") and not assets.has_alpha("yuvj420p")


def _probe(fmt: str, *streams: dict, duration: str | None = "3.0") -> dict:
    return {"format": {"format_name": fmt, "duration": duration}, "streams": list(streams)}


def test_classify_kinds_and_refusals():
    a = {"codec_type": "audio", "codec_name": "mp3"}
    cover = {"codec_type": "video", "codec_name": "mjpeg", "width": 500, "height": 500,
             "disposition": {"attached_pic": 1}}
    assert assets.classify(_probe("mp3", a, cover))["kind"] == "audio"  # cover art is not a picture
    v = {"codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080, "avg_frame_rate": "60/1"}
    info = assets.classify(_probe("mov,mp4,m4a,3gp,3g2,mj2", v, {"codec_type": "audio", "codec_name": "aac"}))
    assert (info["kind"], info["has_audio"], info["a_index"], info["fps_num"]) == ("video", True, 0, 60)
    img = {"codec_type": "video", "codec_name": "png", "width": 64, "height": 32}
    assert assets.classify(_probe("png_pipe", img, duration=None))["kind"] == "image"
    for probe, reason in (
            (_probe("webp_pipe", {**img, "codec_name": "webp"}), "format"),
            (_probe("matroska,webm", {**v, "codec_name": "vp9"}), "codec"),
            (_probe("ogg", {"codec_type": "audio", "codec_name": "speex"}), "codec"),
            (_probe("wav"), "empty")):
        with pytest.raises(EngineError) as e:
            assets.classify(probe)
        assert e.value.code == "ASSET_UNREADABLE" and e.value.params == {"reason": reason}


# --- import each format -----------------------------------------------------------------------------
def _song(path: Path, seconds: float = 3.0) -> Path:
    """A test 'song' made in numpy: two sines and a slow tremolo, stereo, 16-bit, about −20 dBFS RMS."""
    t = np.arange(int(seconds * RATE)) / RATE
    x = 0.12 * (np.sin(2 * np.pi * 220 * t) + 0.5 * np.sin(2 * np.pi * 330 * t)) * (0.75 + 0.25 * np.sin(2 * np.pi * 0.5 * t))
    pcm = np.clip(np.round(np.stack([x, x * 0.9], axis=1) * 32767), -32767, 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm.tobytes())
    path.write_bytes(buf.getvalue())
    return path


AUDIO_FORMATS = {
    "song.wav": [],
    "song24.wav": ["-c:a", "pcm_s24le"],
    "songf32.wav": ["-c:a", "pcm_f32le"],
    "song.mp3": ["-c:a", "libmp3lame", "-b:a", "192k"],
    "song.flac": ["-c:a", "flac"],
    "song.ogg": ["-c:a", "libvorbis"],
    "song.opus": ["-c:a", "libopus", "-b:a", "96k"],
    "song.m4a": ["-c:a", "aac", "-b:a", "192k"],
}


@pytest.fixture(scope="module")
def files(tmp_path_factory):
    if not HAVE_FFMPEG:
        pytest.skip("ffmpeg missing")
    d = tmp_path_factory.mktemp("imports")
    src = _song(d / "src.wav")
    out = {}
    for name, args in AUDIO_FORMATS.items():
        if name == "song.wav":
            out[name] = _song(d / name)
            continue
        ffmpeg("-i", str(src), *args, str(d / name))
        out[name] = d / name
    vid = ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=2", "-i", str(src), "-t", "2", "-shortest"]
    ffmpeg(*vid, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", str(d / "clip.mp4"))
    ffmpeg(*vid, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "libopus", str(d / "clip.mkv"))
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=1", "-c:v", "libx265", "-preset", "ultrafast",
           "-x265-params", "log-level=error", "-tag:v", "hvc1", "-an", str(d / "mute.mov"))
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=5000x300", "-frames:v", "1", str(d / "wide.jpg"))
    ffmpeg("-f", "lavfi", "-i", "color=c=red@0.5:s=64x32,format=rgba", "-frames:v", "1", str(d / "alpha.png"))
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=64x64", "-frames:v", "1", "-c:v", "libwebp", str(d / "pic.webp"))
    ffmpeg("-i", str(src), "-i", str(d / "wide.jpg"), "-map", "0:a", "-map", "1:v", "-c:a", "libmp3lame", "-c:v", "mjpeg",
           "-disposition:v", "attached_pic", str(d / "cover.mp3"))
    (d / "notes.txt").write_text("not media", encoding="utf-8")
    for n in ("clip.mp4", "clip.mkv", "mute.mov", "wide.jpg", "alpha.png", "pic.webp", "cover.mp3", "notes.txt"):
        out[n] = d / n
    return out


@needs_ffmpeg
@pytest.mark.parametrize("name", list(AUDIO_FORMATS) + ["cover.mp3"])
def test_import_each_audio_format(core, files, name):
    r = core.asset_import(str(files[name]))
    a = r["asset"]
    assert r["existing"] is False
    assert (a["kind"], a["has_audio"], a["missing"]) == ("audio", True, False)
    assert a["asset_id"].startswith("a_") and a["name"] == name
    assert a["duration_s"] == pytest.approx(3.0, abs=0.08)
    # the 44.1 kHz stereo AAC proxy, the waveform and the loudness of the song (about −20 LUFS)
    p = media.ffprobe_json(a["proxy_path"], CancelToken())
    s = next(s for s in p["streams"] if s["codec_type"] == "audio")
    assert (s["codec_name"], int(s["sample_rate"]), s["channels"]) == ("aac", 44100, 2)
    w = json.loads(Path(a["wave_path"]).read_text(encoding="utf-8"))
    assert w["step_s"] == 0.02 and len(w["peaks"]) == pytest.approx(150, abs=4) and max(w["peaks"]) > 0.1
    assert a["lufs"] == pytest.approx(-21.0, abs=2.5)


@needs_ffmpeg
def test_import_video_image_and_refusals(core, files):
    v = core.asset_import(str(files["clip.mp4"]))["asset"]
    assert (v["kind"], v["width"], v["height"], v["fps_num"], v["has_audio"]) == ("video", 1280, 720, 30, True)
    p = media.ffprobe_json(v["proxy_path"], CancelToken())
    vs = next(s for s in p["streams"] if s["codec_type"] == "video")
    assert (vs["codec_name"], vs["height"]) == ("h264", 540)
    assert v["wave_path"] and v["lufs"] is not None
    k = core.asset_import(str(files["clip.mkv"]))["asset"]
    assert k["kind"] == "video" and k["has_audio"]
    m = core.asset_import(str(files["mute.mov"]))["asset"]
    assert (m["kind"], m["has_audio"], m["wave_path"], m["lufs"]) == ("video", False, None, None)
    assert media.ffprobe_json(m["proxy_path"], CancelToken())["streams"][0]["height"] == 360  # never upscaled
    wide = core.asset_import(str(files["wide.jpg"]))["asset"]
    assert (wide["kind"], wide["duration_s"]) == ("image", 0.0) and wide["proxy_path"].endswith("image.jpg")
    s = media.ffprobe_json(wide["proxy_path"], CancelToken())["streams"][0]
    assert (s["width"], s["height"]) == (4096, 246)
    alpha = core.asset_import(str(files["alpha.png"]))["asset"]
    assert alpha["proxy_path"].endswith("image.png")
    assert media.ffprobe_json(alpha["proxy_path"], CancelToken())["streams"][0]["pix_fmt"] == "rgba"
    for bad in ("pic.webp", "notes.txt"):
        with pytest.raises(EngineError) as e:
            core.asset_import(str(files[bad]))
        assert e.value.code in ("ASSET_UNREADABLE", "VOD_UNREADABLE"), bad
    with pytest.raises(EngineError) as e:
        core.asset_import(str(files["clip.mp4"].parent / "nope.mp3"))
    assert (e.value.code, e.value.params["what"]) == ("NOT_FOUND", "file")
    with pytest.raises(EngineError) as e:
        core.asset_import("relative/song.mp3")
    assert e.value.code == "BAD_ARGS"
    # nothing half-made is left behind
    assert not list((core.paths.cache / "assets").glob("*.part"))


@needs_ffmpeg
def test_list_reimport_missing_and_remove(core, files, tmp_path):
    src = _song(tmp_path / "mine.wav", 1.0)
    first = core.asset_import(str(src))["asset"]
    again = core.asset_import(str(src))
    assert again["existing"] is True and again["asset"]["asset_id"] == first["asset_id"]
    ids = [a["asset_id"] for a in core.asset_list()["assets"]]
    assert ids == [first["asset_id"]]
    # the user's file goes: the asset is kept and marked missing
    src.unlink()
    row = core.asset_list()["assets"][0]
    assert row["missing"] is True and row["proxy_path"]
    # it comes back changed: the same id, made again
    _song(src, 2.0)
    back = core.asset_import(str(src))
    assert back["asset"]["asset_id"] == first["asset_id"] and back["asset"]["duration_s"] == pytest.approx(2.0, abs=0.05)
    folder = assets.folder(core.paths.cache, first["asset_id"])
    assert core.asset_remove(first["asset_id"]) == {"asset_id": first["asset_id"], "removed": True}
    assert core.asset_list()["assets"] == [] and not folder.exists() and src.exists()
    with pytest.raises(EngineError) as e:
        core.asset_remove(first["asset_id"])
    assert e.value.code == "NOT_FOUND"


# --- job.speech / job.loudness ---------------------------------------------------------------------
def _job(core, tmp_path, mic: int | None = None, tracks=None) -> tuple[str, Path]:
    now = utc_now()
    f = tmp_path / "vod.mp4"
    f.write_bytes(b"\0")
    tracks = tracks if tracks is not None else [{"index": 0, "role": "mix", "lufs": -23.4}]
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, tracks_json, mic_track, created_at, "
                   "updated_at) VALUES ('v_s','sha256:5e',?,1,30,?,?,?,?)", (str(f), json.dumps(tracks), mic, now, now))
    core.store.run("INSERT INTO jobs (id, vod_id, mode, formats_json, profile_id, profile_version, tier, engine_version, "
                   "status, created_at) VALUES ('j_s','v_s','both','[]','generic',1,'cpu','t','done',?)", (now,))
    return "j_s", core.paths.cache_for("sha256:5e")


def _hear(cache: Path, speech: np.ndarray, m: np.ndarray) -> None:
    cache.mkdir(parents=True, exist_ok=True)
    n = speech.size
    arrays = {"t": (0.4875 + 0.48 * np.arange(n)).astype(np.float32), "speech": speech.astype(np.float16),
              "tM": (0.1 * np.arange(1, m.size + 1)).astype(np.float32), "M": m.astype(np.float32)}
    buf = io.BytesIO()
    np.savez_compressed(buf, meta=np.frombuffer(b"{}", dtype=np.uint8), **arrays)
    (cache / "hear.npz").write_bytes(buf.getvalue())


def test_job_speech_and_loudness_from_hear(core, tmp_path):
    job_id, cache = _job(core, tmp_path)
    assert core.job_speech(job_id) == {"job_id": job_id, "threshold": 0.5, "mic": False, "track": 0,
                                       "ready": False, "spans": []}
    lo = core.job_loudness(job_id)
    assert (lo["lufs"], lo["source"], lo["track"]) == (-23.4, "ingest", 0)  # INGEST's sample until HEAR ran
    s = np.zeros(60)
    s[10:15] = 0.9
    _hear(cache, s, np.array([-18.0] * 200 + [-120.0] * 100))
    sp = core.job_speech(job_id)
    t = 0.4875 + 0.48 * np.arange(60)
    assert sp["ready"] and len(sp["spans"]) == 1  # t is float32 in hear.npz: equal to the millisecond
    assert sp["spans"][0] == {"t0_s": pytest.approx(t[10] - 0.24, abs=1e-3), "t1_s": pytest.approx(t[14] + 0.24, abs=1e-3)}
    assert all(type(v) is float for v in sp["spans"][0].values())
    lo = core.job_loudness(job_id)
    assert lo["source"] == "hear" and lo["lufs"] == pytest.approx(-18.0, abs=1e-6)
    with pytest.raises(EngineError) as e:
        core.job_speech("j_nope")
    assert e.value.code == "NOT_FOUND"


def test_job_speech_names_the_mic_track(core, tmp_path):
    tracks = [{"index": 0, "role": "mix", "lufs": -20.0}, {"index": 1, "role": "mic", "lufs": -30.0}]
    job_id, _ = _job(core, tmp_path, mic=1, tracks=tracks)
    sp = core.job_speech(job_id)
    assert (sp["mic"], sp["track"]) == (True, 1)
    assert core.job_loudness(job_id)["track"] == 0  # the programme sound, not the mic


@needs_ffmpeg
def test_integrated_lufs_from_momentary_matches_ebur128(tmp_path):
    """job.loudness rebuilds I from HEAR's M(t): on a sound with loud and quiet parts it lands on ffmpeg's I."""
    t = np.arange(int(20 * RATE)) / RATE
    level = np.where((t % 5) < 3, 0.3, 0.03)  # 3 s loud, 2 s quiet, repeated
    x = level * np.sin(2 * np.pi * 440 * t)
    pcm = np.clip(np.round(x * 32767), -32767, 32767).astype("<i2")
    f = tmp_path / "steps.wav"
    with wave.open(str(f), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm.tobytes())
    r = CancelToken().run(media.ffmpeg_base() + ["-v", "info", "-nostats", "-i", str(f), "-af", "ebur128=framelog=info",
                                                 "-f", "null", "-"], timeout=60)
    err = r.stderr.decode("utf-8", "replace")
    _, m = hear.parse_momentary(err.splitlines())
    want = media.parse_ebur128_summary(err)["i"]
    assert assets.integrated_lufs(m) == pytest.approx(want, abs=0.3)


@needs_ffmpeg
def test_asset_paths_and_durations_for_the_montage_export(core, tmp_path):
    """exporter.py resolves plan sounds through Core.asset_paths; check_plan gets Core.asset_durations."""
    song = core.asset_import(str(_song(tmp_path / "bed.wav", 1.0)))["asset"]
    d = core.asset_durations()
    assert d["whoosh_1"] == 0.6 and d["riser_3"] == 2.0 and d[song["asset_id"]] == pytest.approx(1.0, abs=0.01)
    p = core.asset_paths([song["asset_id"], "hit_2", "a_unknown", "nope_9"])
    assert set(p) == {song["asset_id"], "hit_2"}
    assert p[song["asset_id"]].endswith("audio.m4a") and p["hit_2"].endswith("hit_2.wav")
    assert all(Path(v).is_file() for v in p.values())
