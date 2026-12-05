"""Protocol dispatcher: command → Core call → exactly one reply (docs/02 §7).

- `hello` must come first; no child process starts before it (Job Object rule, docs/02 §3).
- Commands run on short-lived threads so a `job.cancel` is never stuck behind a slow `vod.add`.
- `engine.heartbeat` goes out every 5 s, idle too (the app restarts an engine that is silent for 60 s).
- A command still running after SLOW_COMMAND_S puts every thread's stack in the log, once, so a stuck
  command leaves evidence in "Export logs" (Windows CI run 4 hung for 300 s and logged nothing).
"""

from __future__ import annotations

import sys
import threading
import time
import traceback
from typing import Any, Callable

from . import log, protocol
from .core import APP_JOB_OPTIONS, Core
from .errors import EngineError

_log = log.get("engine")
HEARTBEAT_S = 5.0
#: The slowest command that is working normally: system.hardware testing 4 encoders × 20 s, or a
#: preview proxy on a software encoder. Jobs and exports run on the heavy lane, not on command threads.
SLOW_COMMAND_S = 120.0

#: Commands from docs/02 §7 that land in later phases (not in the "App first" v0.1, docs/04).
LATER = {"clip.update": "P4", "layout.set": "P4", "marks.import": "P3"}


def _arg(args: dict[str, Any], name: str, typ: type | tuple[type, ...], required: bool = True, default: Any = None) -> Any:
    if name not in args or args[name] is None:
        if required:
            raise EngineError("BAD_ARGS", {"arg": name})
        return default
    v = args[name]
    if not isinstance(v, typ) or (isinstance(v, bool) and bool not in (typ if isinstance(typ, tuple) else (typ,))):
        raise EngineError("BAD_ARGS", {"arg": name})
    return v


class Engine:
    def __init__(self, core: Core, writer: protocol.Writer) -> None:
        self.core = core
        self.writer = writer
        self.greeted = False
        self.stopping = threading.Event()
        #: thread id → [command, message id, start (monotonic), stack already logged]
        self._running: dict[int, list[Any]] = {}
        self._running_lock = threading.Lock()
        self._hb = threading.Thread(target=self._heartbeat, name="heartbeat", daemon=True)
        self._hb.start()
        self.handlers: dict[str, Callable[[dict[str, Any]], Any]] = {
            "hello": lambda a: core.hello(_arg(a, "app_version", str, required=False)),
            "shutdown": self._shutdown,
            "system.hardware": lambda a: core.hardware(),
            "settings.get": lambda a: core.settings_get(_arg(a, "key", str)),
            "settings.set": lambda a: core.settings_set(_arg(a, "key", str), a.get("value")),
            "vod.add": lambda a: core.add_vod(_arg(a, "path", str)),
            "vod.list": lambda a: {"vods": core.list_vods()},
            "vod.remove": lambda a: core.remove_vod(_arg(a, "vod_id", str),
                                                    _arg(a, "delete_cache", bool, False, False)),
            # Jobs from the app stop before RENDER and make preview proxies (docs/02 §7.1).
            "job.start": lambda a: core.start_job(
                vod_id=_arg(a, "vod_id", str), mode=_arg(a, "mode", str, False, "both"),
                formats=_arg(a, "formats", list, False, ["16x9", "9x16"]),
                game_id=_arg(a, "game_id", str, False), mic_track=_arg(a, "mic_track", int, False),
                caption_lang=_arg(a, "caption_lang", str, False, "auto"), options=dict(APP_JOB_OPTIONS)),
            "job.cancel": lambda a: core.cancel_job(_arg(a, "job_id", str)),
            "job.resume": lambda a: core.resume_job(_arg(a, "job_id", str)),
            "job.status": lambda a: core.job_status(_arg(a, "job_id", str)),
            "job.list": lambda a: {"jobs": core.list_jobs(_arg(a, "limit", int, False, 20))},
            "clips.list": lambda a: {"clips": core.list_clips(_arg(a, "job_id", str))},
            "clip.preview": lambda a: core.clip_preview(_arg(a, "clip_id", str)),
            "clip.preview.cancel": lambda a: core.clip_preview_cancel(_arg(a, "clip_id", str)),
            "clip.words": lambda a: core.clip_words(_arg(a, "clip_id", str)),
            "labels.set": lambda a: core.set_label(_arg(a, "clip_id", str), _arg(a, "verdict", str),
                                                   _arg(a, "note", str, False)),
            # The editor's project for a scan, autosaved by the app (docs/05 §7.4).
            "project.get": lambda a: core.project_get(_arg(a, "job_id", str)),
            "project.save": lambda a: core.project_save(_arg(a, "job_id", str), _arg(a, "project", dict),
                                                        _arg(a, "history", dict, False),
                                                        _arg(a, "backup", bool, False) is True),
            "export.start": lambda a: core.start_export(_arg(a, "clip_ids", list), _arg(a, "formats", list),
                                                        _arg(a, "layout", str), _arg(a, "out_dir", str)),
            "export.cancel": lambda a: core.cancel_export(_arg(a, "batch_id", str)),
            # The montage export (docs/05 §8.8): stage the plans + sprites, then one batch on the heavy lane.
            "export.stage": lambda a: core.export_stage(_arg(a, "job_id", str)),
            "export.put": lambda a: core.export_put(_arg(a, "stage_id", str), _arg(a, "name", str),
                                                    _arg(a, "data", str), _arg(a, "part", int, False),
                                                    _arg(a, "parts", int, False)),
            "export.stage.drop": lambda a: core.export_stage_drop(_arg(a, "stage_id", str)),
            "export.timeline": lambda a: core.export_timeline(_arg(a, "stage_id", str), _arg(a, "job_id", str),
                                                              _arg(a, "rev", int), _arg(a, "formats", list),
                                                              _arg(a, "out_dir", str)),
            "export.timeline.cancel": lambda a: core.export_timeline_cancel(_arg(a, "batch_id", str)),
            # T5 audio (docs/05 §9.2): imported files, SFX made in code, the scan's speech and loudness.
            "asset.import": lambda a: core.asset_import(_arg(a, "path", str)),
            "asset.list": lambda a: core.asset_list(),
            "asset.remove": lambda a: core.asset_remove(_arg(a, "asset_id", str)),
            "sfx.list": lambda a: core.sfx_list(),
            "job.speech": lambda a: core.job_speech(_arg(a, "job_id", str)),
            "job.loudness": lambda a: core.job_loudness(_arg(a, "job_id", str)),
            "models.status": lambda a: core.models_status(),
            "models.download": lambda a: core.models_download(_arg(a, "name", str)),
            "models.cancel": lambda a: core.models_cancel(_arg(a, "name", str)),
            "logs.export": lambda a: core.logs_export(),
        }

    # --- loop ---------------------------------------------------------------
    def serve(self, stream) -> None:
        """Read commands until stdin EOF or `shutdown`."""
        while not self.stopping.is_set():
            line, too_long = protocol.read_line(stream)
            if line is None:
                _log.info("stdin closed — stopping")
                return
            if too_long:
                # Answer the request that was too long when its id can be read (the app then fails that
                # command at once); else id null, logged by the app.
                self.writer.send(protocol.reply_err(protocol.id_in_head(line), EngineError(
                    "LINE_TOO_LONG", {"max_bytes": protocol.MAX_LINE_BYTES})))
                continue
            if not line.strip():
                continue
            try:
                msg = protocol.parse_command(line)
            except EngineError as e:
                self.writer.send(protocol.reply_err(getattr(e, "msg_id", None), e))
                continue
            self.dispatch(msg)

    def dispatch(self, msg: dict[str, Any]) -> None:
        cmd, msg_id = msg["cmd"], msg["id"]
        if cmd == "hello":
            self.greeted = True
            self._reply(msg_id, cmd, msg["args"])
            return
        if not self.greeted:
            self.writer.send(protocol.reply_err(msg_id, EngineError("HELLO_REQUIRED")))
            return
        if cmd == "shutdown":
            self._reply(msg_id, cmd, msg["args"])
            return
        threading.Thread(target=self._reply, args=(msg_id, cmd, msg["args"]), name=f"cmd-{cmd}", daemon=True).start()

    def _reply(self, msg_id: str, cmd: str, args: dict[str, Any]) -> None:
        me = threading.get_ident()
        with self._running_lock:
            self._running[me] = [cmd, msg_id, time.monotonic(), False]
        try:
            if cmd in LATER:
                raise EngineError("NOT_IMPLEMENTED", {"cmd": cmd, "phase": LATER[cmd]})
            fn = self.handlers.get(cmd)
            if fn is None:
                raise EngineError("UNKNOWN_COMMAND", {"cmd": cmd})
            self.writer.send(protocol.reply_ok(msg_id, fn(args)))
        except EngineError as e:
            self.writer.send(protocol.reply_err(msg_id, e))
        except Exception as e:  # noqa: BLE001
            _log.exception("command %s crashed", cmd)
            self.writer.send(protocol.reply_err(msg_id, EngineError("INTERNAL", detail=repr(e))))
        finally:
            with self._running_lock:
                self._running.pop(me, None)

    def report_slow(self, now: float | None = None) -> list[str]:
        """Log every thread's stack once for each command running SLOW_COMMAND_S or longer.
        Returns the commands it reported (called from the heartbeat thread)."""
        now = time.monotonic() if now is None else now
        with self._running_lock:
            slow = [e for e in self._running.values() if not e[3] and now - e[2] >= SLOW_COMMAND_S]
            for e in slow:
                e[3] = True
        if not slow:
            return []
        names = {t.ident: t.name for t in threading.enumerate()}
        stacks = "".join(f"--- thread {names.get(ident, ident)}\n" + "".join(traceback.format_stack(frame))
                         for ident, frame in sys._current_frames().items())
        for cmd, msg_id, t0, _ in slow:
            _log.warning("command %s (id %s) still running after %.0f s; every thread's stack:\n%s",
                         cmd, msg_id, now - t0, stacks)
        return [e[0] for e in slow]

    def _shutdown(self, _args: dict[str, Any]) -> dict[str, Any]:
        self.stopping.set()
        return {"stopping": True}

    def _heartbeat(self) -> None:
        while not self.stopping.wait(HEARTBEAT_S):
            try:
                self.writer.send(protocol.event("engine.heartbeat", self.core.heartbeat()))
            except Exception:  # noqa: BLE001 — a closed pipe ends the loop below on stdin EOF anyway
                _log.debug("heartbeat not sent", exc_info=True)
            try:
                self.report_slow()
            except Exception:  # noqa: BLE001 — a diagnostic must never stop the heartbeat
                _log.debug("slow-command report failed", exc_info=True)
