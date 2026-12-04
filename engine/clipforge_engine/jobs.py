"""Job runner: stages in order, atomic artifacts, resume, cancel, progress (docs/02 §3, §4).

Each stage is `run(ctx) -> artifact | None`. A finished stage writes a `stage_runs` row;
on resume a stage is skipped only when its row says done AND its artifact still exists.
Once one stage re-runs, every later stage re-runs too (its inputs changed).
"""

from __future__ import annotations

import json
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from . import log
from .db import Store
from .errors import Cancelled, EngineError
from .paths import Paths
from .procs import CancelToken
from .profiles import Profile
from .util import utc_now

_log = log.get("jobs")

STAGE_ORDER = ("ingest", "hear", "see", "pick", "words", "snap", "preview", "render")
#: Rough share of the run time per stage, for overall_pct + ETA only (docs/02 §6 budget).
STAGE_WEIGHT = {"ingest": 1, "hear": 15, "see": 30, "pick": 1, "words": 25, "snap": 2, "preview": 6, "render": 20}
Emit = Callable[[str, dict[str, Any]], None]


def plan_for(options: dict[str, Any]) -> tuple[str, ...]:
    """The stages a job runs. Jobs started by the app stop before RENDER (`stop_before`): Sam keeps or
    deletes clips in Review first, and `export.start` renders the kept ones (docs/02 §7.1)."""
    stop = options.get("stop_before")
    return STAGE_ORDER[:STAGE_ORDER.index(stop)] if stop in STAGE_ORDER else STAGE_ORDER


@dataclass
class JobCtx:
    store: Store
    paths: Paths
    job: dict[str, Any]
    vod: dict[str, Any]
    profile: Profile
    token: CancelToken
    emit: Emit
    options: dict[str, Any] = field(default_factory=dict)
    stage: str = ""
    plan: tuple[str, ...] = STAGE_ORDER
    _t0: float = field(default_factory=time.monotonic)
    _last_emit: float = 0.0
    _last_pct: float = -1.0

    @property
    def job_id(self) -> str:
        return self.job["id"]

    @property
    def cache(self) -> Path:
        d = self.paths.cache_for(self.vod["fingerprint"])
        d.mkdir(parents=True, exist_ok=True)
        return d

    @property
    def tmp(self) -> Path:
        d = self.cache / "tmp"
        d.mkdir(parents=True, exist_ok=True)
        return d

    @property
    def probe(self) -> dict[str, Any]:
        return json.loads((self.cache / "probe.json").read_text(encoding="utf-8"))

    @property
    def tracks(self) -> list[dict[str, Any]]:
        return json.loads(self.vod["tracks_json"])

    def progress(self, stage_pct: float, force: bool = False) -> None:
        """Throttled job.progress event (≥ 0.5 s apart or forced)."""
        self.token.check()
        now = time.monotonic()
        stage_pct = max(0.0, min(100.0, stage_pct))
        if not force and now - self._last_emit < 0.5 and stage_pct < 100:
            return
        plan = self.plan if self.stage in self.plan else STAGE_ORDER
        done_w = sum(STAGE_WEIGHT[s] for s in plan[:plan.index(self.stage)])
        overall = (done_w + STAGE_WEIGHT[self.stage] * stage_pct / 100) / sum(STAGE_WEIGHT[s] for s in plan) * 100
        elapsed = now - self._t0
        eta = int(elapsed * (100 - overall) / overall) if overall > 1 else None
        self._last_emit, self._last_pct = now, stage_pct
        self.emit("job.progress", {"job_id": self.job_id, "stage": self.stage, "stage_pct": round(stage_pct, 1),
                                   "overall_pct": round(overall, 1), "eta_s": eta})


StageFn = Callable[[JobCtx], "str | None"]


def _stage_registry() -> dict[str, StageFn]:
    from .stages import STAGES
    return STAGES


def run(ctx: JobCtx, stages: dict[str, StageFn] | None = None, only: tuple[str, ...] | None = None) -> None:
    """Run (or resume) every stage of ctx.job. Raises nothing: the outcome is in the DB + events."""
    stages = stages if stages is not None else _stage_registry()
    store, job_id = ctx.store, ctx.job_id
    store.run("UPDATE jobs SET status='running', started_at=COALESCE(started_at, ?), error_code=NULL WHERE id=?",
              (utc_now(), job_id))
    store.run("UPDATE vods SET status='processing', updated_at=? WHERE id=?", (utc_now(), ctx.vod["id"]))
    dirty = False
    current = None
    ctx.plan = plan_for(ctx.options)
    try:
        for name in ctx.plan:
            if only and name not in only:
                continue
            current = name
            ctx.stage = name
            row = store.one("SELECT * FROM stage_runs WHERE job_id=? AND stage=?", (job_id, name))
            if not dirty and row and row["status"] in ("done", "skipped") and \
                    (not row["artifact"] or (ctx.cache / row["artifact"]).exists()):
                ctx.progress(100, force=True)
                continue
            fn = stages.get(name)
            if fn is None:
                _mark(store, job_id, name, "skipped", None, None)
                continue
            dirty = True
            store.run("UPDATE jobs SET stage=? WHERE id=?", (name, job_id))
            started = utc_now()
            t0 = time.monotonic()
            store.run("INSERT INTO stage_runs (job_id, stage, status, started_at) VALUES (?,?, 'running', ?) "
                      "ON CONFLICT(job_id, stage) DO UPDATE SET status='running', started_at=excluded.started_at, "
                      "finished_at=NULL, duration_s=NULL, artifact=NULL", (job_id, name, started))
            ctx.progress(0, force=True)
            artifact = fn(ctx)
            dur = round(time.monotonic() - t0, 3)
            _mark(store, job_id, name, "done", artifact, dur)
            _clean_tmp(ctx)
            ctx.progress(100, force=True)
            ctx.emit("job.stage_done", {"job_id": job_id, "stage": name, "duration_s": dur})
            _log.info("job %s stage %s done in %.1f s", job_id, name, dur)
        store.run("UPDATE jobs SET status='done', stage=NULL, finished_at=? WHERE id=?", (utc_now(), job_id))
        store.run("UPDATE vods SET status='ready', updated_at=? WHERE id=?", (utc_now(), ctx.vod["id"]))
        n = store.one("SELECT COUNT(*) AS n FROM clips WHERE job_id=?", (job_id,))["n"]
        ctx.emit("job.done", {"job_id": job_id, "clips": n})
    except Cancelled:
        if current:
            _mark(store, job_id, current, "cancelled", None, None)
        _clean_tmp(ctx)
        store.run("UPDATE jobs SET status='cancelled', finished_at=? WHERE id=?", (utc_now(), job_id))
        store.run("UPDATE vods SET status='interrupted', updated_at=? WHERE id=?", (utc_now(), ctx.vod["id"]))
        ctx.emit("job.failed", {"job_id": job_id, "stage": current, "code": "CANCELLED", "key": "err.cancelled",
                                "params": {}})
    except EngineError as e:
        _fail(ctx, current, e)
    except Exception as e:  # noqa: BLE001 — any bug must end as a visible failure, never a silent hang
        _log.exception("job %s crashed in stage %s", job_id, current)
        _fail(ctx, current, EngineError("INTERNAL", {"stage": current or ""}, detail=repr(e)))


def _fail(ctx: JobCtx, stage: str | None, e: EngineError) -> None:
    _log.error("job %s failed in %s: %s", ctx.job_id, stage, e)
    if stage:
        _mark(ctx.store, ctx.job_id, stage, "failed", None, None)
    _clean_tmp(ctx)
    ctx.store.run("UPDATE jobs SET status='failed', error_code=?, finished_at=? WHERE id=?",
                  (e.code, utc_now(), ctx.job_id))
    ctx.store.run("UPDATE vods SET status='failed', updated_at=? WHERE id=?", (utc_now(), ctx.vod["id"]))
    ctx.emit("job.failed", {"job_id": ctx.job_id, "stage": stage, **e.to_dict()})


def _mark(store: Store, job_id: str, stage: str, status: str, artifact: str | None, dur: float | None) -> None:
    store.run("INSERT INTO stage_runs (job_id, stage, status, artifact, started_at, finished_at, duration_s) "
              "VALUES (?,?,?,?,?,?,?) ON CONFLICT(job_id, stage) DO UPDATE SET status=excluded.status, "
              "artifact=excluded.artifact, finished_at=excluded.finished_at, duration_s=excluded.duration_s",
              (job_id, stage, status, artifact, utc_now(), utc_now(), dur))


def _clean_tmp(ctx: JobCtx) -> None:
    """tmp\\ is emptied after every stage (docs/02 §8)."""
    d = ctx.paths.cache_for(ctx.vod["fingerprint"]) / "tmp"
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
