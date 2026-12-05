"""T6 beats (docs/05 §9.3): beats.py on click tracks made in numpy, and beats on imported songs.

Every signal is made here (clicks = a 1.5 kHz burst with a 4 ms decay over white noise); no third-party
music. Pass marks from the spec: every beat within ±12 ms of a click, tempo ±1 BPM; a tempo change runs.
"""

from __future__ import annotations

import io
import json
import wave
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import assets, beats

from tests.conftest import needs_ffmpeg

SR = beats.SR
#: Click peak 0.5 (−6 dBFS) over white noise of RMS 0.025 (−32 dBFS): clearly audible hiss.
CLICK_PEAK = 0.5
NOISE_RMS = 0.025
TOL_S = 0.012


def click_track(bpm: float, seconds: float = 30.0, start: float = 0.37, seed: int = 1, bpm2: float | None = None,
                rate: int = SR) -> tuple[np.ndarray, np.ndarray]:
    """(mono float32 samples, click times s). With bpm2 the tempo changes halfway through."""
    rng = np.random.default_rng(seed)
    y = (rng.standard_normal(int(seconds * rate)) * NOISE_RMS).astype(np.float32)
    t = np.arange(int(0.02 * rate)) / rate
    click = (CLICK_PEAK * np.sin(2 * np.pi * 1500 * t) * np.exp(-t / 0.004)).astype(np.float32)
    times, c, b = [], start, bpm
    while c < seconds - 0.1:  # the last 46 ms (half an FFT window) are the file's edge, not music
        times.append(c)
        if bpm2 and c > seconds / 2:
            b = bpm2
        c += 60.0 / b
    for c in times:
        i = int(round(c * rate))
        n = min(click.size, y.size - i)
        y[i:i + n] += click[:n]
    return y, np.array(times)


@pytest.mark.parametrize("bpm", [90, 120, 150])
@pytest.mark.parametrize("seed", [1, 2])
def test_click_tracks_every_beat_within_12_ms_and_tempo_within_1_bpm(bpm, seed):
    y, clicks = click_track(bpm, seed=seed, start=0.13 + 0.11 * seed)
    r = beats.detect(y)
    got = np.array(r["beats"])
    assert got.size == clicks.size
    # every click has a beat within ±12 ms, and every beat is on a click (nothing extra)
    assert max(np.min(np.abs(got - c)) for c in clicks) <= TOL_S
    assert max(np.min(np.abs(clicks - b)) for b in got) <= TOL_S
    assert r["bpm"] == pytest.approx(bpm, abs=1.0)
    assert list(got) == sorted(got) and all(isinstance(b, float) for b in r["beats"])


def test_tempo_from_the_autocorrelation_alone_is_close():
    # The DP period (before refinement) is the prior-weighted autocorrelation peak, not a half / double.
    for bpm in (90, 120, 150):
        y, _ = click_track(bpm)
        lag = beats.tempo_period(beats.onset_strength(y))
        assert 60.0 * beats.FPS / lag == pytest.approx(bpm, rel=0.02)


def test_a_tempo_change_does_not_break_it():
    # One period for the whole song (as Ellis 2007): it only has to run and give sane beats.
    y, _ = click_track(100, bpm2=140)
    r = beats.detect(y)
    got = np.array(r["beats"])
    assert got.size > 10 and np.all(np.diff(got) > 0) and 0 <= got[0] and got[-1] <= 30.0
    assert r["bpm"] is not None and 50 <= r["bpm"] <= 200


def test_silence_short_and_noise_only():
    assert beats.detect(np.zeros(SR * 5, np.float32)) == {"bpm": None, "beats": []}
    y, _ = click_track(120, seconds=1.5)
    assert beats.detect(y) == {"bpm": None, "beats": []}  # under 2 s
    assert beats.detect(np.zeros(0, np.float32)) == {"bpm": None, "beats": []}


def test_refine_moves_to_the_attack_or_stays():
    y, clicks = click_track(120, seconds=4.0)
    near = beats.refine(y, clicks + 0.02)  # 20 ms late → pulled back to the click
    assert np.max(np.abs(near - clicks)) <= 0.002
    flat = np.full(SR * 2, 0.1, np.float32)  # nothing rises: the time stays
    assert beats.refine(flat, np.array([1.0]))[0] == pytest.approx(1.0)


def test_bpm_of_ignores_a_skipped_beat():
    b = np.arange(20) * 0.5
    assert beats.bpm_of(b) == pytest.approx(120.0)
    assert beats.bpm_of(np.delete(b, 7)) == pytest.approx(120.0)
    assert beats.bpm_of(np.array([1.0])) is None


def test_cache_round_trip_and_version(tmp_path):
    beats.write(tmp_path, {"bpm": 128.0, "beats": [0.25, 0.719]})
    assert beats.read(tmp_path) == {"bpm": 128.0, "beats": [0.25, 0.719]}
    raw = json.loads((tmp_path / beats.CACHE_NAME).read_text("utf-8"))
    (tmp_path / beats.CACHE_NAME).write_text(json.dumps({**raw, "v": 0}), "utf-8")
    assert beats.read(tmp_path) is None  # an older format is detected again
    (tmp_path / beats.CACHE_NAME).write_text("{", "utf-8")
    assert beats.read(tmp_path) is None
    assert beats.read(tmp_path / "nowhere") is None


# --- on import -------------------------------------------------------------------------------------------
def _wav(path: Path, y: np.ndarray, rate: int) -> Path:
    pcm = np.clip(np.round(np.stack([y, y], axis=1) * 32767), -32767, 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())
    path.write_bytes(buf.getvalue())
    return path


@needs_ffmpeg
def test_import_detects_beats_once_and_list_sends_them(core, tmp_path):
    y, clicks = click_track(120, seconds=12.0, rate=44100)
    src = _wav(tmp_path / "clicks.wav", y, 44100)  # 44.1 kHz file → resampled to 22,050 Hz by ffmpeg
    a = core.asset_import(str(src))["asset"]
    assert a["bpm"] == pytest.approx(120.0, abs=1.0)
    got = np.array(a["beats"])
    assert got.size == clicks.size and max(np.min(np.abs(got - c)) for c in clicks) <= TOL_S
    d = assets.folder(core.paths.cache, a["asset_id"])
    assert (d / beats.CACHE_NAME).is_file()
    row = core.asset_list()["assets"][0]
    assert row["beats"] == a["beats"] and row["bpm"] == a["bpm"]
    # cached: the same answer without detecting again (a marker value proves it is read, not recomputed)
    beats.write(d, {"bpm": 99.0, "beats": [1.0]})
    assert core.asset_import(str(src))["asset"]["beats"] == [1.0]
    # imported before T6 (no beats.json): importing the same file again detects them once
    (d / beats.CACHE_NAME).unlink()
    assert core.asset_list()["assets"][0]["beats"] is None
    again = core.asset_import(str(src))
    assert again["existing"] is True and again["asset"]["beats"] == a["beats"]


@needs_ffmpeg
def test_pictures_and_videos_have_no_beats(core, tmp_path):
    from tests.conftest import ffmpeg
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=64x64", "-frames:v", "1", str(tmp_path / "pic.png"))
    a = core.asset_import(str(tmp_path / "pic.png"))["asset"]
    assert (a["beats"], a["bpm"]) == (None, None)


def test_kick_with_louder_offbeat_hats_tracks_the_kick():
    """A 60 Hz kick on the beat + a loud noise hi-hat on every off-beat: beats land on the kick (≤ 35 ms)."""
    rng = np.random.default_rng(7)
    seconds, bpm, start = 30.0, 120.0, 0.37
    y = (rng.standard_normal(int(seconds * SR)) * 0.005).astype(np.float32)
    tk = np.arange(int(0.15 * SR)) / SR
    kick = (0.7 * np.sin(2 * np.pi * 60 * tk) * np.exp(-tk / 0.06)).astype(np.float32)
    th = np.arange(int(0.04 * SR)) / SR
    hat = (0.6 * rng.standard_normal(th.size) * np.exp(-th / 0.008)).astype(np.float32)
    kicks = np.arange(start, seconds - 0.3, 60.0 / bpm)
    for k in kicks:
        i = int(k * SR); y[i:i + kick.size] += kick[:y.size - i]
        j = int((k + 30.0 / bpm) * SR); y[j:j + hat.size] += hat[:max(0, y.size - j)]
    got = np.array(beats.detect(y)["beats"])
    assert got.size >= 0.8 * kicks.size
    err = np.abs(got[:, None] - kicks[None, :]).min(axis=1)
    assert np.median(err) <= 0.035, f"median off-kick {np.median(err) * 1000:.0f} ms"
