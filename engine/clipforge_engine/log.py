"""Logging: stderr + logs/engine-YYYYMMDD.log, files kept 7 days (docs/02 §3).

stdout is reserved for the protocol, so nothing here ever writes to it. The app copies stderr into its
own log but skips the INFO and DEBUG lines in this format, since this file already has them
(app/src-tauri/src/applog.rs `engine_info_line`; tests/unit/test_log.py pins the format).
"""

from __future__ import annotations

import logging
import sys
import time
from pathlib import Path

LOGGER_NAME = "clipforge"
KEEP_DAYS = 7


def setup(logs_dir: Path | None, level: int = logging.INFO) -> logging.Logger:
    log = logging.getLogger(LOGGER_NAME)
    log.setLevel(level)
    for h in list(log.handlers):
        log.removeHandler(h)
        h.close()
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    err = logging.StreamHandler(sys.stderr)
    err.setFormatter(fmt)
    log.addHandler(err)
    if logs_dir is not None:
        logs_dir.mkdir(parents=True, exist_ok=True)
        prune(logs_dir)
        fh = logging.FileHandler(logs_dir / time.strftime("engine-%Y%m%d.log"), encoding="utf-8")
        fh.setFormatter(fmt)
        log.addHandler(fh)
    log.propagate = False
    return log


def prune(logs_dir: Path, keep_days: int = KEEP_DAYS, now: float | None = None) -> list[Path]:
    """Delete engine-*.log files older than keep_days. Returns what was removed."""
    cutoff = (now if now is not None else time.time()) - keep_days * 86400
    removed = []
    for f in logs_dir.glob("engine-*.log"):
        try:
            if f.stat().st_mtime < cutoff:
                f.unlink()
                removed.append(f)
        except OSError:
            pass
    return removed


def get(name: str = "") -> logging.Logger:
    return logging.getLogger(f"{LOGGER_NAME}.{name}" if name else LOGGER_NAME)
