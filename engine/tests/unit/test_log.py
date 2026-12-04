"""The engine's log line format: the app's log relies on it (app/src-tauri/src/applog.rs `engine_info_line`
skips the engine's INFO and DEBUG lines, which are already in engine-*.log, and keeps everything else)."""

import logging
import re

import pytest

from clipforge_engine import log

#: What engine_info_line matches: "YYYY-MM-DD HH:MM:SS,mmm LEVEL name: message".
LINE = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3} (INFO|WARNING) clipforge\.t: (hello|careful)$")


@pytest.fixture
def engine_logger():
    lg = logging.getLogger(log.LOGGER_NAME)
    saved = (list(lg.handlers), lg.level, lg.propagate)
    yield lg
    for h in list(lg.handlers):
        lg.removeHandler(h)
        h.close()
    lg.handlers[:], lg.level, lg.propagate = saved[0], saved[1], saved[2]


def test_log_lines_have_the_format_the_app_log_recognises(engine_logger, tmp_path, capsys):
    log.setup(tmp_path / "logs")
    engine_logger.getChild("t").info("hello")
    engine_logger.getChild("t").warning("careful")
    err = capsys.readouterr().err.splitlines()
    assert len(err) == 2 and all(LINE.match(ln) for ln in err), err
    (day_log,) = (tmp_path / "logs").glob("engine-*.log")
    assert day_log.read_text(encoding="utf-8").splitlines() == err  # the file has every line, INFO included
