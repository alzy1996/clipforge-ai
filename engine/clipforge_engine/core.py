"""Engine core: the operations behind both the protocol (docs/02 §7) and the P2 command line.

The heavy lane runs one job at a time on a worker thread (docs/02 §3 'Work queue').
"""

from __future__ import annotations

import json
import math
import os
from importlib import resources
import re
import shutil
import threading
import time
import zipfile
from collections import deque
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from . import PROTOCOL_VERSION, __version__, hardware, jobs, log, models
from .db import Store
from .errors import Cancelled, EngineError
from .paths import Paths
from .procs import CancelToken
from .profiles import Registry
from .staging import Stages
from .util import new_id, utc_now

_log = log.get("core")
MODES = ("skill", "funny", "both", "marked_only")
FORMATS = ("16x9", "9x16")
CAPTION_LANGS = ("auto", "en", "ar")
LAYOUTS = ("A", "C")
#: Options for jobs started by the app (docs/02 §7.1): stop before RENDER, make 540p proxies.
APP_JOB_OPTIONS = {"stop_before": "render", "proxies": True}
#: The newest editor project model version the engine stores (docs/05 §7.4, §8.2;
#: app/src/editor/model/types.ts). Saves of any version 1 … PROJECT_VERSION are kept as given (the app
#: upgrades older ones when it opens them); a newer one is refused, so an older app never strips it.
PROJECT_VERSION = 5
#: Most bytes of project + history JSON one save may hold, so the project.get reply line stays under the
#: protocol's 1 MiB (docs/05 §7.4).
PROJECT_MAX_BYTES = 900_000
#: The catalog both sides read (docs/05 §8.2): transition / text-animation kinds and the FFmpeg filter lists.
CATALOG_SCHEMA = "clipforge.catalog/1"


def load_catalog() -> dict[str, Any]:
    """data/catalog.json from the installed package (importlib.resources, so it works from a wheel or a
    frozen build that keeps package data). The app imports the same file through vite."""
    text = resources.files("clipforge_engine").joinpath("data", "catalog.json").read_text(encoding="utf-8")
    cat = json.loads(text)
    if cat.get("schema") != CATALOG_SCHEMA:
        raise ValueError(f"catalog schema {cat.get('schema')!r} is not {CATALOG_SCHEMA}")
    return cat
Emit = Callable[[str, dict[str, Any]], None]


def default_out_dir() -> str:
    """Where exports go until the user picks a folder (docs/02 §12)."""
    return str(Path.home() / "Videos" / "ClipForge")


#: settings.get falls back to these when nothing is stored (`is_default: true`).
SETTING_DEFAULTS: dict[str, Callable[[], Any]] = {"export.out_dir": default_out_dir}


def _noop(_e: str, _d: dict[str, Any]) -> None:
    pass


def _strict_json(obj: Any, arg: str) -> str:
    """Compact JSON as the protocol sends it; NaN / ±inf (not JSON) or a lone UTF-16 surrogate in a
    string (not UTF-8) → BAD_ARGS naming `arg`."""
    try:
        text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        text.encode("utf-8")
        return text
    except (ValueError, UnicodeEncodeError):  # UnicodeEncodeError is a ValueError; named for the reader
        raise EngineError("BAD_ARGS", {"arg": arg}) from None


class BuildGate:
    """Proxy builds asked for by clip.preview (docs/02 §7.1). At most `slots` run at once; a waiting
    request that may start goes newest first (while the user scrubs the editor's timeline, the clip
    under the playhead is the one asked for last); a clip already being built is waited for, never
    built twice at the same time. Nine libx264 builds at once took 38–62 s each on 4 cores against
    16 s for the longest alone (T2 review REAL-1), so builds queue instead. A waiter whose token is
    cancelled leaves the queue (Cancelled); `wake` makes waiters look at their tokens again."""

    def __init__(self, slots: int = 1) -> None:
        self._cond = threading.Condition()
        self._slots = max(1, slots)
        self._active: set[str] = set()
        self._waiting: list[tuple[int, str]] = []  # (arrival, key), newest last
        self._seq = 0

    def _next(self) -> tuple[int, str] | None:
        """The waiter that may start now: the newest whose clip is not being built; None when full."""
        if len(self._active) >= self._slots:
            return None
        return next((w for w in reversed(self._waiting) if w[1] not in self._active), None)

    @contextmanager
    def slot(self, key: str, token: CancelToken | None = None) -> Iterator[None]:
        """Holds one build slot for `key` (a clip id) while the block runs; raises Cancelled when
        `token` is cancelled while it waits."""
        with self._cond:
            self._seq += 1
            me = (self._seq, key)
            self._waiting.append(me)
            while self._next() != me:
                if token is not None and token.cancelled:
                    self._waiting.remove(me)
                    self._cond.notify_all()
                    raise Cancelled()
                self._cond.wait()
            self._waiting.remove(me)
            self._active.add(key)
            self._cond.notify_all()  # another slot may still be free for the next waiter
        try:
            yield
        finally:
            with self._cond:
                self._active.discard(key)
                self._cond.notify_all()

    def wake(self) -> None:
        """Waiters look at their tokens again (after a cancel)."""
        with self._cond:
            self._cond.notify_all()

    def waiting(self) -> int:
        """Requests waiting for a slot (tests)."""
        with self._cond:
            return len(self._waiting)


class Core:
    def __init__(self, paths: Paths, emit: Emit | None = None) -> None:
        self.paths = paths
        self.emit = emit or _noop
        self.store = Store(paths.db)
        self.profiles = Registry(paths.profiles_dir)
        self._qlock = threading.Lock()
        #: Heavy lane (docs/02 §3): ("job", job_id) and ("export", batch_id), one at a time.
        self._queue: deque[tuple[str, str]] = deque()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._current: tuple[str, CancelToken] | None = None
        self._current_kind: str | None = None
        self._worker: threading.Thread | None = None
        self._exports: dict[str, dict[str, Any]] = {}
        #: Montage batches (docs/05 §8.8, `export.timeline`): their own dict, so remove_vod's clip loop
        #: never meets one. batch id → {batch_id, job_id, stage_id, rev, formats, out_dir, status, rows}.
        self._timeline_exports: dict[str, dict[str, Any]] = {}
        #: The app's staged plans + sprites (<data>/cache/stage/); anything there is left over from an
        #: earlier run and goes now.
        self.stages = Stages(paths.cache / "stage")
        self.stages.clear_all()
        self._dl_lock = threading.Lock()
        self._downloads: dict[str, CancelToken] = {}
        #: clip.preview proxy builds: one at a time, newest request first (REAL-1).
        self._proxy_gate = BuildGate(1)
        #: clip id → the tokens of its clip.preview calls still running (clip.preview.cancel stops them).
        self._preview_lock = threading.Lock()
        self._previews: dict[str, list[CancelToken]] = {}
        self._recover_interrupted()

    # --- lifecycle ----------------------------------------------------------
    def _recover_interrupted(self) -> None:
        """A job still 'running' at start means the engine died mid-job → 'interrupted' (Resume)."""
        rows = self.store.all("SELECT id, vod_id FROM jobs WHERE status IN ('running','queued')")
        for r in rows:
            self.store.run("UPDATE jobs SET status='interrupted' WHERE id=?", (r["id"],))
            self.store.run("UPDATE vods SET status='interrupted', updated_at=? WHERE id=?", (utc_now(), r["vod_id"]))
            self.store.run("UPDATE stage_runs SET status='cancelled' WHERE job_id=? AND status='running'", (r["id"],))
        if rows:
            _log.info("marked %d job(s) interrupted", len(rows))
        from . import exporter
        n = exporter.recover_interrupted(self.store)  # T6: also removes the .part each row names
        if n:
            _log.info("marked %d montage export row(s) interrupted", n)

    def shutdown(self, timeout: float = 2.0) -> None:
        """Stop children, finish the worker, close the DB (stdin EOF or `shutdown`)."""
        self._stop.set()
        self._wake.set()
        cur = self._current
        if cur:
            cur[1].cancel()
        with self._dl_lock:
            for tok in self._downloads.values():
                tok.cancel()
        if self._worker and self._worker.is_alive():
            self._worker.join(timeout)
        try:
            self.store.close()
        except Exception:  # noqa: BLE001
            pass

    @property
    def busy(self) -> dict[str, Any] | None:
        cur = self._current
        if not cur:
            return None
        if self._current_kind in ("export", "timeline"):
            return {"batch_id": cur[0], "stage": "export"}
        row = self.store.one("SELECT stage FROM jobs WHERE id=?", (cur[0],))
        return {"job_id": cur[0], "stage": row["stage"] if row else None}

    def heartbeat(self) -> dict[str, Any]:
        """engine.heartbeat data (sent every 5 s, idle too): the heavy-lane item + running downloads."""
        with self._dl_lock:
            dls = sorted(self._downloads)
        return {**(self.busy or {}), "downloads": dls}

    # --- simple commands ----------------------------------------------------
    def hello(self, app_version: str | None = None) -> dict[str, Any]:
        _log.info("hello from app %s", app_version)
        return {"engine_version": __version__, "protocol": PROTOCOL_VERSION, "pid": os.getpid()}

    def hardware(self) -> dict[str, Any]:
        enc = None
        try:
            from . import encoders
            prof = self.profiles.get("generic")
            enc = encoders.choose(self.paths, prof.tuning["render"], CancelToken())
        except Exception as e:  # noqa: BLE001 — no encoder / no ffmpeg shows as an empty list, never a crash
            _log.warning("encoder check failed: %s", e)
        return hardware.summary(self.paths.root, enc)

    def settings_get(self, key: str) -> dict[str, Any]:
        value = self.store.get_setting(key)
        if value is None and key in SETTING_DEFAULTS:
            return {"key": key, "value": SETTING_DEFAULTS[key](), "is_default": True}
        return {"key": key, "value": value, "is_default": value is None}

    def settings_set(self, key: str, value: Any) -> dict[str, Any]:
        if not isinstance(key, str) or not re.fullmatch(r"[a-z0-9_.]{1,64}", key):
            raise EngineError("BAD_ARGS", {"arg": "key"})
        self.store.set_setting(key, value)
        return {"key": key, "value": value}

    # --- VODs ---------------------------------------------------------------
    def add_vod(self, path: str, token: CancelToken | None = None, recording_check_s: float = 2.0) -> dict[str, Any]:
        from .stages import ingest
        return ingest.add_vod(self, path, token or CancelToken(), recording_check_s=recording_check_s)

    def list_vods(self) -> list[dict[str, Any]]:
        rows = self.store.all("SELECT * FROM vods ORDER BY created_at DESC")
        for r in rows:
            r["tracks"] = json.loads(r.pop("tracks_json"))
            poster = self.paths.poster_for(r["fingerprint"])
            r["thumb_path"] = str(poster) if poster.exists() else None
        return rows

    def get_vod(self, vod_id: str) -> dict[str, Any]:
        row = self.store.one("SELECT * FROM vods WHERE id=?", (vod_id,))
        if not row:
            raise EngineError("NOT_FOUND", {"what": "vod", "id": vod_id})
        return row

    def remove_vod(self, vod_id: str, delete_cache: bool = False) -> dict[str, Any]:
        """Forget a recording: its jobs, clips and exports rows (the recording itself is never touched;
        Sam's KEEP / DELETE labels stay, they are the tuning ground truth). BUSY while one of its jobs
        is queued or running, or one of its clips is being exported."""
        vod = self.get_vod(vod_id)
        job_ids = {r["id"] for r in self.store.all("SELECT id FROM jobs WHERE vod_id=?", (vod_id,))}
        with self._qlock:
            active = [i for k, i in self._queue if k == "job"] + ([self._current[0]] if self._current else [])
            exporting = [b for b in self._exports.values() if b["status"] in ("queued", "running")]
            montage = [b for b in self._timeline_exports.values() if b["status"] in ("queued", "running")]
        if job_ids & set(active):
            raise EngineError("BUSY", {"what": "vod", "id": vod_id})
        if any(b["job_id"] in job_ids for b in montage):
            raise EngineError("BUSY", {"what": "vod", "id": vod_id, "why": "export"})
        if exporting and job_ids:
            q = ",".join("?" * len(job_ids))
            ids = {r["id"] for r in self.store.all(f"SELECT id FROM clips WHERE job_id IN ({q})", tuple(job_ids))}
            if any(ids & set(b["clip_ids"]) for b in exporting):
                raise EngineError("BUSY", {"what": "vod", "id": vod_id})
        self.store.run("DELETE FROM vods WHERE id=?", (vod_id,))  # jobs → clips → words/exports cascade
        if delete_cache:
            others = self.store.one("SELECT COUNT(*) AS n FROM vods WHERE fingerprint=?", (vod["fingerprint"],))["n"]
            if not others:
                shutil.rmtree(self.paths.cache_for(vod["fingerprint"]), ignore_errors=True)
        _log.info("vod %s removed (cache %s)", vod_id, "deleted" if delete_cache else "kept")
        return {"vod_id": vod_id, "removed": True}

    # --- jobs ---------------------------------------------------------------
    def create_job(self, vod_id: str, mode: str = "both", formats: list[str] | tuple[str, ...] = FORMATS,
                   game_id: str | None = None, mic_track: int | None = None, caption_lang: str = "auto",
                   options: dict[str, Any] | None = None) -> str:
        vod = self.get_vod(vod_id)
        if mode not in MODES:
            raise EngineError("BAD_ARGS", {"arg": "mode"})
        if mode == "marked_only":
            raise EngineError("NOT_IMPLEMENTED", {"what": "marked_only"})  # P3
        formats = list(formats)
        if not formats or any(f not in FORMATS for f in formats):
            raise EngineError("BAD_ARGS", {"arg": "formats"})
        if caption_lang not in CAPTION_LANGS:
            raise EngineError("BAD_ARGS", {"arg": "caption_lang"})
        pid = game_id or vod["game_id"] or "generic"
        prof = self.profiles.get(pid)
        if game_id and game_id != vod["game_id"]:
            self.store.run("UPDATE vods SET game_id=?, game_source='manual', game_confidence=1.0, updated_at=? "
                           "WHERE id=?", (game_id, utc_now(), vod_id))
        if mic_track is not None:
            tracks = json.loads(vod["tracks_json"])
            if mic_track not in [t["index"] for t in tracks]:
                raise EngineError("BAD_ARGS", {"arg": "mic_track"})
            self.store.run("UPDATE vods SET mic_track=?, updated_at=? WHERE id=?", (mic_track, utc_now(), vod_id))
        job_id = new_id("j_")
        self.store.run(
            "INSERT INTO jobs (id, vod_id, mode, formats_json, caption_lang, profile_id, profile_version, tier, "
            "engine_version, status, created_at, options_json) VALUES (?,?,?,?,?,?,?,?,?, 'queued', ?, ?)",
            (job_id, vod_id, mode, json.dumps(formats), caption_lang, prof.id, prof.version,
             hardware.tier_for(hardware.nvidia_gpus()), __version__, utc_now(),
             json.dumps({k: v for k, v in (options or {}).items() if v is not None})))
        return job_id

    def update_job_options(self, job_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        """Merge option changes into a stored job (None values are ignored). Returns the new options."""
        job = self.store.one("SELECT options_json FROM jobs WHERE id=?", (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        opts = {**json.loads(job["options_json"] or "{}"), **{k: v for k, v in changes.items() if v is not None}}
        self.store.run("UPDATE jobs SET options_json=? WHERE id=?", (json.dumps(opts), job_id))
        return opts

    def job_ctx(self, job_id: str, token: CancelToken, emit: Emit | None = None) -> jobs.JobCtx:
        job = self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        vod = self.get_vod(job["vod_id"])
        if not Path(vod["path"]).exists():
            raise EngineError("VOD_MISSING", {"path": vod["path"]})
        return jobs.JobCtx(store=self.store, paths=self.paths, job=job, vod=vod,
                           profile=self.profiles.get(job["profile_id"]), token=token,
                           emit=emit or self.emit, options=json.loads(job["options_json"] or "{}"))

    def run_job(self, job_id: str, token: CancelToken | None = None, emit: Emit | None = None,
                only: tuple[str, ...] | None = None) -> dict[str, Any]:
        """Blocking run (CLI, worker thread). Returns the final job row."""
        token = token or CancelToken()
        ctx = self.job_ctx(job_id, token, emit)
        self._current, self._current_kind = (job_id, token), "job"
        try:
            jobs.run(ctx, only=only)
        finally:
            self._current, self._current_kind = None, None
        return self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))

    def enqueue(self, job_id: str, kind: str = "job") -> int:
        """Put a job (or an export batch) on the heavy lane. Returns its queue position, counted like
        `job.status`: 0 = the lane was idle and it starts now, n = n-th in line (the UI shows "queued"
        only for n > 0)."""
        with self._qlock:
            self._queue.append((kind, job_id))
            pos = len(self._queue) - (0 if self._current else 1)
            if not self._worker or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._work, name="heavy-lane", daemon=True)
                self._worker.start()
        self._wake.set()
        return pos

    def _work(self) -> None:
        while not self._stop.is_set():
            token = CancelToken()
            with self._qlock:
                item = self._queue.popleft() if self._queue else None
                if item is not None:
                    # Current from the moment it leaves the queue (same lock), so a cancel never
                    # finds it in neither place.
                    self._current, self._current_kind = (item[1], token), item[0]
            if item is None:
                self._wake.wait(1.0)
                self._wake.clear()
                continue
            kind, ident = item
            try:
                if kind == "export":
                    self._run_export(ident, token)
                    continue
                if kind == "timeline":
                    self._run_timeline(ident, token)
                    continue
                try:
                    self.run_job(ident, token=token)
                except EngineError as e:
                    self.store.run("UPDATE jobs SET status='failed', error_code=?, finished_at=? WHERE id=?",
                                   (e.code, utc_now(), ident))
                    self.emit("job.failed", {"job_id": ident, "stage": None, **e.to_dict()})
            finally:
                with self._qlock:
                    self._current, self._current_kind = None, None

    def _queue_index(self, kind: str, ident: str) -> int:
        """1-based position among the waiting items, 0 when not waiting (caller holds _qlock)."""
        for k, item in enumerate(self._queue):
            if item == (kind, ident):
                return k + 1
        return 0

    def start_job(self, **kw: Any) -> dict[str, Any]:
        job_id = self.create_job(**kw)
        return {"job_id": job_id, "queue_position": self.enqueue(job_id)}

    def cancel_job(self, job_id: str) -> dict[str, Any]:
        with self._qlock:
            if ("job", job_id) in self._queue:
                self._queue.remove(("job", job_id))
                self.store.run("UPDATE jobs SET status='cancelled', finished_at=? WHERE id=?", (utc_now(), job_id))
                return {"job_id": job_id, "status": "cancelled"}
            cur, kind = self._current, self._current_kind
        if cur and cur[0] == job_id and kind == "job":
            cur[1].cancel()
            return {"job_id": job_id, "status": "cancelling"}
        raise EngineError("NOT_FOUND", {"what": "running job", "id": job_id})

    def resume_job(self, job_id: str) -> dict[str, Any]:
        row = self.store.one("SELECT status FROM jobs WHERE id=?", (job_id,))
        if not row:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        if row["status"] not in ("interrupted", "failed", "cancelled", "paused"):
            raise EngineError("BAD_ARGS", {"arg": "job_id", "status": row["status"]})
        self.store.run("UPDATE jobs SET status='queued' WHERE id=?", (job_id,))
        return {"job_id": job_id, "queue_position": self.enqueue(job_id)}

    def job_status(self, job_id: str) -> dict[str, Any]:
        job = self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        job["formats"] = json.loads(job.pop("formats_json"))
        job["stages"] = self.store.all("SELECT stage, status, duration_s FROM stage_runs WHERE job_id=? "
                                       "ORDER BY started_at", (job_id,))
        with self._qlock:
            job["queue_position"] = self._queue_index("job", job_id)
        return job

    def list_jobs(self, limit: int = 20) -> list[dict[str, Any]]:
        """Recent jobs for Home, newest first, with clip counts."""
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 200:
            raise EngineError("BAD_ARGS", {"arg": "limit"})
        rows = self.store.all(
            "SELECT j.id AS job_id, j.vod_id, v.path AS vod_path, j.status, j.stage, j.mode, j.formats_json, "
            "j.created_at, j.finished_at, j.error_code, "
            "(SELECT COUNT(*) FROM clips c WHERE c.job_id=j.id AND c.rank IS NOT NULL) AS clips, "
            "(SELECT COUNT(*) FROM clips c WHERE c.job_id=j.id AND c.status='kept') AS kept, "
            "(SELECT COUNT(*) FROM clips c WHERE c.job_id=j.id AND c.status='deleted') AS deleted "
            "FROM jobs j JOIN vods v ON v.id=j.vod_id ORDER BY j.created_at DESC LIMIT ?", (limit,))
        for r in rows:
            r["formats"] = json.loads(r.pop("formats_json"))
            r["vod_name"] = os.path.basename(r["vod_path"])
        return rows

    # --- clips + labels -----------------------------------------------------
    def list_clips(self, job_id: str) -> list[dict[str, Any]]:
        from .stages import preview
        job = self.store.one("SELECT j.id, v.fingerprint FROM jobs j JOIN vods v ON v.id=j.vod_id WHERE j.id=?",
                             (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        cache = self.paths.cache_for(job["fingerprint"])
        rows = self.store.all("SELECT * FROM clips WHERE job_id=? ORDER BY rank IS NULL, rank, s_final DESC",
                              (job_id,))
        for r in rows:
            r["signals"] = json.loads(r.pop("signals_json"))
            thumb = cache / "previews" / r["id"] / "thumb.jpg"
            r["thumb_path"] = str(thumb) if thumb.exists() else None
            px = preview.read_proxy(cache, r["id"])
            r["proxy_path"] = str(preview.proxy_files(cache, r["id"])[0]) if px else None
            r["proxy_t0_s"] = px["t0_s"] if px else None
        return rows

    def clip_rows(self, clip_ids: list[str]) -> list[dict[str, Any]]:
        """Clip rows in the given order; NOT_FOUND names the first missing id."""
        rows = []
        for cid in clip_ids:
            r = self.store.one("SELECT * FROM clips WHERE id=?", (cid,))
            if not r:
                raise EngineError("NOT_FOUND", {"what": "clip", "id": cid})
            rows.append(r)
        return rows

    def clip_preview(self, clip_id: str) -> dict[str, Any]:
        """Paths the Review player and the editor need. Makes the 540p proxy when it is missing or no
        longer covers the clip (a later trim). Runs beside the heavy lane: it writes only its own files.
        Builds wait for the proxy gate (one at a time, the newest request first); a proxy that is
        ready answers at once. `clip_preview_cancel` stops the wait or the build (CANCELLED)."""
        token = CancelToken()
        with self._preview_lock:
            self._previews.setdefault(clip_id, []).append(token)
        try:
            return self._clip_preview(clip_id, token)
        except Cancelled:
            raise EngineError("CANCELLED", {"clip_id": clip_id}) from None
        finally:
            with self._preview_lock:
                mine = self._previews.get(clip_id, [])
                if token in mine:
                    mine.remove(token)
                if not mine:
                    self._previews.pop(clip_id, None)

    def _clip_preview(self, clip_id: str, token: CancelToken) -> dict[str, Any]:
        from .stages import common, preview
        row = self.clip_rows([clip_id])[0]
        ctx = self.job_ctx(row["job_id"], token)
        t_in, t_out = common.final_span(row)

        def covers(px: dict[str, Any] | None) -> bool:
            return px is not None and px["t0_s"] <= t_in + 1e-3 and t_out <= px["t0_s"] + px["duration_s"] + 1e-3

        px = preview.read_proxy(ctx.cache, clip_id)
        if not covers(px):
            with self._proxy_gate.slot(clip_id, token):
                px = preview.read_proxy(ctx.cache, clip_id)  # made while this request waited?
                if not covers(px):
                    token.check()
                    px = preview.make_proxy(ctx, row)
        d = ctx.cache / "previews" / clip_id
        wave = d / "wave.json"
        return {"clip_id": clip_id, "proxy_path": str(preview.proxy_files(ctx.cache, clip_id)[0]),
                "proxy_t0_s": px["t0_s"], "proxy_duration_s": px["duration_s"],
                "proxy_game_path": (str(preview.game_proxy_file(ctx.cache, clip_id)) if px.get("game") else None),
                "thumb_path": str(d / "thumb.jpg") if (d / "thumb.jpg").exists() else None,
                "wave_path": str(wave) if wave.exists() else None}

    def clip_preview_cancel(self, clip_id: str) -> dict[str, Any]:
        """Stops every clip.preview call for the clip that is waiting for the proxy gate or building
        (the editor's playhead has left it: the build slot goes to the clip it wants now). Those calls
        answer CANCELLED; the half-made proxy is removed (make_proxy). A ready proxy is not touched."""
        with self._preview_lock:
            tokens = list(self._previews.get(clip_id, []))
        for tok in tokens:
            tok.cancel()
        self._proxy_gate.wake()
        return {"clip_id": clip_id, "cancelled": len(tokens)}

    # --- exports (heavy lane, docs/02 §7.1) ----------------------------------
    def start_export(self, clip_ids: list[Any], formats: list[Any], layout: str, out_dir: str) -> dict[str, Any]:
        if not clip_ids or not all(isinstance(c, str) for c in clip_ids) or len(set(clip_ids)) != len(clip_ids):
            raise EngineError("BAD_ARGS", {"arg": "clip_ids"})
        if not formats or any(f not in FORMATS for f in formats) or len(set(formats)) != len(formats):
            raise EngineError("BAD_ARGS", {"arg": "formats"})
        if layout not in LAYOUTS:
            raise EngineError("BAD_ARGS", {"arg": "layout"})
        if not out_dir or not os.path.isabs(out_dir):
            raise EngineError("BAD_ARGS", {"arg": "out_dir"})
        self.clip_rows(clip_ids)  # every clip must exist now
        batch_id = new_id("b_")
        self._exports[batch_id] = {"batch_id": batch_id, "clip_ids": list(clip_ids), "formats": list(formats),
                                   "layout": layout, "out_dir": out_dir, "status": "queued"}
        return {"batch_id": batch_id, "queue_position": self.enqueue(batch_id, kind="export")}

    def _run_export(self, batch_id: str, token: CancelToken | None = None) -> None:
        from . import exporter
        b = self._exports.get(batch_id)
        if not b:
            return
        token = token or CancelToken()
        self._current, self._current_kind = (batch_id, token), "export"
        try:
            exporter.run_batch(self, b, token)
        finally:
            self._current, self._current_kind = None, None

    def cancel_export(self, batch_id: str) -> dict[str, Any]:
        with self._qlock:
            if ("export", batch_id) in self._queue:
                self._queue.remove(("export", batch_id))
                self._exports[batch_id]["status"] = "cancelled"
                self.emit("export.failed", {"batch_id": batch_id, "code": "CANCELLED", "key": "err.cancelled",
                                            "params": {}})
                return {"batch_id": batch_id, "status": "cancelled"}
            cur, kind = self._current, self._current_kind
        if cur and cur[0] == batch_id and kind == "export":
            cur[1].cancel()
            return {"batch_id": batch_id, "status": "cancelling"}
        raise EngineError("NOT_FOUND", {"what": "running export", "id": batch_id})

    # --- montage export (heavy lane, docs/05 §8.8) ----------------------------
    def _job_row(self, job_id: Any) -> dict[str, Any]:
        row = self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,)) if isinstance(job_id, str) else None
        if not row:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        return row

    def export_stage(self, job_id: str) -> dict[str, Any]:
        self._job_row(job_id)
        return self.stages.create(job_id)

    def export_put(self, stage_id: str, name: str, data: str, part: Any = None, parts: Any = None) -> dict[str, Any]:
        return self.stages.put(stage_id, name, data, part, parts)

    def export_stage_drop(self, stage_id: str) -> dict[str, Any]:
        return self.stages.drop(stage_id)

    def _check_staged(self, stage, job: dict[str, Any], formats: list[str]) -> dict[str, Any]:
        """PLAN_INVALID / TIMELINE_TOO_LONG before anything is queued (docs/05 §8.8 "Checks")."""
        from . import timeline
        cat = load_catalog()
        kinds = set(timeline.kinds_by_id(cat))
        vod = self.get_vod(job["vod_id"])
        clip_ids = {r["id"] for r in self.store.all("SELECT id FROM clips WHERE job_id=?", (job["id"],))}
        max_in = int(cat.get("limits", {}).get("timeline_max_inputs", 48))
        plans, gfx = {}, {}
        for fmt in formats:
            name = f"plan_{fmt}.json"
            plan = self.stages.read_json(stage, name)
            try:
                timeline.check_plan(plan, fmt=fmt, job_id=job["id"], kinds=kinds, clip_ids=clip_ids,
                                    vod_duration=float(vod["duration_s"]), max_inputs=max_in,
                                    assets=self.asset_durations())
            except EngineError as e:
                if e.code == "PLAN_INVALID":
                    e.params["path"] = f"{name}:{e.params.get('path', '')}"
                raise
            g = self.stages.read_json(stage, f"gfx_{fmt}.json")
            timeline.check_gfx(g, plan, lambda f: self.stages.has(stage, f))
            for f in g["files"]:
                if not self.stages.check_png(stage, f):
                    raise EngineError("PLAN_INVALID", {"path": f, "why": "not a PNG"})
            plans[fmt], gfx[fmt] = plan, g
        first = plans[formats[0]]
        for fmt in formats[1:]:
            p = plans[fmt]
            if p["rate"] != first["rate"] or p["frames"] != first["frames"] or p["audio"] != first["audio"]:
                raise EngineError("PLAN_INVALID", {"path": f"plan_{fmt}.json", "why": "formats differ"})
        return {"plans": plans, "gfx": gfx}

    def export_timeline(self, stage_id: str, job_id: str, rev: int, formats: list[Any], out_dir: str) -> dict[str, Any]:
        """Queue a montage export of the staged plans (docs/05 §8.8). The stage is frozen: that snapshot
        is what renders, whatever the app edits afterwards; `rev` is recorded, never compared."""
        if not formats or any(f not in FORMATS for f in formats) or len(set(formats)) != len(formats):
            raise EngineError("BAD_ARGS", {"arg": "formats"})
        if type(rev) is not int or rev < 0:
            raise EngineError("BAD_ARGS", {"arg": "rev"})
        if not out_dir or not os.path.isabs(out_dir):
            raise EngineError("BAD_ARGS", {"arg": "out_dir"})
        job = self._job_row(job_id)
        formats = [f for f in FORMATS if f in formats]  # 16:9 first, as T2
        batch_id = new_id("m_")
        stage = self.stages.freeze(stage_id, job_id, batch_id)
        try:
            checked = self._check_staged(stage, job, formats)
        except BaseException:
            self.stages.unfreeze(stage.id)
            raise
        now = utc_now()
        rows = {}
        for fmt in formats:
            rid = new_id("te_")
            self.store.run("INSERT INTO timeline_exports (id, job_id, rev, batch_id, format, status, created_at, "
                           "updated_at) VALUES (?,?,?,?,?, 'queued', ?, ?)", (rid, job_id, rev, batch_id, fmt, now, now))
            rows[fmt] = rid
        self._timeline_exports[batch_id] = {"batch_id": batch_id, "job_id": job_id, "stage_id": stage.id, "rev": rev,
                                            "formats": formats, "out_dir": out_dir, "status": "queued", "rows": rows,
                                            **checked}
        return {"batch_id": batch_id, "queue_position": self.enqueue(batch_id, kind="timeline")}

    def _run_timeline(self, batch_id: str, token: CancelToken | None = None) -> None:
        from . import exporter
        b = self._timeline_exports.get(batch_id)
        if not b:
            return
        token = token or CancelToken()
        self._current, self._current_kind = (batch_id, token), "timeline"
        try:
            exporter.run_timeline_batch(self, b, token)
        finally:
            self._current, self._current_kind = None, None

    def _end_timeline(self, b: dict[str, Any], status: str, code: str | None) -> None:
        """Rows not yet finished take the batch's end state; the stage goes."""
        b["status"] = status
        self.store.run(f"UPDATE timeline_exports SET status=?, error_code=COALESCE(error_code, ?), updated_at=? "
                       f"WHERE batch_id=? AND status IN ('queued','running')", (status, code, utc_now(), b["batch_id"]))
        self.stages.release(b["stage_id"])

    def export_timeline_cancel(self, batch_id: str) -> dict[str, Any]:
        with self._qlock:
            b = self._timeline_exports.get(batch_id)
            if b is not None and ("timeline", batch_id) in self._queue:
                self._queue.remove(("timeline", batch_id))
                self._end_timeline(b, "cancelled", "CANCELLED")
                self.emit("export.timeline.failed", {"batch_id": batch_id, "code": "CANCELLED", "key": "err.cancelled",
                                                     "params": {}})
                return {"batch_id": batch_id, "status": "cancelled"}
            cur, kind = self._current, self._current_kind
        if cur and cur[0] == batch_id and kind == "timeline":
            cur[1].cancel()
            return {"batch_id": batch_id, "status": "cancelling"}
        raise EngineError("NOT_FOUND", {"what": "running export", "id": batch_id})

    # --- models (docs/02 §7.1) ------------------------------------------------
    def models_status(self) -> dict[str, Any]:
        with self._dl_lock:
            active = frozenset(self._downloads)
        return models.status(self.paths, active)

    def models_download(self, name: str) -> dict[str, Any]:
        if name not in models.SPECS:
            raise EngineError("BAD_ARGS", {"arg": "name"})
        with self._dl_lock:
            if name not in self._downloads:
                tok = CancelToken()
                self._downloads[name] = tok
                threading.Thread(target=self._download, args=(name, tok), name=f"download-{name}",
                                 daemon=True).start()
        return {"name": name, "state": "downloading"}

    def _download(self, name: str, token: CancelToken) -> None:
        last = [0.0]

        def progress(done: int, total: int) -> None:
            now = time.monotonic()
            if now - last[0] >= 0.5 or done >= total:
                last[0] = now
                self.emit("models.progress", {"name": name, "done_bytes": done, "total_bytes": total,
                                              "pct": round(100.0 * done / max(1, total), 1)})
        try:
            # room for the download + what is unpacked from it (the wheel is deleted afterwards)
            spec = models.SPECS[name]
            need = sum(s for s, _ in spec["files"].values()) + (spec["wheel"]["size"] if "wheel" in spec else 0)
            hardware.check_disk(self.paths.models, need // (1024 * 1024))
            models.download(self.paths, name, progress, token.check)
            self.emit("models.done", {"name": name})
        except Cancelled:
            self.emit("models.failed", {"name": name, "code": "CANCELLED", "key": "err.cancelled", "params": {}})
        except EngineError as e:
            _log.error("download %s failed: %s", name, e)
            self.emit("models.failed", {"name": name, **e.to_dict()})
        except Exception as e:  # noqa: BLE001
            _log.exception("download %s crashed", name)
            self.emit("models.failed", {"name": name, **EngineError("INTERNAL", detail=repr(e)).to_dict()})
        finally:
            with self._dl_lock:
                self._downloads.pop(name, None)

    def models_cancel(self, name: str) -> dict[str, Any]:
        if name not in models.SPECS:
            raise EngineError("BAD_ARGS", {"arg": "name"})
        with self._dl_lock:
            tok = self._downloads.get(name)
        if tok:
            tok.cancel()  # the partial file stays: the next download resumes it
            return {"name": name, "state": "cancelling"}
        return {"name": name, "state": models.status_one(self.paths, name, True, False)["state"]}

    # --- logs ------------------------------------------------------------------
    def logs_export(self) -> dict[str, Any]:
        """Zip the log folder (+ versions and the hardware summary) into <data>/exports/. The user decides
        where to send it; nothing leaves the PC by itself."""
        out = self.paths.root / "exports"
        out.mkdir(parents=True, exist_ok=True)
        dst = out / f"clipforge-logs-{time.strftime('%Y%m%d-%H%M%S')}.zip"
        with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED) as z:
            for f in sorted(self.paths.logs.glob("*.log")):
                z.write(f, f"logs/{f.name}")
            info = {"engine_version": __version__, "protocol": PROTOCOL_VERSION, "made_at": utc_now()}
            try:
                info["hardware"] = hardware.summary(self.paths.root)
            except Exception as e:  # noqa: BLE001
                info["hardware_error"] = repr(e)
            z.writestr("about.json", json.dumps(info, indent=2))
        return {"zip_path": str(dst)}

    def set_label(self, clip_id: str, verdict: str, note: str | None = None) -> dict[str, Any]:
        """Sam's KEEP / DELETE = ground truth for precision@10 (docs/02 §5). NONE = un-keep (docs/03 §9:
        Enter toggles keep): the clip goes back to a candidate and no label is left, so a clip that was
        only un-ticked never counts as a DELETE."""
        if verdict not in ("KEEP", "DELETE", "NONE"):
            raise EngineError("BAD_ARGS", {"arg": "verdict"})
        clip = self.store.one("SELECT c.*, v.fingerprint FROM clips c JOIN jobs j ON j.id=c.job_id "
                              "JOIN vods v ON v.id=j.vod_id WHERE c.id=?", (clip_id,))
        if not clip:
            raise EngineError("NOT_FOUND", {"what": "clip", "id": clip_id})
        t0 = clip["user_in_s"] if clip["user_in_s"] is not None else clip["in_s"]
        t1 = clip["user_out_s"] if clip["user_out_s"] is not None else clip["out_s"]
        with self.store.tx() as c:
            c.execute("DELETE FROM labels WHERE vod_fingerprint=? AND ABS(t0_s-?)<0.01 AND ABS(t1_s-?)<0.01",
                      (clip["fingerprint"], t0, t1))
            if verdict != "NONE":
                c.execute("INSERT INTO labels (vod_fingerprint, t0_s, t1_s, verdict, kind, note, created_at) "
                          "VALUES (?,?,?,?,?,?,?)", (clip["fingerprint"], t0, t1, verdict,
                                                     clip["kind"] if clip["kind"] in ("skill", "funny") else "other",
                                                     note, utc_now()))
            status = {"KEEP": "kept", "DELETE": "deleted", "NONE": "candidate"}[verdict]
            c.execute("UPDATE clips SET status=?, updated_by='user', updated_at=? WHERE id=?",
                      (status, utc_now(), clip_id))
        return {"clip_id": clip_id, "verdict": verdict}

    # --- caption words for the editor (docs/05 §8.2) --------------------------------
    def clip_words(self, clip_id: str) -> dict[str, Any]:
        """The clip's caption words for word-by-word captions in the editor: VOD seconds, in order, the
        user's own text when they edited a word, hidden and empty words left out ([] when the clip has
        none). `captions` is the job profile's caption preset (tuning.captions without its font
        fields, which name the export's font files) plus `caption_y` from its `vertical` block.
        NOT_FOUND for an unknown clip."""
        row = self.clip_rows([clip_id])[0]
        job = self.store.one("SELECT profile_id FROM jobs WHERE id=?", (row["job_id"],))
        prof = self.profiles.get(job["profile_id"] if job and job["profile_id"] else "generic")
        words = []
        for w in self.store.all("SELECT i, t0_s, t1_s, text, user_text, hidden FROM words WHERE clip_id=? ORDER BY i",
                                (clip_id,)):
            text = (w["user_text"] if w["user_text"] is not None else w["text"]).strip()
            if w["hidden"] or not text:
                continue
            words.append({"i": int(w["i"]), "t0_s": float(w["t0_s"]), "t1_s": float(w["t1_s"]), "text": text})
        captions = {k: v for k, v in prof.tuning["captions"].items() if k not in ("font", "fonts")}
        captions["caption_y"] = dict(prof.get("vertical", {}).get("caption_y", {"169": 0.85, "916_A": 0.68}))
        return {"words": words, "captions": captions}

    # --- editor projects (docs/05 §7.4) ------------------------------------------
    def project_get(self, job_id: str) -> dict[str, Any]:
        """The scan's saved editor project and undo history. A scan never saved has project and history
        null and rev 0. NOT_FOUND when the job does not exist."""
        row = self.store.one("SELECT p.project_json, p.history_json, p.rev, p.updated_at FROM jobs j "
                             "LEFT JOIN projects p ON p.job_id=j.id WHERE j.id=?", (job_id,))
        if not row:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        if row["project_json"] is None:
            return {"project": None, "rev": 0, "history": None, "updated_at": None}
        history = row["history_json"]
        return {"project": json.loads(row["project_json"]), "rev": row["rev"],
                "history": json.loads(history) if history is not None else None, "updated_at": row["updated_at"]}

    def project_save(self, job_id: str, project: Any, history: Any = None, backup: bool = False) -> dict[str, Any]:
        """Store the scan's editor project (the app's autosave) with its undo history; each save replaces
        both (no history = none kept) and puts rev up by one. With `backup`, the row being replaced is
        first copied to project_backups (the app asks for it when it could not open the saved project, so
        a damaged or newer one is never lost). BAD_ARGS (arg project / history) unless the project is a
        model of this job with an int version 1 … PROJECT_VERSION and tracks and items lists, history is an object or None, and their JSON
        together is at most PROJECT_MAX_BYTES. NOT_FOUND when the job does not exist."""
        v = project.get("v") if isinstance(project, dict) else None
        if (type(v) is not int or not 1 <= v <= PROJECT_VERSION or project.get("jobId") != job_id
                or not isinstance(project.get("tracks"), list) or not isinstance(project.get("items"), list)):
            raise EngineError("BAD_ARGS", {"arg": "project"})
        if history is not None and not isinstance(history, dict):
            raise EngineError("BAD_ARGS", {"arg": "history"})
        project_json = _strict_json(project, "project")
        history_json = None if history is None else _strict_json(history, "history")
        size = len(project_json.encode("utf-8"))
        if size > PROJECT_MAX_BYTES:
            raise EngineError("BAD_ARGS", {"arg": "project"})
        if history_json is not None and size + len(history_json.encode("utf-8")) > PROJECT_MAX_BYTES:
            raise EngineError("BAD_ARGS", {"arg": "history"})
        now = utc_now()
        with self.store.tx() as c:
            if not c.execute("SELECT 1 FROM jobs WHERE id=?", (job_id,)).fetchone():
                raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
            if backup:
                c.execute("INSERT INTO project_backups (job_id, project_json, history_json, rev, updated_at, backed_up_at) "
                          "SELECT job_id, project_json, history_json, rev, updated_at, ? FROM projects WHERE job_id=?",
                          (now, job_id))
            c.execute("INSERT INTO projects (job_id, project_json, history_json, rev, updated_at) VALUES (?,?,?,1,?) "
                      "ON CONFLICT(job_id) DO UPDATE SET project_json=excluded.project_json, "
                      "history_json=excluded.history_json, rev=rev+1, updated_at=excluded.updated_at",
                      (job_id, project_json, history_json, now))
            rev = c.execute("SELECT rev FROM projects WHERE job_id=?", (job_id,)).fetchone()["rev"]
        return {"rev": rev, "updated_at": now}

    # --- T5: imported files, SFX, speech, loudness (docs/05 §9.2) ---------------
    def _asset_row(self, asset_id: Any) -> dict[str, Any]:
        r = self.store.one("SELECT * FROM assets WHERE id=?", (asset_id,)) if isinstance(asset_id, str) else None
        if not r:
            raise EngineError("NOT_FOUND", {"what": "asset", "id": asset_id})
        return r

    def asset_import(self, path: str) -> dict[str, Any]:
        """Import a music / video / image file for the editor: probe, then the engine's own copies under
        cache/assets/<id>/ (assets.py). The same path again answers its row (`existing: true`), rebuilt
        when the file changed or its copies are gone. NOT_FOUND {what: file}; ASSET_UNREADABLE {reason}."""
        from . import assets
        if not path or not os.path.isabs(path):
            raise EngineError("BAD_ARGS", {"arg": "path"})
        p = Path(path)
        if not p.is_file():
            raise EngineError("NOT_FOUND", {"what": "file", "id": path})
        st = p.stat()
        key = str(p)
        old = self.store.one("SELECT * FROM assets WHERE path=?", (key,))
        if old and old["size_bytes"] == st.st_size and old["mtime_ns"] == st.st_mtime_ns:
            row = assets.row_out(old, self.paths.cache)
            if not row["missing"]:
                if row["kind"] == "audio" and row["beats"] is None:  # imported before T6: beats once now
                    assets.backfill_beats(old, self.paths.cache, CancelToken())
                    row = assets.row_out(old, self.paths.cache)
                return {"asset": row, "existing": True}
        asset_id = old["id"] if old else new_id("a_")
        token = CancelToken()
        rcfg = self.profiles.get("generic").tuning["render"]
        with self._proxy_gate.slot(asset_id, token):
            cols = assets.build(key, self.paths.cache, asset_id, self.paths, rcfg, token)
        now = utc_now()
        vals = {"id": asset_id, "path": key, "name": p.name, "size_bytes": st.st_size, "mtime_ns": st.st_mtime_ns,
                **cols, "created_at": old["created_at"] if old else now, "updated_at": now}
        names = list(vals)
        self.store.run(f"INSERT OR REPLACE INTO assets ({', '.join(names)}) VALUES ({', '.join('?' * len(names))})",
                       tuple(vals[n] for n in names))
        return {"asset": assets.row_out(self._asset_row(asset_id), self.paths.cache), "existing": bool(old)}

    def asset_list(self) -> dict[str, Any]:
        """Every imported file, oldest first, with `missing` when the user's file or the engine's copy is gone
        (the editor keeps such items and marks them)."""
        from . import assets
        rows = self.store.all("SELECT * FROM assets ORDER BY created_at, id")
        return {"assets": [assets.row_out(r, self.paths.cache) for r in rows]}

    def asset_remove(self, asset_id: str) -> dict[str, Any]:
        """Forget an imported file and delete the engine's copies. The user's own file is never touched."""
        from . import assets
        self._asset_row(asset_id)
        self.store.run("DELETE FROM assets WHERE id=?", (asset_id,))
        shutil.rmtree(assets.folder(self.paths.cache, asset_id), ignore_errors=True)
        return {"asset_id": asset_id, "removed": True}

    def asset_durations(self) -> dict[str, float]:
        """{asset or SFX id: length s} of every sound a montage plan may name (timeline.check_plan)."""
        out = {f"{k['id']}_{v}": float(k["dur_s"]) for cfg in (load_catalog()["sfx"],) for k in cfg["kinds"]
               for v in range(1, int(cfg["variants"]) + 1)}
        for r in self.store.all("SELECT id, duration_s FROM assets"):
            out[r["id"]] = float(r["duration_s"])
        return out

    def asset_paths(self, ids: list[str]) -> dict[str, str]:
        """{id: the file the montage mixer decodes} for the asked asset / SFX ids: an import's engine copy
        (audio.m4a, or the video's proxy.mp4 sound), an SFX's .wav. Unknown, soundless or missing ids are
        left out (the mixer plays them as silence)."""
        from . import assets, sfx
        out: dict[str, str] = {}
        want = set(ids)
        if any("_" in i and not i.startswith("a_") for i in want):
            for r in sfx.ensure(self.paths.cache, load_catalog()["sfx"]):
                if r["sfx_id"] in want:
                    out[r["sfx_id"]] = r["path"]
        for i in want - set(out):
            r = self.store.one("SELECT * FROM assets WHERE id=?", (i,))
            if not r or not r["has_audio"]:
                continue
            row = assets.row_out(r, self.paths.cache)
            if row["proxy_path"]:
                out[i] = row["proxy_path"]
        return out

    def asset_video_files(self, ids: list[str]) -> dict[str, str]:
        """{asset id: the file the montage video graph decodes} for imported videos and images (T5): a
        video's own file (its 540p proxy when the file is gone), an image's engine copy. Unknown or
        unreadable ids are left out (timeline.build_video then refuses the plan)."""
        from . import assets
        out: dict[str, str] = {}
        for i in sorted(set(ids)):
            r = self.store.one("SELECT * FROM assets WHERE id=?", (i,))
            if not r or r["kind"] not in ("video", "image"):
                continue
            row = assets.row_out(r, self.paths.cache)
            own = r["path"] if Path(r["path"]).is_file() else None
            pick = (own or row["proxy_path"]) if r["kind"] == "video" else (row["proxy_path"] or own)
            if pick:
                out[i] = pick
        return out

    def sfx_list(self) -> dict[str, Any]:
        """The catalog's SFX, made in code on the first call (sfx.py) and cached."""
        from . import sfx
        return {"sfx": sfx.ensure(self.paths.cache, load_catalog()["sfx"])}

    def _job_audio(self, job_id: Any) -> tuple[dict[str, Any], Path]:
        job = self.store.one("SELECT j.id, j.profile_id, v.fingerprint, v.duration_s, v.mic_track, v.tracks_json "
                             "FROM jobs j JOIN vods v ON v.id=j.vod_id WHERE j.id=?", (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        return job, self.paths.cache_for(job["fingerprint"])

    def job_speech(self, job_id: str) -> dict[str, Any]:
        """Speech spans on the voice track (VOD seconds) from HEAR's speech scores, threshold from the
        profile (`tuning.speech`). `ready: false` (no spans) until HEAR has run."""
        from . import assets, yamnet
        from .stages import hear
        job, cache = self._job_audio(job_id)
        cfg = {**assets.SPEECH_DEFAULTS, **(self.profiles.get(job["profile_id"]).tuning.get("speech") or {})}
        tracks = json.loads(job["tracks_json"] or "[]")
        voice = hear.pick_tracks(tracks, job["mic_track"])[1] if tracks else None
        base = {"job_id": job_id, "threshold": cfg["threshold"], "mic": job["mic_track"] is not None,
                "track": voice["index"] if voice else None}
        if not (cache / "hear.npz").exists():
            return {**base, "ready": False, "spans": []}
        arrays, _meta = hear.load(cache)
        t, sc = arrays.get("t"), arrays.get("speech")
        if t is None or sc is None or t.size == 0:
            return {**base, "ready": True, "spans": []}
        spans = assets.speech_spans(t, sc, float(cfg["threshold"]), yamnet.PATCH_HOP_S,
                                    float(cfg["merge_gap_s"]), float(cfg["min_s"]), float(job["duration_s"]))
        return {**base, "ready": True, "spans": [{"t0_s": a, "t1_s": b} for a, b in spans]}

    def job_loudness(self, job_id: str) -> dict[str, Any]:
        """Integrated loudness (LUFS) of the recording's programme sound (the mix, else the game track): from
        HEAR's momentary loudness when it has run (`source: hear`), else INGEST's sampled loudness
        (`source: ingest`); null when silent or unknown."""
        from . import assets
        from .stages import hear
        job, cache = self._job_audio(job_id)
        tracks = json.loads(job["tracks_json"] or "[]")
        primary = hear.pick_tracks(tracks, job["mic_track"])[0] if tracks else None
        out = {"job_id": job_id, "track": primary["index"] if primary else None}
        if (cache / "hear.npz").exists():
            arrays, _meta = hear.load(cache)
            m = arrays.get("M")
            if m is not None and m.size:
                return {**out, "lufs": assets.integrated_lufs(m), "source": "hear"}
        lufs = primary.get("lufs") if primary else None
        ok = isinstance(lufs, (int, float)) and math.isfinite(lufs) and lufs > -70
        return {**out, "lufs": round(float(lufs), 2) if ok else None, "source": "ingest" if primary else None}
