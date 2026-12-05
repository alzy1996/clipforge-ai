"""Beats of an imported song (docs/05 §9.3, T6): numpy only, once at music import, cached as beats.json.

1. mono 22,050 Hz (ffmpeg decode of the user's file);
2. STFT 2048 / hop 512 (23 ms, Hann, frames centred on t·hop), S = log1p(1000·|X|);
3. onset strength = spectral flux Σ max(0, S[t] − S[t−1]) minus its 0.5 s local mean, floored at 0;
4. tempo = the autocorrelation peak of the onset strength over 60–180 BPM, weighted by a log-normal prior
   at 120 BPM (σ = 1 octave), the lag refined by a parabola through the peak;
5. beats by dynamic programming (Ellis 2007, "Beat tracking by dynamic programming"): score(t) =
   onset(t) + max over p of score(p) − tightness·log((t − p) / P)², tightness 100, p in [t − 2P, t − P/2];
   the path back from the best-scoring final beat, weak leading / trailing beats trimmed;
5b. phase check: the DP can lock onto loud off-beat hi-hats; when the low band (< 150 Hz, the kick) has
   clearly more onset at the half-beat positions than at the beats (≥ 1.3×), every beat moves by P/2;
6. each beat refined to the onset peak within ±35 ms: the sample boundary where the energy of the next
   3 ms over the previous 10 ms is largest (1 ms steps), when that is a real rise; otherwise it stays.

`detect(y)` → {"bpm": float | None, "beats": [seconds, …]}: bpm is 60 / the mean of the inter-beat
intervals within ±10 % of their median (the tracked beats, so it follows the refined times). Silence or a
file shorter than 2 s → no beats, bpm None. A tempo change does not break it: the DP keeps one period and
the refinement pulls each beat to the nearest onset it can reach.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np

SR = 22050
N_FFT = 2048
HOP = 512
LOCAL_MEAN_S = 0.5
BPM_MIN, BPM_MAX = 60.0, 180.0
PRIOR_BPM = 120.0
PRIOR_OCTAVES = 1.0
TIGHTNESS = 100.0
REFINE_S = 0.035
REFINE_WIN_S = 0.010
#: The "after" side is short so the boundary lands on the attack, not anywhere the attack is still inside.
REFINE_AFTER_S = 0.003
REFINE_STEP_S = 0.001
#: A refinement needs the next 3 ms at least this many times louder than the previous 10 ms.
REFINE_MIN_RATIO = 1.5
MIN_SECONDS = 2.0
#: beats.json format; a different number means detect again.
CACHE_VERSION = 2
CACHE_NAME = "beats.json"

FPS = SR / HOP


# --- the onset envelope ---------------------------------------------------------------------------------
def onset_strength(y: np.ndarray) -> np.ndarray:
    """Spectral flux of log1p(1000·|STFT|) minus its 0.5 s local mean, floored at 0; one value per hop,
    frame t centred on sample t·HOP."""
    y = np.asarray(y, np.float32)
    pad = np.zeros(y.size + N_FFT, np.float32)
    pad[N_FFT // 2:N_FFT // 2 + y.size] = y
    n = 1 + (pad.size - N_FFT) // HOP
    win = np.hanning(N_FFT + 1)[:-1].astype(np.float32)
    out = np.zeros(n, np.float64)
    prev = None
    step = 512  # frames per block: bounded RAM for a long song
    for a in range(0, n, step):
        b = min(n, a + step)
        idx = (np.arange(a, b) * HOP)[:, None] + np.arange(N_FFT)[None, :]
        s = np.log1p(1000.0 * np.abs(np.fft.rfft(pad[idx] * win, axis=1)))
        first = s[:1] if prev is None else prev
        d = np.diff(np.concatenate([first, s]), axis=0)
        out[a:b] = np.maximum(d, 0.0).sum(axis=1)
        prev = s[-1:]
    # Frames whose window reaches past either end of the file see the silence of the padding: the
    # file's own start / end is not an onset.
    edge = N_FFT // (2 * HOP)
    inner = np.ones(n)
    inner[:edge + 1] = 0.0
    inner[max(0, n - edge - 1):] = 0.0
    k = max(1, int(round(LOCAL_MEAN_S * FPS)))
    box = np.ones(k)
    mean = np.convolve(out * inner, box, mode="same") / np.maximum(np.convolve(inner, box, mode="same"), 1.0)
    return np.maximum(out - mean, 0.0) * inner


LOW_HZ = 150.0
PHASE_RATIO = 1.3


def low_onset(y: np.ndarray) -> np.ndarray:
    """Spectral flux of the bins below LOW_HZ only (the kick), same framing as onset_strength."""
    y = np.asarray(y, np.float32)
    pad = np.zeros(y.size + N_FFT, np.float32)
    pad[N_FFT // 2:N_FFT // 2 + y.size] = y
    n = 1 + (pad.size - N_FFT) // HOP
    win = np.hanning(N_FFT + 1)[:-1].astype(np.float32)
    top = max(2, int(LOW_HZ * N_FFT / SR) + 1)
    out = np.zeros(n, np.float64)
    prev = None
    for a in range(0, n, 512):
        b = min(n, a + 512)
        idx = (np.arange(a, b) * HOP)[:, None] + np.arange(N_FFT)[None, :]
        s = np.log1p(1000.0 * np.abs(np.fft.rfft(pad[idx] * win, axis=1)[:, 1:top]))
        first = s[:1] if prev is None else prev
        out[a:b] = np.maximum(np.diff(np.concatenate([first, s]), axis=0), 0.0).sum(axis=1)
        prev = s[-1:]
    return out


def fix_phase(frames: np.ndarray, low: np.ndarray, period: float) -> np.ndarray:
    """Beats moved by half a period when the kick sits on the half-beats (see 5b)."""
    if frames.size < 4 or not np.any(low):
        return frames
    n = low.size
    peak = np.maximum.reduce([np.roll(low, k) for k in (-2, -1, 0, 1, 2)])  # ±2 frames of slack
    half = int(round(period / 2))
    shifted = frames + half
    shifted = shifted[shifted < n]
    on, off = float(peak[frames].sum()), float(peak[shifted].sum()) * frames.size / max(1, shifted.size)
    if off >= PHASE_RATIO * on and off > 0:
        return shifted
    return frames


# --- tempo ----------------------------------------------------------------------------------------------
def tempo_period(onset: np.ndarray) -> float | None:
    """Beat period in frames: the prior-weighted autocorrelation peak over 60–180 BPM (None when flat)."""
    o = onset - onset.mean()
    n = o.size
    lo = int(math.floor(60.0 * FPS / BPM_MAX))
    hi = int(math.ceil(60.0 * FPS / BPM_MIN))
    if n < hi + 2 or not np.any(o):
        return None
    f = np.fft.rfft(o, 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[:n]
    if ac[0] <= 0:
        return None
    lags = np.arange(lo - 1, hi + 2)
    a = ac[lags] / (n - lags)  # unbiased: long lags are not penalised for fewer overlaps
    bpm = 60.0 * FPS / lags
    prior = np.exp(-0.5 * (np.log2(bpm / PRIOR_BPM) / PRIOR_OCTAVES) ** 2)
    w = a * prior
    inside = (bpm >= BPM_MIN - 1e-9) & (bpm <= BPM_MAX + 1e-9)
    w_in = np.where(inside, w, -np.inf)
    i = int(np.argmax(w_in))
    if not np.isfinite(w_in[i]) or w[i] <= 0:
        return None
    lag = float(lags[i])
    if 0 < i < lags.size - 1:  # parabola through the peak (the unweighted autocorrelation)
        y0, y1, y2 = a[i - 1], a[i], a[i + 1]
        den = y0 - 2 * y1 + y2
        if den < 0:
            lag += float(np.clip(0.5 * (y0 - y2) / den, -0.5, 0.5))
    return lag


# --- the beat track (Ellis 2007) ------------------------------------------------------------------------
def track(onset: np.ndarray, period: float, tightness: float = TIGHTNESS) -> np.ndarray:
    """Beat frames by dynamic programming; empty when nothing is there."""
    n = onset.size
    sd = onset.std()
    if n == 0 or sd <= 0:
        return np.zeros(0, np.int64)
    # Local score: the onset strength smoothed by a Gaussian of width P/32 (as Ellis), normalised.
    half = int(round(period))
    x = np.arange(-half, half + 1)
    g = np.exp(-0.5 * (x * 32.0 / period) ** 2)
    local = np.convolve(onset / sd, g, mode="same")
    lo, hi = int(round(period / 2)), int(round(2 * period))
    offs = np.arange(hi, lo - 1, -1)  # how far back the previous beat is
    pen = -tightness * np.log(offs / period) ** 2
    score = np.zeros(n)
    back = np.full(n, -1, np.int64)
    for i in range(n):
        p = i - offs
        p = p[p >= 0]
        best = score[p] + pen[offs.size - p.size:] if p.size else np.zeros(0)
        j = int(np.argmax(best)) if best.size else -1
        if j >= 0 and best[j] > 0:  # else a fresh start: no predecessor worth taking
            score[i] = local[i] + best[j]
            back[i] = p[j]
        else:
            score[i] = local[i]
    # Last beat: the latest local maximum of the score that sits on a clear onset (local score at least
    # half the median of the onset peaks above the 90th percentile); the cumulative score alone would
    # also end in the noise or silence after the song.
    pk = np.flatnonzero((score[1:-1] >= score[:-2]) & (score[1:-1] >= score[2:])) + 1
    if pk.size == 0:
        return np.zeros(0, np.int64)
    lp = np.flatnonzero((local[1:-1] >= local[:-2]) & (local[1:-1] >= local[2:])) + 1
    lp = lp[local[lp] >= np.percentile(local, 90)]
    clear = 0.5 * float(np.median(local[lp])) if lp.size else 0.0
    good = pk[local[pk] >= clear]
    i = int(good[-1]) if good.size else int(pk[-1])
    beats = []
    while i >= 0:
        beats.append(i)
        i = int(back[i])
    out = np.array(beats[::-1], np.int64)
    # Trim weak beats at both ends: below a fifth of the RMS of the local score at the beats (librosa
    # uses half; the strength of a click swings ×2 with where it falls between two frames).
    if out.size:
        thr = 0.2 * math.sqrt(float(np.mean(local[out] ** 2)))
        strong = np.flatnonzero(local[out] >= thr)
        out = out[strong[0]:strong[-1] + 1] if strong.size else out[:0]
    return out


# --- refinement -----------------------------------------------------------------------------------------
def refine(y: np.ndarray, times: np.ndarray) -> np.ndarray:
    """Each beat → the sample boundary within ±35 ms where the power of the next 3 ms over that of the
    previous 10 ms rises most (1 ms steps), when that is at least REFINE_MIN_RATIO; else it stays. Sorted, duplicates dropped."""
    y = np.asarray(y, np.float64)
    e = np.concatenate([[0.0], np.cumsum(y * y)])
    w = int(round(REFINE_WIN_S * SR))
    wa = int(round(REFINE_AFTER_S * SR))
    step = max(1, int(round(REFINE_STEP_S * SR)))
    reach = int(round(REFINE_S * SR))
    floor = 1e-10 * w + 1e-12 * float(e[-1]) / max(1, y.size) * w
    out = []
    for t in times:
        c = int(round(t * SR))
        n = np.arange(max(w, c - reach), min(y.size - wa, c + reach) + 1, step)
        if n.size == 0:
            out.append(float(t))
            continue
        after = (e[n + wa] - e[n]) * (w / wa)
        before = e[n] - e[n - w]
        r = (after + floor) / (before + floor)
        j = int(np.argmax(r))
        out.append(n[j] / SR if r[j] >= REFINE_MIN_RATIO else float(t))
    res = np.array(sorted(out))
    if res.size > 1:
        res = res[np.concatenate([[True], np.diff(res) > 2 * REFINE_S])]
    return res


def bpm_of(beats: np.ndarray) -> float | None:
    """60 / the mean inter-beat interval within ±10 % of the median one."""
    if beats.size < 2:
        return None
    d = np.diff(beats)
    m = float(np.median(d))
    if m <= 0:
        return None
    keep = d[np.abs(d - m) <= 0.1 * m]
    return 60.0 / float(keep.mean() if keep.size else m)


def detect(y: np.ndarray) -> dict[str, Any]:
    """Mono 22,050 Hz samples → {"bpm": float | None, "beats": [s, …]} (rounded to 1 ms / 0.01 BPM)."""
    y = np.asarray(y, np.float32).ravel()
    if y.size < MIN_SECONDS * SR or not np.any(np.abs(y) > 1e-5):
        return {"bpm": None, "beats": []}
    o = onset_strength(y)
    period = tempo_period(o)
    if period is None:
        return {"bpm": None, "beats": []}
    frames = track(o, period)
    frames = fix_phase(frames, low_onset(y), period)
    if frames.size == 0:
        return {"bpm": None, "beats": []}
    times = refine(y, frames * HOP / SR)
    bpm = bpm_of(times)
    return {"bpm": round(bpm, 2) if bpm is not None else None, "beats": [round(float(t), 3) for t in times]}


# --- decode + cache -------------------------------------------------------------------------------------
def decode(src: str, a_index: int, token) -> np.ndarray:
    """The file's sound as mono 22,050 Hz float32 (ffmpeg)."""
    from . import media
    from .errors import EngineError
    args = media.ffmpeg_base() + ["-v", "error", "-nostats", "-i", src, "-map", f"0:a:{a_index}", "-vn",
                                  "-af", f"aresample={SR},aformat=sample_fmts=flt:channel_layouts=mono",
                                  "-f", "f32le", "pipe:1"]
    r = token.run(args, timeout=3600)
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "asset_beats"}, detail=r.stderr.decode("utf-8", "replace")[-600:])
    return np.frombuffer(r.stdout, dtype="<f4").copy()


def write(folder: Path, result: dict[str, Any]) -> None:
    from .util import atomic_write_json
    atomic_write_json(folder / CACHE_NAME, {"v": CACHE_VERSION, **result})


def read(folder: Path) -> dict[str, Any] | None:
    """The cached {"bpm", "beats"} of an asset folder; None when absent, unreadable or an older format."""
    try:
        d = json.loads((folder / CACHE_NAME).read_text("utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(d, dict) or d.get("v") != CACHE_VERSION or not isinstance(d.get("beats"), list):
        return None
    bpm = d.get("bpm")
    return {"bpm": float(bpm) if isinstance(bpm, (int, float)) else None,
            "beats": [float(b) for b in d["beats"] if isinstance(b, (int, float)) and math.isfinite(b)]}
