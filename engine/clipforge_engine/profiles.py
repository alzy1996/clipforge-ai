"""Game profiles (`clipforge.profile/1`, docs/02 §10): load, `extends`, validate, match.

- One JSON file per game in engine/profiles/. A profile `extends` another by deep merge:
  objects merge key by key; arrays and plain values replace.
- Every weight, threshold, ROI and clip window lives here — never in code.
- Candidate events (weight 0, verified false) are detected and logged but are not anchors
  and do not count for the weight re-scaling rule (docs/02 §5).
"""

from __future__ import annotations

import copy
import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import log
from .errors import EngineError

SCHEMA = "clipforge.profile/1"
FUNNY_SIGNALS = ("laugh", "scream", "contrast", "loud", "event")
SKILL_SIGNALS = ("kills", "event", "action", "loud", "motion")
AUDIO_GROUPS = ("laugh", "scream", "cheer", "explosion", "gunfire", "speech")
STATUSES = ("default", "draft", "verified")
_log = log.get("profiles")


def deep_merge(base: Any, over: Any) -> Any:
    """Objects merge key by key; arrays and plain values replace (docs/02 §10)."""
    if isinstance(base, dict) and isinstance(over, dict):
        out = copy.deepcopy(base)
        for k, v in over.items():
            out[k] = deep_merge(out[k], v) if k in out else copy.deepcopy(v)
        return out
    return copy.deepcopy(over)


def _num(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _pair(x: Any, lo: float = 0.0) -> bool:
    return isinstance(x, list) and len(x) == 2 and all(_num(v) and v >= lo for v in x)


def _regex_ok(p: Any) -> bool:
    if not isinstance(p, str) or not p:
        return False
    try:
        re.compile(p)
        return True
    except re.error:
        return False


def validate(p: dict[str, Any]) -> list[str]:
    """Return a list of problems (empty = valid). Runs on the merged profile."""
    errs: list[str] = []
    if p.get("schema") != SCHEMA:
        errs.append(f"schema must be {SCHEMA!r}")
    if not isinstance(p.get("id"), str) or not re.fullmatch(r"[a-z0-9_]+", p.get("id") or ""):
        errs.append("id must be lowercase letters, digits, underscore")
    if not isinstance(p.get("version"), int) or isinstance(p.get("version"), bool) or p["version"] < 0:
        errs.append("version must be an integer ≥ 0")
    if not isinstance(p.get("title"), str) or not p.get("title"):
        errs.append("title missing")
    if p.get("status") not in STATUSES:
        errs.append(f"status must be one of {STATUSES}")
    match = p.get("match", {})
    if not isinstance(match, dict) or not isinstance(match.get("filename", []), list) \
            or not all(_regex_ok(x) for x in match.get("filename", [])):
        errs.append("match.filename must be a list of valid regexes")

    rois = p.get("rois", {})
    if not isinstance(rois, dict):
        errs.append("rois must be an object")
        rois = {}
    for name, r in rois.items():
        if r is None:
            continue
        if not (isinstance(r, list) and len(r) == 4 and all(_num(v) for v in r)):
            errs.append(f"roi {name}: must be null or [x, y, w, h]")
            continue
        x, y, w, h = r
        if not (0 <= x < 1 and 0 <= y < 1 and 0 < w <= 1 and 0 < h <= 1 and x + w <= 1 + 1e-9 and y + h <= 1 + 1e-9):
            errs.append(f"roi {name}: fractions must stay inside the frame")

    seen = set()
    for i, ev in enumerate(p.get("events", [])):
        where = f"events[{i}]"
        if not isinstance(ev, dict):
            errs.append(f"{where}: must be an object")
            continue
        eid = ev.get("id")
        if not isinstance(eid, str) or not eid:
            errs.append(f"{where}: id missing")
        elif eid in seen:
            errs.append(f"{where}: duplicate id {eid!r}")
        seen.add(eid)
        if ev.get("roi") not in rois:
            errs.append(f"{where} ({eid}): roi {ev.get('roi')!r} is not defined in rois")
        if not _regex_ok(ev.get("pattern")):
            errs.append(f"{where} ({eid}): pattern is not a valid regex")
        if ev.get("score") not in ("skill", "funny"):
            errs.append(f"{where} ({eid}): score must be 'skill' or 'funny'")
        if not (_num(ev.get("weight")) and 0 <= ev["weight"] <= 1):
            errs.append(f"{where} ({eid}): weight must be 0–1")
        if not _pair(ev.get("window")):
            errs.append(f"{where} ({eid}): window must be [pre_s, post_s] ≥ 0")
        if not isinstance(ev.get("verified"), bool):
            errs.append(f"{where} ({eid}): verified must be true/false")
        if "exclude" in ev and not _regex_ok(ev.get("exclude")):
            errs.append(f"{where} ({eid}): exclude is not a valid regex")

    weights = p.get("weights", {})
    for kind, allowed in (("funny", FUNNY_SIGNALS), ("skill", SKILL_SIGNALS)):
        w = weights.get(kind) if isinstance(weights, dict) else None
        if not isinstance(w, dict):
            errs.append(f"weights.{kind} missing")
            continue
        bad = [k for k in w if k not in allowed]
        if bad:
            errs.append(f"weights.{kind}: unknown signals {bad}")
        if not all(_num(v) and v >= 0 for v in w.values()):
            errs.append(f"weights.{kind}: values must be numbers ≥ 0")
        elif abs(sum(w.values()) - 1.0) > 1e-6:
            errs.append(f"weights.{kind}: must sum to 1.0 (got {sum(w.values()):.4f})")

    groups = p.get("audio_groups", {})
    if not isinstance(groups, dict) or set(groups) != set(AUDIO_GROUPS) \
            or not all(isinstance(v, list) and v and all(isinstance(c, str) for c in v) for v in groups.values()):
        errs.append(f"audio_groups must map exactly {AUDIO_GROUPS} to lists of YAMNet class names")
    norm = p.get("audio_norm", {})
    for g in ("laugh", "scream", "cheer", "explosion", "gunfire"):
        v = norm.get(g) if isinstance(norm, dict) else None
        if not (isinstance(v, list) and len(v) == 2 and all(_num(x) for x in v) and v[1] > 0):
            errs.append(f"audio_norm.{g} must be [a_g, d_g] with d_g > 0")

    pick = p.get("pick", {})
    for k in ("nms_s", "max_inactive", "top_n_per_hour", "top_n_min", "top_n_max",
              "merge_gap_s", "min_len_s", "max_len_s", "max_per_5min"):
        if not _num(pick.get(k)):
            errs.append(f"pick.{k} must be a number")
    for k in ("audio", "action", "contrast", "loud"):
        if not _num(pick.get("thresholds", {}).get(k)):
            errs.append(f"pick.thresholds.{k} must be a number")
    for k in ("laugh", "scream", "contrast", "loud", "action", "kill", "mark"):
        if not _pair(pick.get("window", {}).get(k)):
            errs.append(f"pick.window.{k} must be [pre_s, post_s]")
    if _num(pick.get("min_len_s")) and _num(pick.get("max_len_s")) and pick["min_len_s"] >= pick["max_len_s"]:
        errs.append("pick.min_len_s must be < pick.max_len_s")
    if not (_num(pick.get("both_funny_share")) and 0 <= pick["both_funny_share"] <= 1):
        errs.append("pick.both_funny_share must be a number 0–1")

    t = p.get("tuning", {})
    need = {
        "": ("analysis_lufs", "analysis_gain_max_db", "mark_floor"),
        "signals": ("base_audio_s", "base_loud_s", "base_step_s", "top_k", "silent_lufs", "motion_block_s"),
        "inactive": ("black_luma", "black_std", "frozen_motion", "frozen_s"),
        "see": ("keyframe_max_gap_s",),
        "ocr": ("edge_min", "text_on_default", "refresh_s", "ref_height", "max_calls_per_3h", "event_merge_s",
                "det_min_side"),
        "snap": ("silence_min_s", "out_after_word_s", "laugh_end", "laugh_end_hold_s",
                 "laugh_max_extend_s", "out_search_s"),
        "words": ("speech_skip",),
        "director": ("keep_base", "keep_gain", "drop_factor"),
    }
    for sec, keys in need.items():
        blk = t if sec == "" else t.get(sec, {})
        for k in keys:
            if not _num(blk.get(k) if isinstance(blk, dict) else None):
                errs.append(f"tuning.{sec + '.' if sec else ''}{k} must be a number")
    text_on = t.get("ocr", {}).get("text_on", {}) if isinstance(t.get("ocr"), dict) else None
    if not isinstance(text_on, dict) or not all(_num(v) and 0 < v < 1 for v in text_on.values()):
        errs.append("tuning.ocr.text_on must map ROI names to shares between 0 and 1")
    elif any(k not in rois for k in text_on):
        errs.append(f"tuning.ocr.text_on: unknown ROIs {sorted(k for k in text_on if k not in rois)}")
    for sec, k in (("signals", "loud_db"), ("signals", "contrast_db"), ("snap", "in_search_s"),
                   ("words", "pad_s")):
        v = t.get(sec, {}).get(k)
        if not (isinstance(v, list) and len(v) == 2 and all(_num(x) for x in v)):
            errs.append(f"tuning.{sec}.{k} must be a pair of numbers")
    for sec, k in (("signals", "contrast_before_s"), ("signals", "contrast_after_s")):
        v = t.get(sec, {}).get(k)
        if not (isinstance(v, list) and len(v) == 2 and all(_num(x) for x in v) and v[0] < v[1]):
            errs.append(f"tuning.{sec}.{k} must be [start, end] with start < end")

    vert = p.get("vertical", {})
    if not (_num(vert.get("crop_x")) and 0 <= vert["crop_x"] <= 1):
        errs.append("vertical.crop_x must be 0–1")
    cy = vert.get("caption_y", {})
    if not isinstance(cy, dict) or not all(_num(v) and 0 <= v <= 1 for v in cy.values()):
        errs.append("vertical.caption_y values must be 0–1")
    return errs


@dataclass(frozen=True)
class Profile:
    data: dict[str, Any]

    @property
    def id(self) -> str:
        return self.data["id"]

    @property
    def version(self) -> int:
        return self.data["version"]

    def __getitem__(self, k: str) -> Any:
        return self.data[k]

    def get(self, k: str, default: Any = None) -> Any:
        return self.data.get(k, default)

    @property
    def tuning(self) -> dict[str, Any]:
        return self.data["tuning"]

    def active_events(self) -> list[dict[str, Any]]:
        """Events that can be detected: their ROI is measured (not null)."""
        rois = self.data.get("rois", {})
        return [e for e in self.data.get("events", []) if rois.get(e["roi"]) is not None]


class Registry:
    """All profiles in a folder, merged and validated at load."""

    def __init__(self, folder: Path) -> None:
        self.folder = Path(folder)
        raw: dict[str, dict[str, Any]] = {}
        for f in sorted(self.folder.glob("*.json")):
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as e:
                raise EngineError("PROFILE_INVALID", {"profile": f.stem}, detail=str(e)) from e
            if d.get("id") != f.stem:
                raise EngineError("PROFILE_INVALID", {"profile": f.stem}, detail="id must equal the file name")
            raw[f.stem] = d
        if "generic" not in raw:
            raise EngineError("PROFILE_INVALID", {"profile": "generic"}, detail="generic.json missing")
        self._profiles: dict[str, Profile] = {}
        for pid in raw:
            merged = self._resolve(pid, raw, ())
            problems = validate(merged)
            if problems:
                raise EngineError("PROFILE_INVALID", {"profile": pid}, detail="; ".join(problems))
            self._profiles[pid] = Profile(merged)

    def _resolve(self, pid: str, raw: dict[str, dict[str, Any]], chain: tuple[str, ...]) -> dict[str, Any]:
        if pid in chain:
            raise EngineError("PROFILE_INVALID", {"profile": pid}, detail=f"extends cycle {chain + (pid,)}")
        if pid not in raw:
            raise EngineError("PROFILE_INVALID", {"profile": pid}, detail="extends an unknown profile")
        d = raw[pid]
        parent = d.get("extends")
        if not parent:
            return copy.deepcopy(d)
        base = self._resolve(parent, raw, chain + (pid,))
        own = {k: v for k, v in d.items() if k != "extends"}
        merged = deep_merge(base, own)
        merged["extends"] = parent
        return merged

    def get(self, pid: str) -> Profile:
        if pid not in self._profiles:
            raise EngineError("NOT_FOUND", {"what": "profile", "id": pid})
        return self._profiles[pid]

    def ids(self) -> list[str]:
        return sorted(self._profiles)

    def match(self, path: str | Path) -> dict[str, Any]:
        """Game from the file name, then the folder names (docs/02 §4.1).

        Returns {"id", "source", "confidence"}; id None when nothing matched.
        """
        p = Path(path)
        for source, texts in (("filename", [p.stem]), ("folder", [x.name for x in p.parents if x.name][:3])):
            for pid, prof in self._profiles.items():
                for rx in prof.get("match", {}).get("filename", []):
                    if any(re.search(rx, t) for t in texts):
                        return {"id": pid, "source": source, "confidence": 1.0}
        return {"id": None, "source": None, "confidence": 0.0}
