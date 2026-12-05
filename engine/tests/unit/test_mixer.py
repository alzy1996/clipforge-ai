"""The montage's sound (engine/clipforge_engine/mixer.py, docs/05 §8.8 "Audio once")."""

from __future__ import annotations

import math

import numpy as np
import pytest

from clipforge_engine import mixer

SR = mixer.SR


def span(**kw) -> dict:
    a = {"item": "i", "clip": "c", "f0": 30, "f1": 120, "srcIn": 5.0, "gain": 0.8, "fadeIn": 15, "fadeOut": 20,
         "curve": "qsin"}
    a.update(kw)
    return a


def plan(audio: list[dict], frames: int = 150, num: int = 30, den: int = 1) -> dict:
    return {"rate": {"num": num, "den": den}, "frames": frames, "audio": audio}


def const_decode(level: float = 0.5):
    def decode(_index: int, _t0: float, dur: float) -> np.ndarray:
        return np.full((int(math.ceil(dur * SR)), 2), level, dtype=np.float32)
    return decode


def clock_decode(calls: list | None = None):
    """Every sample's value = its own source time in seconds (left) and −that (right)."""
    def decode(index: int, t0: float, dur: float) -> np.ndarray:
        if calls is not None:
            calls.append((index, t0, dur))
        n = int(math.ceil(dur * SR))
        t = (np.round(t0 * SR) + np.arange(n)) / SR
        return np.stack([t, -t], axis=1).astype(np.float64)
    return decode


def test_sample_of_rounds_half_up_in_integers():
    assert mixer.sample_of(1, 30, 1) == 1470
    assert mixer.sample_of(1, 30000, 1001) == 1471          # 1471.47
    assert mixer.sample_of(50, 30000, 1001) == 73574        # 73573.5 → up
    assert mixer.sample_of(30000, 30000, 1001) == 1001 * SR


def test_gains_match_the_plan_at_ten_points_within_0_05_db():
    a = span()
    out = mixer.mix(plan([a]), [(0, 0.0)], const_decode(0.5))
    assert out.shape == (mixer.sample_of(150, 30, 1), 2) and out.dtype == np.float32
    s0 = mixer.sample_of(a["f0"], 30, 1)
    ramp = int(round(mixer.EDGE_RAMP_S * SR))
    for f in (30.5, 33.2, 37.0, 41.9, 44.99, 60.0, 99.0, 101.3, 110.7, 119.4):
        i = int(round(f * SR / 30))
        want = 0.5 * mixer.gain_at(a, (i - s0) * 30 / SR + a["f0"])
        got = float(out[i, 0])
        if ramp < i - s0 < mixer.sample_of(a["f1"], 30, 1) - s0 - ramp:
            assert 20 * math.log10(got / want) == pytest.approx(0.0, abs=0.05), f
    # outside the span: silence; the plateau is gain × level
    assert not out[:s0].any() and not out[mixer.sample_of(120, 30, 1):].any()
    assert float(out[mixer.sample_of(75, 30, 1), 1]) == pytest.approx(0.4, abs=1e-6)


def test_gain_at_is_plan_ts_sound_gain():
    a = span(f0=0, f1=100, fadeIn=10, fadeOut=10, gain=1.0)
    assert mixer.gain_at(a, 0) == 0.0
    assert mixer.gain_at(a, 5) == pytest.approx(math.sin(math.pi / 4))
    assert mixer.gain_at(a, 50) == 1.0
    assert mixer.gain_at(a, 95) == pytest.approx(math.cos(math.pi / 4))
    assert mixer.gain_at(span(curve="cut"), 31) == 0.8


def test_placement_is_sample_exact_and_tracks_sum_with_their_gains():
    calls: list = []
    a = span(f0=45, f1=90, srcIn=12.345678, fadeIn=0, fadeOut=0, gain=1.0, curve="cut")
    out = mixer.mix(plan([a], num=30000, den=1001), [(0, 0.0), (2, -6.0)], clock_decode(calls))
    # the decode starts 0.25 s early (to the microsecond)
    assert {c[0] for c in calls} == {0, 2} and calls[0][1] == pytest.approx(12.095678)
    s0 = mixer.sample_of(45, 30000, 1001)
    mid = s0 + 1000
    k = 1.0 + 10 ** (-6 / 20)
    t_src = float(out[mid, 0]) / k
    # sample mid holds source time srcIn + 1000 samples, give or take one sample (lag 0 ± 1 sample)
    assert abs(t_src - (12.345678 + 1000 / SR)) <= 1.0 / SR
    assert float(out[mid, 1]) == pytest.approx(-float(out[mid, 0]), rel=1e-6)


def test_edge_ramps_and_crossfade_sum():
    a = span(f0=0, f1=60, fadeIn=0, fadeOut=30, gain=1.0)
    b = span(f0=30, f1=90, fadeIn=30, fadeOut=0, gain=1.0)
    out = mixer.mix(plan([a, b], frames=90), [(0, 0.0)], const_decode(1.0))
    assert float(out[0, 0]) < 0.02                                         # 5 ms ramp in, no click
    mid = mixer.sample_of(45, 30, 1)
    # equal-power: sin + cos at q = 0.5 → √2 (correlated sources), never a dip to 0
    assert float(out[mid, 0]) == pytest.approx(math.sqrt(2), abs=1e-3)
    assert float(out[-1, 0]) < 0.02


def test_no_tracks_is_silence_of_the_right_length():
    out = mixer.mix(plan([span()]), [], const_decode())
    assert out.shape[0] == mixer.sample_of(150, 30, 1) and not out.any()


def test_loud_chain_is_render_py_chain():
    a = {"oversample": 4, "limit": 0.7943, "attack_ms": 5, "release_ms": 50}
    assert mixer.loud_chain(-3.25, a) == ("volume=-3.250dB,aresample=176400,"
                                          "alimiter=limit=0.7943:attack=5:release=50:level=disabled,aresample=44100")


# ------------------------------------------------------------------------- T4: speed ≠ 1 (docs/05 §9)

def test_varispeed_spans_mute_voice_and_mix_and_play_the_game_track_along_the_time_map():
    calls: list = []
    ramp = [5.0 + 0.5 * k / 30 for k in range(31)] + [5.5 + 2.0 * k / 30 for k in range(1, 31)]  # 0.5× then 2×
    a = span(f0=0, f1=60, fadeIn=0, fadeOut=0, curve="cut", gain=1.0, src=ramp)
    b = span(f0=60, f1=90, srcIn=20.0, fadeIn=0, fadeOut=0, curve="cut", gain=1.0, speed=2.0)
    # one mixed track (VOD #1): silence on both varispeed spans
    out = mixer.mix(plan([a, b], frames=90), [(0, 0.0)], clock_decode(calls))
    assert np.abs(out).max() == 0 and calls == []
    # voice (index 1) + game (index 2): only the game track is read, along the time map
    out = mixer.mix(plan([a, b], frames=90), [(1, 0.0), (2, 0.0)], clock_decode(calls))
    assert {c[0] for c in calls} == {2}
    for f, want in ((15, 5.25), (30, 5.5), (45, 6.5), (75, 21.0)):
        i = mixer.sample_of(f, 30, 1)
        assert abs(out[i, 0] - want) < 2e-4 and abs(out[i, 1] + want) < 2e-4, (f, out[i, 0], want)
    # pitch follows speed: the source advances 0.5× then 2× the output's pace
    i0, i1 = mixer.sample_of(10, 30, 1), mixer.sample_of(20, 30, 1)
    assert abs((out[i1, 0] - out[i0, 0]) / ((i1 - i0) / SR) - 0.5) < 1e-3
    i0, i1 = mixer.sample_of(40, 30, 1), mixer.sample_of(50, 30, 1)
    assert abs((out[i1, 0] - out[i0, 0]) / ((i1 - i0) / SR) - 2.0) < 1e-3


def test_speed_one_spans_keep_the_t3_mix():
    a = span(speed=1.0)
    assert not mixer.is_varispeed(a) and mixer.is_varispeed(span(speed=0.5)) and mixer.is_varispeed(span(src=[5.0]))
    x = mixer.mix(plan([a]), [(0, 0.0), (1, -3.0)], const_decode(0.5))
    y = mixer.mix(plan([span()]), [(0, 0.0), (1, -3.0)], const_decode(0.5))
    assert np.array_equal(x, y) and np.abs(x).max() > 0
