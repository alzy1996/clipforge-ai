"""SNAP (docs/02 §4.7): move each clip's in / out to natural cut points. CPU, milliseconds per clip.

- Silence = VAD non-speech (WORDS, Silero) AND M below its baseline B, for ≥ `silence_min_s`.
  M(t) is the 400-ms momentary loudness ending at t, so it stands for the moment t − 0.2 s.
  The voice track is used (the mic, else the mix).
- In-point: kept when it is already in a silence; else the middle of the nearest silence part
  inside [in + in_search_s[0], in + in_search_s[1]]; else kept. Never inside a word.
- Out-point:
  1. ≥ `out_after_word_s` after the last word that started before out. That word's sentence
     (Whisper segment) is completed when it ends within `speech_max_extend_s`.
  2. A laugh / scream still running (§5 signals ≥ `laugh_end`) extends the clip until they stay
     below it for `laugh_end_hold_s` (max `laugh_max_extend_s`).
  3. Then the nearest silence in [out, out + `out_search_s`], as for the in-point.
- In and out are rounded to frame boundaries. User trims are never re-snapped.
- Always starts from PICK's span (signals_json.pick_span), so running SNAP twice gives the same cut.
"""

from __future__ import annotations

import json
from typing import Any, Sequence

import numpy as np

from .. import log
from ..util import atomic_write_json, json_safe, utc_now
from . import common, hear, words as words_stage
from .pick import audio_signals

_log = log.get("snap")
M_CENTRE_S = 0.2   # ebur128 M(t) = the 400 ms window ending at t → its centre
M_STEP_S = 0.1


def intervals_from_mask(t: np.ndarray, mask: np.ndarray, half: float) -> list[tuple[float, float]]:
    """Runs of True in a sampled mask → [start, end] intervals (each sample covers t ± half)."""
    out: list[tuple[float, float]] = []
    start = None
    for i in range(t.size):
        if mask[i] and start is None:
            start = t[i] - half
        if not mask[i] and start is not None:
            out.append((float(start), float(t[i - 1] + half)))
            start = None
    if start is not None:
        out.append((float(start), float(t[-1] + half)))
    return out


def intersect(a: Sequence[tuple[float, float]], b: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    out, i, j = [], 0, 0
    while i < len(a) and j < len(b):
        lo, hi = max(a[i][0], b[j][0]), min(a[i][1], b[j][1])
        if hi > lo:
            out.append((lo, hi))
        if a[i][1] < b[j][1]:
            i += 1
        else:
            j += 1
    return out


def complement(parts: Sequence[tuple[float, float]], lo: float, hi: float) -> list[tuple[float, float]]:
    out, cur = [], lo
    for s, e in sorted(parts):
        if s > cur:
            out.append((cur, min(s, hi)))
        cur = max(cur, e)
        if cur >= hi:
            break
    if cur < hi:
        out.append((cur, hi))
    return [(s, e) for s, e in out if e > s]


def silences(vad: Sequence[Sequence[float]], lo: float, hi: float, tM: np.ndarray, M: np.ndarray, B: np.ndarray,
             min_len: float) -> list[tuple[float, float]]:
    """Silence parts in [lo, hi]: VAD non-speech ∩ (M < B), each ≥ min_len."""
    quiet_all = complement([(float(s), float(e)) for s, e in vad], lo, hi)
    if tM.size:
        m = (tM >= lo) & (tM <= hi + M_CENTRE_S + M_STEP_S)
        tc = tM[m] - M_CENTRE_S
        below = np.nan_to_num(M[m] - B[m], nan=np.inf) < 0
        quiet_all = intersect(quiet_all, intervals_from_mask(tc, below, M_STEP_S / 2))
    return [(round(s, 3), round(e, 3)) for s, e in quiet_all if e - s >= min_len - 1e-9]


def nearest_silence(t: float, sil: Sequence[tuple[float, float]], w0: float, w1: float) -> tuple[float, str]:
    """t when it is in a silence; else the middle of the nearest silence part inside [w0, w1]; else t."""
    for s, e in sil:
        if s <= t <= e:
            return t, "in_silence"
    best = None
    for s, e in sil:
        lo, hi = max(s, w0), min(e, w1)
        if hi <= lo:
            continue
        d = min(abs(t - lo), abs(t - hi))
        if best is None or d < best[0]:
            best = (d, (lo + hi) / 2)
    return (round(best[1], 3), "silence") if best else (t, "no_silence")


def word_at(t: float, words: Sequence[dict[str, Any]]) -> dict[str, Any] | None:
    return next((w for w in words if w["t0"] < t < w["t1"]), None)


def snap_in(t_in: float, sil, words, knobs: dict[str, Any]) -> tuple[float, str]:
    lo, hi = knobs["in_search_s"]
    t, why = nearest_silence(t_in, sil, t_in + lo, t_in + hi)
    w = word_at(t, words)
    if w is not None:
        t, why = w["t0"], why + "+word_start"
    return t, why


def laugh_end(t: float, ts: np.ndarray, s: np.ndarray, knobs: dict[str, Any]) -> tuple[float, bool]:
    """First moment ≥ t after which the laugh/scream signal stays < laugh_end for the hold time."""
    if ts.size == 0:
        return t, False
    thr, hold, cap = knobs["laugh_end"], knobs["laugh_end_hold_s"], knobs["laugh_max_extend_s"]
    i = int(np.searchsorted(ts, t))
    if i >= ts.size or s[min(i, ts.size - 1)] < thr and (i == 0 or s[i - 1] < thr):
        return t, False
    end = t + cap
    quiet_since = None
    for k in range(i, ts.size):
        if ts[k] > end:
            break
        if s[k] < thr:
            quiet_since = ts[k] if quiet_since is None else quiet_since
            if ts[k] - quiet_since >= hold:
                return min(float(quiet_since), end), True
        else:
            quiet_since = None
    return (float(quiet_since) if quiet_since is not None else end), True


def snap_out(t_out: float, sil, words, segments, ts: np.ndarray, s_fun: np.ndarray,
             knobs: dict[str, Any]) -> tuple[float, list[str]]:
    why: list[str] = []
    t = t_out
    started = [k for k, w in enumerate(words) if w["t0"] < t_out]
    if started:
        k = max(started, key=lambda j: words[j]["t1"])
        end = words[k]["t1"]
        seg = next((sg for sg in segments if sg[2] <= k <= sg[3]), None)
        if seg is not None and seg[1] > end and seg[1] - t_out <= knobs["speech_max_extend_s"]:
            end = seg[1]
            why.append("sentence")
        if end + knobs["out_after_word_s"] > t:
            t = end + knobs["out_after_word_s"]
            why.append("after_word")
    t_l, ran = laugh_end(t, ts, s_fun, knobs)
    if ran and t_l > t:
        t = t_l
        why.append("laugh")
    t2, w2 = nearest_silence(t, sil, t, t + knobs["out_search_s"])
    why.append(w2)
    t = t2
    w = word_at(t, words)
    if w is not None:
        t = w["t1"] + knobs["out_after_word_s"]
        why.append("word_end")
    return round(t, 3), why


def snap_clip(span: tuple[float, float], sil, words, segments, ts, s_fun, knobs, fps: float,
              duration: float) -> dict[str, Any]:
    t_in, why_in = snap_in(span[0], sil, words, knobs)
    t_out, why_out = snap_out(span[1], sil, words, segments, ts, s_fun, knobs)
    t_in = common.frame_align(max(0.0, t_in), fps)
    t_out = common.frame_align(min(duration, t_out), fps)
    if t_out - t_in < 1.0 / fps:  # never a zero-length clip
        t_in, t_out = common.frame_align(span[0], fps), common.frame_align(span[1], fps)
        why_in, why_out = "kept", ["kept"]
    return {"from": [span[0], span[1]], "in": t_in, "out": t_out, "why_in": why_in, "why_out": why_out}


def voice_loudness(ha: dict[str, np.ndarray], prof) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(tM, M, B) of the voice track: the mic when HEAR has it, else the primary track."""
    from .. import scoring as S
    sig = prof.tuning["signals"]
    key = "M_mic" if np.asarray(ha.get("M_mic", np.zeros(0))).size else "M"
    tM = np.asarray(ha.get("tM_mic" if key == "M_mic" else "tM", np.zeros(0)), np.float64)
    M = np.asarray(ha.get(key, np.zeros(0)), np.float64)
    if tM.size == 0:
        return tM, M, np.zeros(0)
    B = S.windowed_median(tM, M, sig["base_loud_s"], step_s=sig["base_step_s"], ignore_below=sig["silent_lufs"])
    return tM, M, B


def run(ctx) -> str:
    name = f"snap_{ctx.job_id}.json"
    knobs = ctx.profile.tuning["snap"]
    duration = float(ctx.vod["duration_s"])
    rate = common.fps(ctx)
    ha, _ = hear.load(ctx.cache) if (ctx.cache / "hear.npz").exists() else ({}, {})
    tM, M, B = voice_loudness(ha, ctx.profile)
    s = audio_signals(ha, ctx.profile)
    ts = np.asarray(ha.get("t", np.zeros(0)), np.float64)
    s_fun = np.maximum(s["laugh"], s["scream"]) if ts.size else np.zeros(0)
    wd = words_stage.load(ctx.cache, ctx.job_id)
    rows = common.ranked_clips(ctx)
    out: dict[str, Any] = {"fps": rate, "clips": {}}
    for k, r in enumerate(rows):
        if common.user_span(r):
            out["clips"][r["id"]] = {"rank": r["rank"], "user_trim": True}
            continue
        span = common.pick_span(r)
        info = wd["clips"].get(r["id"], {})
        lo = max(0.0, span[0] + knobs["in_search_s"][0])
        hi = min(duration, span[1] + knobs["speech_max_extend_s"] + knobs["laugh_max_extend_s"] + knobs["out_search_s"])
        vad = info.get("vad", [])
        sil = silences(vad, lo, hi, tM, M, B, knobs["silence_min_s"])
        ws = [{"t0": float(w["t0_s"]), "t1": float(w["t1_s"])} for w in ctx.store.all(
            "SELECT t0_s, t1_s FROM words WHERE clip_id=? ORDER BY i", (r["id"],))]
        res = snap_clip(span, sil, ws, info.get("segments", []), ts, s_fun, knobs, rate, duration)
        res.update({"rank": r["rank"], "silences": len(sil), "vad_parts": len(vad)})
        sig = common.signals(r)
        sig["snap"] = {k2: res[k2] for k2 in ("from", "why_in", "why_out")}
        ctx.store.run("UPDATE clips SET in_s=?, out_s=?, signals_json=?, updated_at=? WHERE id=?",
                      (res["in"], res["out"], json.dumps(json_safe(sig), ensure_ascii=False), utc_now(), r["id"]))
        out["clips"][r["id"]] = res
        ctx.progress(100.0 * (k + 1) / max(1, len(rows)))
    atomic_write_json(ctx.cache / name, out)
    moved = [abs(c["in"] - c["from"][0]) + abs(c["out"] - c["from"][1]) for c in out["clips"].values() if "in" in c]
    _log.info("SNAP: %d clips, mean move %.2f s", len(moved), float(np.mean(moved)) if moved else 0.0)
    return name
