"""Export batches (docs/02 §7.1 `export.start`): render the clips Sam kept, on the heavy lane.

A batch = clip ids × formats with one layout into one folder. It reuses RENDER's per-file code
(same encode, loudness method and QC, docs/02 §12) and reports each file as it lands:
`export.progress` before a file, `export.file` after it (path + QC, or the error), `export.done` at
the end, `export.failed` when the whole batch stops (cancel, recording moved, disk full …).
"""

from __future__ import annotations

from collections import OrderedDict
from pathlib import Path
from typing import TYPE_CHECKING, Any

from . import encoders, hardware, jobs, log
from .errors import Cancelled, EngineError
from .procs import CancelToken
from .stages import common, render

if TYPE_CHECKING:
    from .core import Core

_log = log.get("exporter")
#: Disk estimate per file = duration × (video + audio bitrate) × this margin, plus a fixed reserve.
SIZE_MARGIN = 1.15


def estimate_mb(ctx, rows: list[dict[str, Any]], formats: list[str]) -> int:
    """Rough output size in MB for `rows` × `formats` (bitrate table of the profile)."""
    rcfg = ctx.profile.tuning["render"]
    rate = common.fps(ctx)
    w, h = int(ctx.vod["width"] or 1920), int(ctx.vod["height"] or 1080)
    v = rcfg["vertical"]
    total_bits = 0.0
    for r in rows:
        t_in, t_out = common.final_span(r)
        for fmt in formats:
            ow, oh = (w, h) if fmt == "16x9" else (int(v["w"]), int(v["h"]))
            bps = encoders.bitrate_bps(ow, oh, rate, rcfg["bitrate_mbps"]) * float(rcfg["maxrate_x"])
            total_bits += (t_out - t_in) * (bps + int(rcfg["audio"]["aac_kbps"]) * 1000)
    return int(total_bits / 8 / (1024 * 1024) * SIZE_MARGIN) + 1


def run_batch(core: "Core", batch: dict[str, Any], token: CancelToken) -> None:
    """Run one batch to the end. Never raises: the outcome goes out as events."""
    emit = core.emit
    bid = batch["batch_id"]
    formats: list[str] = batch["formats"]
    layout: str = batch["layout"]
    out_dir = Path(batch["out_dir"])
    batch["status"] = "running"
    state = {"done": 0, "ok": 0, "failed": 0}
    try:
        token.check()  # cancelled while it was leaving the queue
        rows = core.clip_rows(batch["clip_ids"])
        total = max(1, len(rows) * len(formats))
        groups: "OrderedDict[str, list[dict[str, Any]]]" = OrderedDict()
        for r in rows:
            groups.setdefault(r["job_id"], []).append(r)
        ctxs = []
        need = 0
        for job_id, rs in groups.items():
            ctx = core.job_ctx(job_id, token)
            ctx.options = {**ctx.options, "layout": layout, "out_dir": str(out_dir)}
            ctx.stage = "export"
            ctxs.append((ctx, rs))
            need += estimate_mb(ctx, rs, formats)
        hardware.check_disk(out_dir, need)

        def on_start(r: dict[str, Any], fmt: str) -> None:
            emit("export.progress", {"batch_id": bid, "clip_id": r["id"], "format": fmt,
                                     "files_done": state["done"], "files_total": total,
                                     "overall_pct": round(100.0 * state["done"] / total, 1)})

        def on_file(r: dict[str, Any], fmt: str, res: dict[str, Any]) -> None:
            state["done"] += 1
            q = res.get("qc") or {}
            passed = bool(res["error"] is None and q.get("pass"))
            state["ok" if passed else "failed"] += 1
            ev: dict[str, Any] = {"batch_id": bid, "clip_id": r["id"], "format": fmt, "path": res["path"],
                                  "lufs": q.get("lufs"), "true_peak_db": q.get("true_peak_db"), "qc_pass": passed,
                                  "target_lufs": q.get("target_lufs"), "tp_max_db": q.get("tp_max_db"),
                                  "captions": res["captions"]}
            if res["error"] is not None:
                ev["error"] = res["error"]
            emit("export.file", ev)

        for ctx, rs in ctxs:
            try:
                render.render_rows(ctx, rs, formats, layout, out_dir, on_start=on_start, on_file=on_file)
            finally:
                jobs._clean_tmp(ctx)
        batch["status"] = "done"
        emit("export.done", {"batch_id": bid, "out_dir": str(out_dir), "files_ok": state["ok"],
                             "files_failed": state["failed"]})
        _log.info("export %s done: %d ok, %d failed → %s", bid, state["ok"], state["failed"], out_dir)
    except Cancelled:
        batch["status"] = "cancelled"
        emit("export.failed", {"batch_id": bid, "code": "CANCELLED", "key": "err.cancelled", "params": {}})
    except EngineError as e:
        batch["status"] = "failed"
        _log.error("export %s failed: %s", bid, e)
        emit("export.failed", {"batch_id": bid, **e.to_dict()})
    except Exception as e:  # noqa: BLE001 — a bug must end as a visible failure
        batch["status"] = "failed"
        _log.exception("export %s crashed", bid)
        emit("export.failed", {"batch_id": bid, **EngineError("INTERNAL", detail=repr(e)).to_dict()})
