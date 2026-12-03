"""Scoring math (docs/02 §5). Pure functions: arrays in, numbers out — every constant is passed in
from the profile (`tuning`, `audio_norm`, `weights`, `pick`), none is hard-coded here.

Conventions: times in seconds of VOD time; every signal is 0–1; LUFS values below the profile's
silent floor are treated as that floor (ebur128 prints −120.7 / −inf for silence).
"""

from __future__ import annotations

import bisect
import math
from typing import Iterable, Mapping, Sequence

import numpy as np


def clip01(x):
    """clip(x, 0, 1) for scalars and arrays."""
    return np.clip(x, 0.0, 1.0) if isinstance(x, np.ndarray) else min(1.0, max(0.0, float(x)))


# --- baselines -----------------------------------------------------------------------------
def windowed_median(t: np.ndarray, v: np.ndarray, half_s: float, step_s: float | None = None,
                    ignore_below: float | None = None) -> np.ndarray:
    """Median of v over [t_i − half_s, t_i + half_s] for every t_i (t sorted ascending).

    ignore_below: values below it are left out (e.g. M frames under −70 LUFS for the B(t) baseline).
    step_s: evaluate on a grid every step_s seconds and interpolate (the baseline moves slowly;
    exact per-point evaluation is O(n × window)). None = exact at every t_i.
    """
    t = np.asarray(t, np.float64)
    v = np.asarray(v, np.float64).copy()
    if t.size == 0:
        return np.zeros(0)
    if ignore_below is not None:
        v[v < ignore_below] = np.nan
    pts = t if step_s is None else np.arange(t[0], t[-1] + step_s, step_s)
    lo = np.searchsorted(t, pts - half_s, side="left")
    hi = np.searchsorted(t, pts + half_s, side="right")
    out = np.empty(pts.size)
    for i, (a, b) in enumerate(zip(lo, hi)):
        w = v[a:b]
        w = w[~np.isnan(w)]
        out[i] = np.median(w) if w.size else np.nan
    if step_s is None:
        return out
    ok = ~np.isnan(out)
    return np.interp(t, pts[ok], out[ok]) if ok.any() else np.full(t.size, np.nan)


# --- signals ---------------------------------------------------------------------------------
def group_signal(p: np.ndarray, base: np.ndarray, a: float, d: float) -> np.ndarray:
    """s_g(t) = clip((p_g(t) − base_g(t) − a_g) / d_g, 0, 1)."""
    return np.clip((np.asarray(p, np.float64) - np.nan_to_num(base, nan=0.0) - a) / d, 0.0, 1.0)


def top_k_mean(values: Sequence[float] | np.ndarray, k: int) -> float:
    """Mean of the k highest values (all of them when fewer than k; 0 when none)."""
    x = np.asarray(values, np.float64)
    if x.size == 0:
        return 0.0
    return float(np.sort(x)[-k:].mean())


def scale_db(excess_db, lo: float, span: float):
    """clip((x − lo) / span, 0, 1): the loud (+3 / 12 dB) and contrast (+4 / 12 dB) scales."""
    return clip01((np.asarray(excess_db, np.float64) - lo) / span) if isinstance(excess_db, np.ndarray) \
        else clip01((excess_db - lo) / span)


def loud_excess(tM: np.ndarray, M: np.ndarray, B: np.ndarray, t0: float, t1: float) -> float:
    """max over [t0, t1] of (M − B) in dB; NaN when the span has no measured frame."""
    m = (tM >= t0) & (tM <= t1)
    ex = (M[m] - B[m]) if m.any() else np.zeros(0)
    ex = ex[np.isfinite(ex)]
    return float(ex.max()) if ex.size else math.nan


def loud_rank(block_max: Sequence[float] | np.ndarray, excess_db: float, floor_db: float) -> float:
    """loud(W): 0 below the +floor_db spike floor, else the percentile rank of the window's max (M − B)
    among the max (M − B) of every ACTIVE 10-s block. (P2, measured on VOD #1: the fixed +3 / 12 dB
    scale put 81 % of windows at 1.0, so loud no longer told them apart — docs/02 §20.)"""
    if math.isnan(excess_db) or excess_db < floor_db:
        return 0.0
    return block_rank(block_max, excess_db)


def contrast_at(tM: np.ndarray, M: np.ndarray, t_a: float, before: Sequence[float], after: Sequence[float],
                lo: float, span: float, floor: float) -> float:
    """contrast = clip((max M over [t_a+after] − mean M over [t_a+before] − lo) / span, 0, 1)."""
    Mf = np.maximum(np.nan_to_num(M, nan=floor, neginf=floor), floor)
    b = (tM >= t_a + before[0]) & (tM <= t_a + before[1])
    a = (tM >= t_a + after[0]) & (tM <= t_a + after[1])
    if not b.any() or not a.any():
        return 0.0
    return float(scale_db(float(Mf[a].max() - Mf[b].mean()), lo, span))


def contrast_series(tM: np.ndarray, M: np.ndarray, before: Sequence[float], after: Sequence[float],
                    lo: float, span: float, floor: float) -> np.ndarray:
    """contrast_at for every M frame, vectorised (same result as contrast_at at each tM[i])."""
    n = tM.size
    if n == 0:
        return np.zeros(0)
    Mf = np.maximum(np.nan_to_num(np.asarray(M, np.float64), nan=floor, neginf=floor), floor)
    cs = np.concatenate([[0.0], np.cumsum(Mf)])
    b0 = np.searchsorted(tM, tM + before[0], side="left")
    b1 = np.searchsorted(tM, tM + before[1], side="right")
    a0 = np.searchsorted(tM, tM + after[0], side="left")
    a1 = np.searchsorted(tM, tM + after[1], side="right")
    out = np.zeros(n)
    for i in range(n):
        if b1[i] > b0[i] and a1[i] > a0[i]:
            mean_b = (cs[b1[i]] - cs[b0[i]]) / (b1[i] - b0[i])
            out[i] = Mf[a0[i]:a1[i]].max() - mean_b
        else:
            out[i] = -np.inf
    return np.clip((out - lo) / span, 0.0, 1.0)


def block_rank(block_values: Sequence[float] | np.ndarray, value: float) -> float:
    """Percentile rank (0–1) of `value` among the ACTIVE 10-s blocks' values (ties count half).
    motion(W) ranks the window's mean motion among the blocks' mean motion; loud(W) its max (M − B)."""
    x = np.asarray(block_values, np.float64)
    x = x[~np.isnan(x)]
    if x.size == 0 or math.isnan(value):
        return 0.0
    return float(((x < value).sum() + 0.5 * (x == value).sum()) / x.size)


def kills_signal(k: int, table: Sequence[float]) -> float:
    """kills(W) from YOUR kill count k in any 10-s span: table[k], the last entry for k beyond it."""
    if k <= 0:
        return 0.0
    return float(table[min(k, len(table) - 1)])


# --- scores ----------------------------------------------------------------------------------
def rescale(weights: Mapping[str, float], can_fire: Iterable[str]) -> dict[str, float]:
    """Drop signals that cannot fire (or have weight 0) and re-scale the rest to sum 1.0."""
    live = set(can_fire)
    kept = {k: float(w) for k, w in weights.items() if k in live and w > 0}
    tot = sum(kept.values())
    return {k: w / tot for k, w in kept.items()} if tot > 0 else {}


def weighted(weights: Mapping[str, float], signals: Mapping[str, float]) -> float:
    """S = Σ w_i · signal_i (signals missing from `signals` count 0)."""
    return float(sum(w * float(signals.get(k, 0.0)) for k, w in weights.items()))


def pre_score(s_funny: float, s_skill: float) -> tuple[float, str]:
    """S_pre = max(S_funny, S_skill); kind = the larger one (skill on an exact tie). A window's own
    kind; in mode "both" the clip's kind is the slot it fills (pick.select, docs/02 §5)."""
    return (s_funny, "funny") if s_funny > s_skill else (s_skill, "skill")


def funny_slots(n: int, share: float, eligible: int) -> int:
    """Mode "both": funny slots = min(⌈share × n⌉, windows with funny evidence); skill gets the rest."""
    return int(min(eligible, math.ceil(share * n - 1e-9)))


def mark_score(s_pre: float, mark_floor: float) -> float:
    """MARK IT window: S_pre = max(S_pre, mark_floor)."""
    return max(s_pre, mark_floor)


def director_final(s_pre: float, keep: bool | None, vlm_score: float, is_mark: bool,
                   keep_base: float, keep_gain: float, drop_factor: float, mark_floor: float) -> float:
    """P3 Director. keep None = no Director (P2 / tier T0) → S_final = S_pre."""
    if keep is None:
        s = s_pre
    elif keep:
        s = s_pre * (keep_base + keep_gain * vlm_score)
    else:
        s = s_pre * drop_factor
    return max(s, mark_floor) if is_mark else s


def top_n(hours: float, per_hour: float, n_min: int, n_max: int) -> int:
    """N = clamp(⌈per_hour × hours⌉, n_min, n_max)."""
    return int(min(n_max, max(n_min, math.ceil(per_hour * hours))))


# --- anchors -----------------------------------------------------------------------------------
def peaks(t: np.ndarray, v: np.ndarray, threshold: float, nms_s: float) -> list[tuple[float, float]]:
    """Local maxima ≥ threshold, then non-max suppression ±nms_s (strongest first)."""
    t = np.asarray(t, np.float64)
    v = np.asarray(v, np.float64)
    if v.size == 0:
        return []
    left = np.concatenate([[-np.inf], v[:-1]])
    right = np.concatenate([v[1:], [-np.inf]])
    cand = np.flatnonzero((v >= threshold) & (v >= left) & (v >= right))
    times: list[float] = []          # kept anchor times, sorted (bisect → O(n log n) suppression)
    kept: list[tuple[float, float]] = []
    for i in cand[np.argsort(-v[cand], kind="stable")]:
        ti = float(t[i])
        j = bisect.bisect_left(times, ti)
        if (j < len(times) and times[j] - ti <= nms_s) or (j > 0 and ti - times[j - 1] <= nms_s):
            continue
        times.insert(j, ti)
        kept.append((ti, float(v[i])))
    return sorted(kept)
