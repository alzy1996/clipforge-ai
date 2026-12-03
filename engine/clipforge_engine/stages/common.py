"""Helpers shared by the clip stages after PICK (WORDS, SNAP, PREVIEW, RENDER)."""

from __future__ import annotations

import json
import math
from typing import Any

from . import hear


def ranked_clips(ctx) -> list[dict[str, Any]]:
    """The job's ranked clips, best first; `options.top` keeps only the best N (CLI --top)."""
    rows = ctx.store.all("SELECT * FROM clips WHERE job_id=? AND rank IS NOT NULL ORDER BY rank", (ctx.job_id,))
    top = ctx.options.get("top")
    return rows[:int(top)] if top else rows


def signals(row: dict[str, Any]) -> dict[str, Any]:
    return json.loads(row["signals_json"] or "{}")


def pick_span(row: dict[str, Any]) -> tuple[float, float]:
    """PICK's in/out. SNAP always starts from it, so a re-run gives the same cut."""
    span = signals(row).get("pick_span")
    return (float(span[0]), float(span[1])) if span else (float(row["in_s"]), float(row["out_s"]))


def user_span(row: dict[str, Any]) -> tuple[float, float] | None:
    if row.get("user_in_s") is None or row.get("user_out_s") is None:
        return None
    return float(row["user_in_s"]), float(row["user_out_s"])


def final_span(row: dict[str, Any]) -> tuple[float, float]:
    """What gets exported: the user's trim when set (never re-snapped), else in/out."""
    return user_span(row) or (float(row["in_s"]), float(row["out_s"]))


def voice_track(ctx) -> dict[str, Any] | None:
    """The track words are heard on: the mic when there is one, else the mix / game track."""
    return hear.pick_tracks(ctx.tracks, ctx.vod["mic_track"])[1]


def fps(ctx) -> float:
    num, den = ctx.vod.get("fps_num"), ctx.vod.get("fps_den")
    return float(num) / float(den) if num and den else 30.0


def frame_align(t: float, rate: float) -> float:
    """Nearest frame boundary k / rate (docs/02 §4.7)."""
    return round(round(t * rate) / rate, 6)


def floor_frame(t: float, rate: float) -> float:
    return round(math.floor(t * rate + 1e-6) / rate, 6)
