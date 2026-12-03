"""Protocol dispatcher: command → Core call → exactly one reply (docs/02 §7).

- `hello` must come first; no child process starts before it (Job Object rule, docs/02 §3).
- Commands run on short-lived threads so a `job.cancel` is never stuck behind a slow `vod.add`.
- While a job runs, `engine.heartbeat` goes out every 5 s (the app restarts a silent engine).
"""

from __future__ import annotations

import threading
from typing import Any, Callable

from . import log, protocol
from .core import Core
from .errors import EngineError

_log = log.get("engine")
HEARTBEAT_S = 5.0

#: Commands from docs/02 §7 that land in later phases.
LATER = {
    "models.status": "P2-6", "models.download": "P2-6", "models.cancel": "P2-6",
    "vod.remove": "P4", "clip.update": "P4", "clip.preview": "P4", "layout.set": "P4",
    "export.start": "P4", "export.cancel": "P4", "marks.import": "P3", "logs.export": "P4",
}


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
            "job.start": lambda a: core.start_job(
                vod_id=_arg(a, "vod_id", str), mode=_arg(a, "mode", str, False, "both"),
                formats=_arg(a, "formats", list, False, ["16x9", "9x16"]),
                game_id=_arg(a, "game_id", str, False), mic_track=_arg(a, "mic_track", int, False),
                caption_lang=_arg(a, "caption_lang", str, False, "auto")),
            "job.cancel": lambda a: core.cancel_job(_arg(a, "job_id", str)),
            "job.resume": lambda a: core.resume_job(_arg(a, "job_id", str)),
            "job.status": lambda a: core.job_status(_arg(a, "job_id", str)),
            "clips.list": lambda a: {"clips": core.list_clips(_arg(a, "job_id", str))},
            "labels.set": lambda a: core.set_label(_arg(a, "clip_id", str), _arg(a, "verdict", str),
                                                   _arg(a, "note", str, False)),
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
                self.writer.send(protocol.reply_err(None, EngineError("LINE_TOO_LONG",
                                                                      {"max_bytes": protocol.MAX_LINE_BYTES})))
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

    def _shutdown(self, _args: dict[str, Any]) -> dict[str, Any]:
        self.stopping.set()
        return {"stopping": True}

    def _heartbeat(self) -> None:
        while not self.stopping.wait(HEARTBEAT_S):
            busy = self.core.busy
            if busy:
                self.writer.send(protocol.event("engine.heartbeat", busy))
