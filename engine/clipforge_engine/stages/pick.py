"""PICK (docs/02 §4.4 + §5): signals → anchors → windows → merge / split / widen → drop inactive → score → top N.

Inputs: hear.npz (YAMNet groups + momentary loudness), see.npz (motion), this job's HUD events and
inactive segments (written by SEE), and MARK IT marks for this VOD. Every number comes from the profile.

Outputs:
- pick.json: EVERY window with its signals and both scores. The weight search (docs/02 §5 "Tuning")
  re-scores these windows without re-running HEAR or SEE.
- clips rows: the top N (diversity rule applied) + all marks. P2 has no Director, so S_final = S_pre.
  What the user set stays: a re-run updates a user-touched clip in place when a new window matches it
  (IoU ≥ 0.5) and keeps it, unranked, when none does. Only engine-only clips are replaced.
"""

from __future__ import annotations

import json
import math
from collections import Counter
from dataclasses import dataclass
from itertools import zip_longest
from typing import Any

import numpy as np

from .. import log
from .. import scoring as S
from ..util import atomic_write_json, json_safe, new_id, utc_now
from . import hear, see

_log = log.get("pick")
#: The "5min" in the profile knob pick.max_per_5min.
DIVERSITY_BLOCK_S = 300.0
#: A re-run window is "the same clip" as an earlier one at this time overlap (the KPI's IoU rule, docs/02 §5).
SAME_CLIP_IOU = 0.5
INACTIVE_KINDS = ("black", "frozen", "menu")
SCORES_FOR_MODE = {"both": ("funny", "skill"), "funny": ("funny",), "skill": ("skill",), "marked_only": ()}
FUNNY_ANCHORS = ("laugh", "scream", "contrast")


# --- data ---------------------------------------------------------------------------------
@dataclass
class Anchor:
    t: float
    kind: str        # laugh | scream | contrast | loud | action | hud | mark
    value: float     # signal value at the peak; a HUD event's weight; 1 for a mark
    pre: float
    post: float
    name: str = ""   # HUD event id or mark label
    side: str = ""   # HUD event's score: funny | skill

    @property
    def strength(self) -> float:
        return math.inf if self.kind == "mark" else self.value

    @property
    def is_funny(self) -> bool:
        """Funny evidence: a laugh / scream / contrast peak or a funny HUD event (mode "both" slots)."""
        return self.kind in FUNNY_ANCHORS or (self.kind == "hud" and self.side == "funny")

    def as_dict(self) -> dict[str, Any]:
        d = {"t": round(self.t, 3), "kind": self.kind, "value": round(self.value, 4)}
        if self.name:
            d["name"] = self.name
        if self.side:
            d["side"] = self.side
        return d


@dataclass
class Window:
    t0: float
    t1: float
    anchors: list[Anchor]

    @property
    def length(self) -> float:
        return self.t1 - self.t0

    @property
    def is_mark(self) -> bool:
        return any(a.kind == "mark" for a in self.anchors)

    def top(self) -> Anchor:
        """Strongest anchor (marks first), earliest on a tie: the clip's anchor_s."""
        return min(self.anchors, key=lambda a: (-a.strength, a.t))


@dataclass
class Signals:
    duration: float
    t: np.ndarray                 # YAMNet hop centres
    s: dict[str, np.ndarray]      # s_g(t) for laugh / scream / cheer / explosion / gunfire, + action(t)
    tM: np.ndarray                # primary track (game or mix): M, baseline B, loud(t)
    M: np.ndarray
    B: np.ndarray
    loud: np.ndarray
    loud_blocks: np.ndarray       # max (M − B) of every ACTIVE 10-s block (loud(W) is ranked among them)
    tC: np.ndarray                # contrast(t): MIC track only (empty without one — §20, measured on the mix)
    MC: np.ndarray                #   … and that track's M (the outburst moment = its max after t)
    contrast: np.ndarray
    tv: np.ndarray                # SEE keyframes: motion per frame
    motion: np.ndarray
    blocks: np.ndarray            # mean motion of every ACTIVE 10-s block
    events: list[dict[str, Any]]  # HUD events with the CURRENT profile's weight / score / window
    inactive: list[tuple[float, float]]
    marks: list[dict[str, Any]]


# --- intervals ------------------------------------------------------------------------------
def union(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
    out: list[list[float]] = []
    for a, b in sorted(intervals):
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return [(a, b) for a, b in out]


def overlap(merged: list[tuple[float, float]], t0: float, t1: float) -> float:
    """Seconds of [t0, t1] covered by `merged` (non-overlapping intervals)."""
    return sum(max(0.0, min(b, t1) - max(a, t0)) for a, b in merged)


def iou(a0: float, a1: float, b0: float, b1: float) -> float:
    inter = max(0.0, min(a1, b1) - max(a0, b0))
    uni = max(a1, b1) - min(a0, b0)
    return inter / uni if uni > 0 else 0.0


# --- signals --------------------------------------------------------------------------------
def audio_signals(a: dict[str, np.ndarray], prof) -> dict[str, np.ndarray]:
    """s_g(t) per group (§5 AUDIO GROUP SIGNAL) + action(t) = max(s_explosion, s_gunfire)."""
    sig = prof.tuning["signals"]
    t = np.asarray(a.get("t", np.zeros(0)), np.float64)
    out: dict[str, np.ndarray] = {}
    for g in ("laugh", "scream", "cheer", "explosion", "gunfire"):
        p = np.asarray(a.get(g, np.zeros(0)), np.float64)
        if p.size == 0 or p.size != t.size:
            out[g] = np.zeros(t.size)
            continue
        base = S.windowed_median(t, p, sig["base_audio_s"], step_s=sig["base_step_s"])
        a_g, d_g = prof["audio_norm"][g]
        out[g] = S.group_signal(p, base, a_g, d_g)
    out["action"] = np.maximum(out["explosion"], out["gunfire"])
    return out


def block_values(t: np.ndarray, x: np.ndarray, inactive: list[tuple[float, float]], duration: float,
                 block_s: float, max_inactive: float, reduce=np.mean) -> np.ndarray:
    """reduce(x) of each 10-s block that is not mostly inactive (> max_inactive black/frozen):
    mean motion for motion(W), max (M − B) for loud(W)."""
    out = []
    for k in range(int(math.ceil(duration / block_s))):
        b0, b1 = k * block_s, min(duration, (k + 1) * block_s)
        if b1 - b0 <= 0 or overlap(inactive, b0, b1) / (b1 - b0) > max_inactive:
            continue
        m = x[(t >= b0) & (t < b1)]
        m = m[np.isfinite(m)]
        if m.size:
            out.append(float(reduce(m)))
    return np.asarray(out, np.float64)


def build_signals(prof, duration: float, ha: dict[str, np.ndarray], sa: dict[str, np.ndarray],
                  event_rows: list[dict[str, Any]], seg_rows: list[dict[str, Any]],
                  mark_rows: list[dict[str, Any]]) -> Signals:
    sig = prof.tuning["signals"]
    pk = prof["pick"]
    s = audio_signals(ha, prof)
    tM = np.asarray(ha.get("tM", np.zeros(0)), np.float64)
    M = np.asarray(ha.get("M", np.zeros(0)), np.float64)
    if tM.size:
        B = S.windowed_median(tM, M, sig["base_loud_s"], step_s=sig["base_step_s"], ignore_below=sig["silent_lufs"])
        lo, span = sig["loud_db"]
        loud = np.nan_to_num(S.scale_db(M - B, lo, span), nan=0.0)
    else:
        B, loud = np.zeros(0), np.zeros(0)
    # contrast = calm → outburst of YOUR voice: mic track only. On the mix (VOD #1) it fired every
    # 12 s on game sounds and was 1.0 in 78 % of windows (docs/02 §20), so without a mic it cannot fire.
    if "M_mic" in ha and np.asarray(ha["M_mic"]).size:
        tC, MC = np.asarray(ha["tM_mic"], np.float64), np.asarray(ha["M_mic"], np.float64)
    else:
        tC, MC = np.zeros(0), np.zeros(0)
    lo_c, span_c = sig["contrast_db"]
    contrast = S.contrast_series(tC, MC, sig["contrast_before_s"], sig["contrast_after_s"], lo_c, span_c,
                                 sig["silent_lufs"])
    inactive = union([(float(r["t0_s"]), float(r["t1_s"])) for r in seg_rows if r["kind"] in INACTIVE_KINDS])
    tv = np.asarray(sa.get("t", np.zeros(0)), np.float64)
    mot = np.asarray(sa.get("motion", np.zeros(0)), np.float64)
    blocks = block_values(tv, mot, inactive, duration, sig["motion_block_s"], pk["max_inactive"])
    loud_blocks = block_values(tM, M - B, inactive, duration, sig["motion_block_s"], pk["max_inactive"],
                               np.max) if tM.size else np.zeros(0)
    by_id = {e["id"]: e for e in prof.get("events", [])}
    events = []
    for r in event_rows:
        ev = by_id.get(r["name"])
        if ev is None:      # the profile no longer has this event: ignore it
            continue
        events.append({"id": ev["id"], "t": float(r["t_s"]), "dur": float(r["dur_s"]), "weight": float(ev["weight"]),
                       "score": ev["score"], "window": ev["window"]})
    marks = [{"t": float(r["t_vod_s"]), "label": r.get("label") or ""} for r in mark_rows
             if r.get("t_vod_s") is not None and 0 <= float(r["t_vod_s"]) <= duration]
    return Signals(duration=duration, t=np.asarray(ha.get("t", np.zeros(0)), np.float64), s=s, tM=tM, M=M, B=B,
                   loud=loud, loud_blocks=loud_blocks, tC=tC, MC=MC, contrast=contrast, tv=tv, motion=mot,
                   blocks=blocks, events=events, inactive=inactive, marks=marks)


def can_fire(prof, sg: Signals, scanned_rois: set[str]) -> dict[str, set[str]]:
    """Signals that CAN fire for this profile + VOD (docs/02 §5); the rest are re-scaled away."""
    audio = sg.t.size > 0
    loud = sg.tM.size > 0
    ev = {k: any(e["weight"] > 0 and e["score"] == k and e["roi"] in scanned_rois and prof["rois"].get(e["roi"])
                 for e in prof.get("events", [])) for k in ("funny", "skill")}
    funny = {n for n, ok in (("laugh", audio), ("scream", audio), ("contrast", sg.tC.size > 0), ("loud", loud),
                             ("event", ev["funny"])) if ok}
    skill = {n for n, ok in (("kills", False),          # kill feed reader = P3
                             ("event", ev["skill"]), ("action", audio), ("loud", loud),
                             ("motion", sg.blocks.size > 0)) if ok}
    return {"funny": funny, "skill": skill}


# --- anchors + windows ------------------------------------------------------------------------
def find_anchors(sg: Signals, prof, weights: dict[str, dict[str, float]], mode: str) -> list[Anchor]:
    """Anchors of every signal the job's mode scores with weight > 0 (docs/02 §4.4 step 1) + all marks."""
    pk = prof["pick"]
    th, win, nms = pk["thresholds"], pk["window"], pk["nms_s"]
    use = {k: weights[k] for k in SCORES_FOR_MODE[mode]}
    funny, skill = use.get("funny", {}), use.get("skill", {})
    out: list[Anchor] = []

    def add(kind: str, t: np.ndarray, v: np.ndarray, thr: float) -> None:
        pre, post = win[kind]
        out.extend(Anchor(tt, kind, vv, pre, post) for tt, vv in S.peaks(t, v, thr, nms))

    if "laugh" in funny:
        add("laugh", sg.t, sg.s["laugh"], th["audio"])
    if "scream" in funny:
        add("scream", sg.t, sg.s["scream"], th["audio"])
    if "contrast" in funny:
        # contrast(t) looks AHEAD (after = max M over [t, t+3]), so its peak sits up to 3 s before the
        # outburst. The anchor moves to the loudest moment of that after-span: the outburst itself.
        pre, post = win["contrast"]
        a0, a1 = prof.tuning["signals"]["contrast_after_s"]
        for tt, vv in S.peaks(sg.tC, sg.contrast, th["contrast"], nms):
            m = np.flatnonzero((sg.tC >= tt + a0) & (sg.tC <= tt + a1))
            t_out = float(sg.tC[m[np.argmax(sg.MC[m])]]) if m.size else tt
            out.append(Anchor(t_out, "contrast", vv, pre, post))
    if "loud" in funny or "loud" in skill:
        add("loud", sg.tM, sg.loud, th["loud"])
    if "action" in skill:
        add("action", sg.t, sg.s["action"], th["action"])
    for e in sg.events:
        if e["weight"] > 0 and "event" in use.get(e["score"], {}):
            out.append(Anchor(e["t"], "hud", e["weight"], e["window"][0], e["window"][1], e["id"], e["score"]))
    pre, post = win["mark"]
    out.extend(Anchor(m["t"], "mark", 1.0, pre, post, m["label"]) for m in sg.marks)
    return out


def merge(ws: list[Window], gap_s: float) -> list[Window]:
    """Windows that overlap or sit < gap_s apart become one."""
    out: list[Window] = []
    for w in sorted(ws, key=lambda w: (w.t0, w.t1)):
        if out and w.t0 - out[-1].t1 < gap_s:
            out[-1].t1 = max(out[-1].t1, w.t1)
            out[-1].anchors.extend(w.anchors)
        else:
            out.append(Window(w.t0, w.t1, list(w.anchors)))
    return out


def split_long(w: Window, max_len: float) -> list[Window]:
    """A window longer than max_len is cut halfway between its two highest anchors (recursively)."""
    if w.length <= max_len + 1e-9:
        return [w]
    order = sorted(w.anchors, key=lambda a: (-a.strength, a.t))
    a = order[0]
    b = next((x for x in order[1:] if abs(x.t - a.t) > 1e-6), None)
    if b is None:   # one anchor time only: keep its own window, lead-in trimmed to max_len
        t1 = min(w.t1, a.t + a.post)
        t0 = max(w.t0, a.t - a.pre, t1 - max_len)
        if t0 > a.t:
            t0, t1 = a.t, min(w.t1, a.t + max_len)
        return [Window(t0, t1, w.anchors)]
    cut = (a.t + b.t) / 2
    left = Window(w.t0, cut, [x for x in w.anchors if x.t <= cut])
    right = Window(cut, w.t1, [x for x in w.anchors if x.t > cut])
    return split_long(left, max_len) + split_long(right, max_len)


def widen(w: Window, min_len: float, duration: float) -> Window:
    """A window shorter than min_len grows evenly on both sides (inside the VOD)."""
    need = min_len - w.length
    if need <= 0:
        return w
    t0, t1 = w.t0 - need / 2, w.t1 + need / 2
    if t0 < 0:
        t0, t1 = 0.0, min(duration, t1 - t0)
    if t1 > duration:
        t0, t1 = max(0.0, t0 - (t1 - duration)), duration
    return Window(t0, t1, w.anchors)


def settle(ws: list[Window], max_len: float) -> list[Window]:
    """No two windows share a second: widened neighbours that overlap merge when the result still fits
    max_len, otherwise they meet halfway through the overlap. (VOD #1 before this rule: 56 of 130
    neighbours overlapped, so one moment could be picked twice — docs/02 §20.)"""
    out: list[Window] = []
    for w in sorted(ws, key=lambda w: (w.t0, w.t1)):
        w = Window(w.t0, w.t1, list(w.anchors))
        prev = out[-1] if out else None
        if prev is None or w.t0 >= prev.t1 - 1e-9:
            out.append(w)
        elif max(prev.t1, w.t1) - prev.t0 <= max_len + 1e-9:
            prev.t1 = max(prev.t1, w.t1)
            prev.anchors.extend(w.anchors)
        else:
            cut = (w.t0 + min(prev.t1, w.t1)) / 2
            pool = sorted(prev.anchors + w.anchors, key=lambda a: a.t)
            prev.t1, w.t0 = cut, cut
            prev.anchors = [a for a in pool if a.t <= cut] or pool[:1]
            w.anchors = [a for a in pool if a.t > cut] or pool[-1:]
            out.append(w)
    return out


def make_windows(anchors: list[Anchor], prof, duration: float) -> list[Window]:
    pk = prof["pick"]
    ws = [Window(max(0.0, a.t - a.pre), min(duration, a.t + a.post), [a]) for a in anchors]
    ws = merge(ws, pk["merge_gap_s"])
    ws = [p for w in ws for p in split_long(w, pk["max_len_s"])]
    return settle([widen(w, pk["min_len_s"], duration) for w in ws], pk["max_len_s"])


# --- scoring ----------------------------------------------------------------------------------
def window_signals(w: Window, sg: Signals, prof) -> dict[str, float]:
    """Every §5 signal over one window (both scores' inputs, so the weight search can re-score)."""
    sig = prof.tuning["signals"]
    k = int(sig["top_k"])
    m = (sg.t >= w.t0) & (sg.t <= w.t1)
    out = {g: S.top_k_mean(sg.s[g][m], k) for g in ("laugh", "scream", "cheer", "action")}
    excess = S.loud_excess(sg.tM, sg.M, sg.B, w.t0, w.t1) if sg.tM.size else math.nan
    out["loud"] = S.loud_rank(sg.loud_blocks, excess, sig["loud_db"][0])
    out["loud_db"] = 0.0 if math.isnan(excess) else excess          # kept for the weight search
    mc = (sg.tC >= w.t0) & (sg.tC <= w.t1)
    out["contrast"] = float(sg.contrast[mc].max()) if mc.any() else 0.0
    mv = sg.motion[(sg.tv >= w.t0) & (sg.tv <= w.t1)]
    mv = mv[np.isfinite(mv)]
    out["motion"] = S.block_rank(sg.blocks, float(mv.mean())) if mv.size else 0.0
    for key, kind in (("event_f", "funny"), ("event_s", "skill")):
        out[key] = max((e["weight"] for e in sg.events
                        if e["score"] == kind and e["t"] <= w.t1 and e["t"] + e["dur"] >= w.t0), default=0.0)
    out["kills"] = 0.0      # P3: kill feed
    return {k2: round(float(v), 4) for k2, v in out.items()}


def funny_view(w: Window, sg: Signals, prof, weights: dict[str, dict[str, float]]) -> dict[str, Any] | None:
    """The funny part of a window: the union of its funny anchors' own spans (a laugh: 10 s before,
    5 s after), at least min_len, inside the window, with its own signals and S_funny. A funny slot
    clips this span, not the whole window (VOD #1: a laugh had merged into a 59-s fight window)."""
    fun = [a for a in w.anchors if a.is_funny]
    if not fun:
        return None
    t0 = max(w.t0, min(a.t - a.pre for a in fun))
    t1 = min(w.t1, max(a.t + a.post for a in fun))
    v = widen(Window(t0, t1, fun), prof["pick"]["min_len_s"], sg.duration)
    if v.t0 < w.t0:
        v = Window(w.t0, min(w.t1, w.t0 + v.length), fun)
    if v.t1 > w.t1:
        v = Window(max(w.t0, w.t1 - v.length), w.t1, fun)
    sig = window_signals(v, sg, prof)
    top = v.top()
    return {"t0": round(v.t0, 3), "t1": round(v.t1, 3), "anchor_s": round(min(max(top.t, v.t0), v.t1), 3),
            "signals": sig, "s_funny": round(S.weighted(weights["funny"], {**sig, "event": sig["event_f"]}), 4)}


def clip_of(c: dict[str, Any], kind: str) -> dict[str, Any]:
    """What a chosen window exports: its funny view for a funny clip, else the whole window."""
    view = c.get("funny_view") if kind == "funny" else None
    return view or {"t0": c["t0"], "t1": c.get("t1", c["t0"]), "anchor_s": c["anchor_s"],
                    "signals": c.get("signals", {})}


def score(sig: dict[str, float], weights: dict[str, dict[str, float]], mode: str, is_mark: bool,
          mark_floor: float) -> tuple[float, float, float, str]:
    """(S_funny, S_skill, S_pre, kind) for one window (docs/02 §5 SCORES)."""
    s_funny = S.weighted(weights["funny"], {**sig, "event": sig["event_f"]})
    s_skill = S.weighted(weights["skill"], {**sig, "event": sig["event_s"]})
    if mode == "funny":
        s_pre, kind = s_funny, "funny"
    elif mode == "skill":
        s_pre, kind = s_skill, "skill"
    else:
        s_pre, kind = S.pre_score(s_funny, s_skill)
    if is_mark:
        s_pre, kind = S.mark_score(s_pre, mark_floor), "mark"
    return s_funny, s_skill, s_pre, kind


def select(cands: list[dict[str, Any]], n: int, max_per_block: int,
           funny_share: float | None = None) -> list[dict[str, Any]]:
    """Top n with at most max_per_block clips per 5-min block (marks exempt) + ALL marks.

    funny_share None (modes funny / skill): one list by S_pre.
    funny_share set (mode "both"): S_funny and S_skill are not on one scale (VOD #1: max() gave
    10 skill / 0 funny), so the slots are split. ⌈share × n⌉ go to windows with funny evidence, by
    S_funny; the rest to every other window, by S_skill; a short funny list gives its slots to skill.
    A chosen clip's kind / S_pre = its slot's; a funny clip exports its funny view (funny_view), so
    its rank uses that view's S_funny. Ranks: marks, then funny 1, skill 1, funny 2, …"""
    marks = sorted((c for c in cands if c["kind"] == "mark"), key=lambda c: (-c["s_pre"], c["t0"]))
    rest = [c for c in cands if c["kind"] != "mark"]
    per: Counter[int] = Counter()
    taken: set[int] = set()

    def take(pool: list[dict[str, Any]], score_of, limit: int, kind: str | None) -> list[dict[str, Any]]:
        got: list[dict[str, Any]] = []
        for c in sorted(pool, key=lambda c: (-score_of(c), c["t0"])):
            if len(got) >= limit:
                break
            if id(c) in taken:
                continue
            clip = clip_of(c, kind or c["kind"])
            blk = int(clip["anchor_s"] // DIVERSITY_BLOCK_S)
            if per[blk] >= max_per_block:
                c["skipped"] = "diversity"
                continue
            per[blk] += 1
            taken.add(id(c))
            c.pop("skipped", None)
            c["clip"] = clip
            if kind:
                c["kind"], c["s_pre"] = kind, score_of(c)
            got.append(c)
        return got

    if funny_share is None:
        lists = [take(rest, lambda c: c["s_pre"], n, None)]
    else:
        pool = [c for c in rest if c.get("funny_evidence")]
        funny = take(pool, lambda c: (c.get("funny_view") or c)["s_funny"],
                     S.funny_slots(n, funny_share, len(pool)), "funny")
        lists = [funny, take(rest, lambda c: c["s_skill"], n - len(funny), "skill")]
    for c in marks:
        c["clip"] = clip_of(c, "mark")          # the clip = the window ([25 s, 5 s] around YOUR mark)
    chosen = marks + [c for group in zip_longest(*lists) for c in group if c is not None]
    for r, c in enumerate(chosen, 1):
        c["rank"] = r
    return chosen


def pick(prof, mode: str, sg: Signals, scanned_rois: set[str]) -> dict[str, Any]:
    """The whole stage minus I/O: returns the pick.json body (windows carry `rank` when selected)."""
    pk = prof["pick"]
    tun = prof.tuning
    fire = can_fire(prof, sg, scanned_rois)
    weights = {k: S.rescale(prof["weights"][k], fire[k]) for k in ("funny", "skill")}
    anchors = find_anchors(sg, prof, weights, mode)
    windows = make_windows(anchors, prof, sg.duration)
    rows: list[dict[str, Any]] = []
    for w in windows:
        sig = window_signals(w, sg, prof)
        s_funny, s_skill, s_pre, kind = score(sig, weights, mode, w.is_mark, tun["mark_floor"])
        inactive = overlap(sg.inactive, w.t0, w.t1) / w.length if w.length > 0 else 1.0
        dropped = "inactive" if inactive > pk["max_inactive"] and not w.is_mark else None
        rows.append({"t0": round(w.t0, 3), "t1": round(w.t1, 3),
                     "anchor_s": round(min(max(w.top().t, w.t0), w.t1), 3),
                     "anchors": [a.as_dict() for a in sorted(w.anchors, key=lambda a: a.t)],
                     "funny_evidence": any(a.is_funny for a in w.anchors),
                     "signals": sig, "inactive": round(inactive, 4), "s_funny": round(s_funny, 4),
                     "s_skill": round(s_skill, 4), "s_pre": round(s_pre, 4), "kind": kind, "dropped": dropped})
        view = funny_view(w, sg, prof, weights) if mode in ("both", "funny") and not w.is_mark else None
        if view:
            rows[-1]["funny_view"] = view
            if mode == "funny":
                rows[-1]["s_pre"] = view["s_funny"]
    n = S.top_n(sg.duration / 3600.0, pk["top_n_per_hour"], int(pk["top_n_min"]), int(pk["top_n_max"]))
    select([r for r in rows if not r["dropped"]], n, int(pk["max_per_5min"]),
           pk["both_funny_share"] if mode == "both" else None)
    return {"mode": mode, "duration_s": sg.duration, "top_n": n, "can_fire": {k: sorted(v) for k, v in fire.items()},
            "weights": {k: {s: round(v, 4) for s, v in w.items()} for k, w in weights.items()},
            "anchors": dict(Counter(a.kind for a in anchors)), "windows": rows}


# --- stage ----------------------------------------------------------------------------------
def run(ctx) -> str:
    prof = ctx.profile
    duration = float(ctx.vod["duration_s"])
    ha, _ = hear.load(ctx.cache) if (ctx.cache / "hear.npz").exists() else ({}, {})
    sa, smeta = see.load(ctx.cache) if (ctx.cache / "see.npz").exists() else ({}, {})
    q = ctx.store.all
    sg = build_signals(prof, duration, ha, sa,
                       q("SELECT t_s, dur_s, name FROM events WHERE job_id=? AND kind='hud'", (ctx.job_id,)),
                       q("SELECT t0_s, t1_s, kind FROM segments WHERE job_id=?", (ctx.job_id,)),
                       q("SELECT t_vod_s, label FROM marks WHERE vod_id=?", (ctx.vod["id"],)))
    ctx.progress(50)
    body = pick(prof, ctx.job["mode"], sg, set(smeta.get("rois", {})))
    chosen = sorted((w for w in body["windows"] if "rank" in w), key=lambda w: w["rank"])
    _store(ctx, chosen, body["weights"])
    atomic_write_json(ctx.cache / f"pick_{ctx.job_id}.json", body)
    _log.info("PICK: %d anchors → %d windows (%d dropped inactive) → %d clips (top N %d)",
              sum(body["anchors"].values()), len(body["windows"]),
              sum(1 for w in body["windows"] if w["dropped"]), len(chosen), body["top_n"])
    return f"pick_{ctx.job_id}.json"


def _store(ctx, chosen: list[dict[str, Any]], weights: dict[str, dict[str, float]]) -> None:
    now = utc_now()
    tun = ctx.profile.tuning
    with ctx.store.tx() as c:
        old = [dict(r) for r in c.execute("SELECT * FROM clips WHERE job_id=?", (ctx.job_id,)).fetchall()]
        c.execute("DELETE FROM clips WHERE job_id=? AND updated_by='engine'", (ctx.job_id,))
        user = [o for o in old if o["updated_by"] == "user"]
        c.execute("UPDATE clips SET rank=NULL, updated_at=? WHERE job_id=?", (now, ctx.job_id))
        for w in chosen:
            clip = w.get("clip") or clip_of(w, w["kind"])
            s_final = S.director_final(w["s_pre"], None, 0.0, w["kind"] == "mark", tun["director"]["keep_base"],
                                       tun["director"]["keep_gain"], tun["director"]["drop_factor"], tun["mark_floor"])
            anchors = [a for a in w["anchors"] if clip["t0"] - 1e-6 <= a["t"] <= clip["t1"] + 1e-6] or w["anchors"]
            sig = {"signals": clip["signals"], "anchors": anchors, "weights": weights,
                   "inactive": w["inactive"], "window": [w["t0"], w["t1"]],
                   "pick_span": [clip["t0"], clip["t1"]]}  # SNAP always starts from here (re-runs stay the same)
            vals = (w["rank"], w["kind"], clip["anchor_s"], clip["t0"], clip["t1"], w["s_funny"], w["s_skill"],
                    w["s_pre"], round(s_final, 4), json.dumps(json_safe(sig), ensure_ascii=False), now)
            best = max(user, key=lambda o: iou(o["in_s"], o["out_s"], clip["t0"], clip["t1"]), default=None)
            if best is not None and iou(best["in_s"], best["out_s"], clip["t0"], clip["t1"]) >= SAME_CLIP_IOU:
                user.remove(best)
                c.execute("UPDATE clips SET rank=?, kind=?, anchor_s=?, in_s=?, out_s=?, s_funny=?, s_skill=?, "
                          "s_pre=?, s_final=?, signals_json=?, updated_at=? WHERE id=?", (*vals, best["id"]))
            else:
                c.execute("INSERT INTO clips (id, job_id, rank, kind, anchor_s, in_s, out_s, s_funny, s_skill, s_pre, "
                          "s_final, signals_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                          (new_id("c_"), ctx.job_id, *vals[:-1], now, now))
