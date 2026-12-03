"""docs/02 §5 — one test per formula. Constants come from the shipped profiles, as in the engine."""

from __future__ import annotations

import numpy as np
import pytest

from clipforge_engine import scoring as S
from clipforge_engine.paths import DEFAULT_PROFILES_DIR
from clipforge_engine.profiles import Registry

REG = Registry(DEFAULT_PROFILES_DIR)
GEN, HD2 = REG.get("generic"), REG.get("helldivers2")
SIG = GEN.tuning["signals"]


# --- baselines ----------------------------------------------------------------------------
def test_windowed_median_exact():
    t = np.arange(10.0)
    v = np.array([0, 0, 0, 9, 0, 0, 0, 5, 5, 5], float)
    got = S.windowed_median(t, v, half_s=1.0)
    want = [np.median(v[max(0, i - 1):i + 2]) for i in range(10)]
    np.testing.assert_allclose(got, want)


def test_windowed_median_ignores_silence_for_loudness_baseline():
    t = np.arange(0, 20, 0.1)
    M = np.full(t.size, -30.0)
    M[::2] = -120.0                                  # half the frames are "silent" → ignored
    B = S.windowed_median(t, M, half_s=SIG["base_loud_s"], ignore_below=SIG["silent_lufs"])
    np.testing.assert_allclose(B, -30.0)


def test_windowed_median_grid_is_close_to_exact():
    rng = np.random.default_rng(3)
    t = np.arange(0, 1200, 0.48)
    p = np.clip(0.05 + 0.02 * np.sin(t / 90) + rng.normal(0, 0.01, t.size), 0, 1)
    exact = S.windowed_median(t, p, half_s=SIG["base_audio_s"])
    fast = S.windowed_median(t, p, half_s=SIG["base_audio_s"], step_s=5.0)
    assert np.abs(exact - fast).max() < 0.005


# --- AUDIO GROUP SIGNAL ---------------------------------------------------------------------
def test_group_signal_laugh_scale():
    a, d = GEN["audio_norm"]["laugh"]                # 0.05 / 0.35
    s = S.group_signal(np.array([0.5, 0.2, 0.1]), np.array([0.1, 0.1, 0.1]), a, d)
    np.testing.assert_allclose(s, [1.0, 0.05 / 0.35, 0.0])


def test_group_signal_explosion_scale():
    a, d = GEN["audio_norm"]["explosion"]            # 0.10 / 0.40
    np.testing.assert_allclose(S.group_signal(np.array([0.3]), np.array([0.0]), a, d), [0.5])


def test_g_of_window_is_mean_of_top_3():
    assert S.top_k_mean([0.1, 0.9, 0.5, 0.7], SIG["top_k"]) == pytest.approx(0.7)
    assert S.top_k_mean([0.9], 3) == pytest.approx(0.9)        # one-hop blip in a short window
    assert S.top_k_mean([], 3) == 0.0


# --- LOUDNESS SPIKE ---------------------------------------------------------------------------
@pytest.mark.parametrize("excess,want", [(2.0, 0.0), (3.0, 0.0), (9.0, 0.5), (15.0, 1.0), (30.0, 1.0)])
def test_loud_scale(excess, want):
    lo, span = SIG["loud_db"]
    assert S.scale_db(excess, lo, span) == pytest.approx(want)


def test_loud_excess_is_the_max_over_the_baseline():
    tM = np.arange(0, 10, 0.1)
    M = np.full(tM.size, -40.0)
    M[50] = -31.0                                     # +9 dB over the baseline at t = 5.0
    B = np.full(tM.size, -40.0)
    assert S.loud_excess(tM, M, B, 4.0, 6.0) == pytest.approx(9.0)
    assert S.loud_excess(tM, M, B, 6.5, 9.0) == pytest.approx(0.0)
    assert np.isnan(S.loud_excess(tM, M, B, 20.0, 30.0))


def test_loud_rank_floor_then_rank_among_blocks():
    floor = SIG["loud_db"][0]                         # +3 dB: the spike floor
    blocks = [4.0, 8.0, 12.0, 16.0]
    assert S.loud_rank(blocks, 2.0, floor) == 0.0      # under the floor → 0 (not a tie-rank 0.5)
    assert S.loud_rank(blocks, 12.0, floor) == pytest.approx(0.625)
    assert S.loud_rank(blocks, 30.0, floor) == 1.0
    assert S.loud_rank(blocks, float("nan"), floor) == 0.0


# --- CONTRAST ---------------------------------------------------------------------------------
def _contrast_args():
    lo, span = SIG["contrast_db"]
    return SIG["contrast_before_s"], SIG["contrast_after_s"], lo, span, SIG["silent_lufs"]


def test_contrast_calm_then_outburst():
    tM = np.round(np.arange(0, 20, 0.1), 1)
    M = np.full(tM.size, -40.0)
    M[(tM >= 10) & (tM <= 11)] = -28.0               # +12 dB outburst at t_a = 10 → (12 − 4) / 12
    assert S.contrast_at(tM, M, 10.0, *_contrast_args()) == pytest.approx(8 / 12)


def test_contrast_silence_counts_as_the_floor_not_minus_120():
    tM = np.round(np.arange(0, 20, 0.1), 1)
    M = np.full(tM.size, -120.0)                      # digital silence before
    M[(tM >= 10) & (tM <= 11)] = -60.0
    assert S.contrast_at(tM, M, 10.0, *_contrast_args()) == pytest.approx((10 - 4) / 12)


def test_contrast_series_matches_contrast_at():
    rng = np.random.default_rng(5)
    tM = np.round(np.arange(0, 60, 0.1), 1)
    M = -40 + 6 * rng.standard_normal(tM.size)
    series = S.contrast_series(tM, M, *_contrast_args())
    for i in range(0, tM.size, 37):
        assert series[i] == pytest.approx(S.contrast_at(tM, M, float(tM[i]), *_contrast_args()), abs=1e-9)


# --- MOTION / KILLS ---------------------------------------------------------------------------
def test_motion_percentile_rank_among_active_blocks():
    assert S.block_rank([1, 2, 3, 4], 3) == pytest.approx(0.625)
    assert S.block_rank([1, 2, 3, 4], 9) == 1.0
    assert S.block_rank([np.nan, 2.0], 1.0) == 0.0
    assert S.block_rank([], 1.0) == 0.0


@pytest.mark.parametrize("n,eligible,want", [(10, 9, 5), (11, 9, 6), (10, 2, 2), (10, 0, 0)])
def test_funny_slots_in_mode_both(n, eligible, want):
    assert S.funny_slots(n, 0.5, eligible) == want


@pytest.mark.parametrize("k,want", [(0, 0.0), (1, 0.2), (2, 0.5), (3, 0.8), (4, 1.0), (9, 1.0)])
def test_kills_table(k, want):
    assert S.kills_signal(k, [0.0, 0.2, 0.5, 0.8, 1.0]) == want


# --- SCORES -----------------------------------------------------------------------------------
def test_rescale_drops_signals_that_cannot_fire():
    w = S.rescale(GEN["weights"]["skill"], {"event", "action", "loud", "motion"})   # no kill feed
    assert sum(w.values()) == pytest.approx(1.0)
    assert w["event"] == pytest.approx(0.20 / 0.55) and "kills" not in w


def test_hd2_weights_match_docs_table():
    assert sum(HD2["weights"]["skill"].values()) == pytest.approx(1.0)
    assert sum(HD2["weights"]["funny"].values()) == pytest.approx(1.0)       # inherited from generic
    assert HD2["weights"]["skill"]["kills"] == 0.0


def test_worked_example_section_9():
    """docs/02 §9: Bot Drop clip — skill 0.609, funny 0.056 with the HD2 v0 weights."""
    sig = {"laugh": 0.0, "scream": 0.0, "contrast": 0.0, "loud": 0.5, "event": 0.6, "action": 0.7, "motion": 0.62}
    w_skill = S.rescale(HD2["weights"]["skill"], {"event", "action", "loud", "motion", "kills"})
    w_funny = S.rescale(HD2["weights"]["funny"], {"laugh", "scream", "contrast", "loud"})   # funny events: weight 0
    skill, funny = S.weighted(w_skill, sig), S.weighted(w_funny, sig)
    assert skill == pytest.approx(0.609)
    assert funny == pytest.approx(0.5 * 0.10 / 0.90)
    assert S.pre_score(funny, skill) == (pytest.approx(0.609), "skill")


def test_pre_score_and_mark_floor():
    assert S.pre_score(0.7, 0.4) == (0.7, "funny")
    assert S.pre_score(0.3, 0.3) == (0.3, "skill")
    assert S.mark_score(0.2, GEN.tuning["mark_floor"]) == 0.9
    assert S.mark_score(0.95, GEN.tuning["mark_floor"]) == 0.95


def test_director_final():
    d = GEN.tuning["director"]
    args = (d["keep_base"], d["keep_gain"], d["drop_factor"], GEN.tuning["mark_floor"])
    assert S.director_final(0.8, None, 0.0, False, *args) == 0.8                  # P2: no Director
    assert S.director_final(0.8, True, 0.5, False, *args) == pytest.approx(0.8 * 0.7)
    assert S.director_final(0.8, False, 0.9, False, *args) == pytest.approx(0.16)
    assert S.director_final(0.5, False, 0.0, True, *args) == 0.9                  # AI can't drop a mark


@pytest.mark.parametrize("hours,n", [(2233 / 3600, 10), (1.5, 12), (3.0, 20), (0.1, 10)])
def test_top_n(hours, n):
    p = GEN["pick"]
    assert S.top_n(hours, p["top_n_per_hour"], p["top_n_min"], p["top_n_max"]) == n


# --- anchors --------------------------------------------------------------------------------
def test_peaks_threshold_and_nms():
    t = np.arange(0, 20, 0.5)
    v = np.zeros(t.size)
    v[4], v[8], v[30] = 0.5, 0.8, 0.36              # 2 s and 4 s apart → NMS ±5 s keeps 0.8 only
    v[20] = 0.34                                     # below the 0.35 threshold
    got = S.peaks(t, v, threshold=0.35, nms_s=GEN["pick"]["nms_s"])
    assert got == [(4.0, 0.8), (15.0, 0.36)]
