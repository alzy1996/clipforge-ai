"""Engine entry: `python -m clipforge_engine` (the app starts this, docs/02 §3).

The protocol runs on private copies of fd 0 and fd 1 (stdio.py): a stray print from any library
lands in the log, and nothing else in the process can touch the pipe the app writes commands to.
"""

from __future__ import annotations

import argparse
import os
import sys


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="clipforge-engine")
    ap.add_argument("--data-dir", help="data folder (default %%LOCALAPPDATA%%\\com.tendigital.clipforge)")
    ap.add_argument("--profiles-dir", help="game profiles folder (default: shipped profiles)")
    ap.add_argument("--log-level", default="INFO")
    opts = ap.parse_args(argv)

    # 1) Protect the protocol channels before anything can print, load a DLL or start a thread.
    from .stdio import protect_protocol
    in_fd, out_fd = protect_protocol()

    from . import log, protocol
    from .core import Core
    from .engine import Engine
    from .errors import EngineError
    from .paths import Paths

    writer = protocol.Writer(out_fd)
    try:
        paths = Paths.make(opts.data_dir, opts.profiles_dir)
        log.setup(paths.logs, getattr(__import__("logging"), opts.log_level.upper(), 20))
        core = Core(paths, emit=lambda e, d: writer.send(protocol.event(e, d)))
    except EngineError as e:
        # Fatal start-up problem (bad profile, DB migration): tell the app, then exit.
        writer.send(protocol.event("engine.fatal", e.to_dict()))
        print(f"engine start failed: {e}", file=sys.stderr)
        return 2
    engine = Engine(core, writer)
    try:
        engine.serve(os.fdopen(in_fd, "rb"))
    finally:
        engine.stopping.set()
        core.shutdown(timeout=2.0)
    return 0


if __name__ == "__main__":
    sys.exit(main())
