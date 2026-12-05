"""Editor projects saved by the engine (docs/05 §7.4): project.get / project.save, table `projects`.

No media: the vod and job rows are inserted directly, like test_app_commands.py does.
"""

from __future__ import annotations

import io
import json
import re
import threading
import time
from typing import Any

import pytest

from clipforge_engine import protocol
from clipforge_engine.core import PROJECT_MAX_BYTES, PROJECT_VERSION, Core
from clipforge_engine.engine import Engine
from clipforge_engine.errors import EngineError
from clipforge_engine.util import utc_now

UTC_MS = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")  # util.utc_now
EMPTY = {"project": None, "rev": 0, "history": None, "updated_at": None}


def _job(core: Core, job_id: str = "j_p1", vod_id: str = "v_p1") -> str:
    """A done scan: one vod row + one job row (the recording file is never opened here)."""
    now = utc_now()
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, tracks_json, created_at, "
                   "updated_at) VALUES (?,?,?,100,600,'[]',?,?)", (vod_id, f"sha256:{vod_id}", f"/rec/{vod_id}.mp4",
                                                                  now, now))
    core.store.run("INSERT INTO jobs (id, vod_id, mode, formats_json, profile_id, profile_version, tier, "
                   "engine_version, status, created_at) VALUES (?,?,'both','[\"16x9\"]','generic',1,'T1','0','done',?)",
                   (job_id, vod_id, now))
    return job_id


def _project(job_id: str, text: str = "Nice shot") -> dict[str, Any]:
    """A small v1 project in the shape of app/src/editor/model/types.ts: MEDIA 1 with one clip, TEXT 1."""
    return {
        "v": 1, "jobId": job_id, "vodId": "v_p1", "fps": 30, "aspect": "16x9",
        "tracks": [{"id": "t1", "kind": "media", "n": 1, "main": True, "hidden": False, "locked": False},
                   {"id": "t2", "kind": "text", "n": 1, "main": False, "hidden": False, "locked": False}],
        "items": [{"id": "i3", "kind": "media", "trackId": "t1", "start": 0, "dur": 240, "clipId": "c_1",
                   "srcIn": 12.5, "speed": 1, "volume": 1, "muted": False},
                  {"id": "i4", "kind": "text", "trackId": "t2", "start": 30, "dur": 90, "text": text,
                   "style": {"font": "Cairo", "size": 72}, "x": 0.5, "y": 0.8}],
        "nextId": 5,
    }


def _history(n: int) -> dict[str, Any]:
    return {"past": [{"label": f"step {i}"} for i in range(n)], "future": []}


def _code(fn, *args) -> tuple[str, dict]:
    with pytest.raises(EngineError) as e:
        fn(*args)
    return e.value.code, e.value.params


# --- schema --------------------------------------------------------------------------------------
def test_migration_adds_the_projects_table_tied_to_its_job(core):
    cols = {r["name"]: r for r in core.store.all("PRAGMA table_info(projects)")}
    assert list(cols) == ["job_id", "project_json", "history_json", "rev", "updated_at"]
    assert cols["job_id"]["pk"] == 1 and cols["project_json"]["notnull"] == 1 and cols["history_json"]["notnull"] == 0
    assert cols["rev"]["notnull"] == 1 and cols["rev"]["dflt_value"] == "0"
    fk = core.store.all("PRAGMA foreign_key_list(projects)")
    assert [(f["table"], f["from"], f["to"], f["on_delete"]) for f in fk] == [("jobs", "job_id", "id", "CASCADE")]


# --- get / save ----------------------------------------------------------------------------------
def test_a_scan_never_saved_reads_as_empty(core):
    assert core.project_get(_job(core)) == EMPTY


def test_round_trip_keeps_the_project_exactly_and_rev_goes_up_by_one(core):
    job = _job(core)
    p = _project(job, text="لقطة رائعة")                      # Arabic text survives as typed
    r1 = core.project_save(job, p)
    assert r1["rev"] == 1 and UTC_MS.match(r1["updated_at"])
    assert core.project_get(job) == {"project": p, "rev": 1, "history": None, "updated_at": r1["updated_at"]}
    p2 = {**p, "aspect": "9x16", "nextId": 6}
    revs = [core.project_save(job, p2)["rev"] for _ in range(3)]
    assert revs == [2, 3, 4]
    got = core.project_get(job)
    assert got["project"] == p2 and got["rev"] == 4
    assert core.store.one("SELECT COUNT(*) AS n FROM projects")["n"] == 1   # one row per job (upsert)


def test_history_is_optional_stored_and_each_save_replaces_it(core):
    job = _job(core)
    h = _history(3)
    core.project_save(job, _project(job), h)
    assert core.project_get(job)["history"] == h
    core.project_save(job, _project(job))                                   # no history: none kept
    assert core.project_get(job)["history"] is None
    core.project_save(job, _project(job), {})
    assert core.project_get(job)["history"] == {}


def test_two_scans_keep_their_own_project(core):
    a, b = _job(core, "j_a", "v_a"), _job(core, "j_b", "v_b")
    core.project_save(a, _project(a, "A"))
    core.project_save(b, _project(b, "B"))
    core.project_save(b, _project(b, "B2"))
    assert core.project_get(a)["project"]["items"][1]["text"] == "A" and core.project_get(a)["rev"] == 1
    assert core.project_get(b)["project"]["items"][1]["text"] == "B2" and core.project_get(b)["rev"] == 2


def test_unknown_job_is_not_found(core):
    _job(core)
    assert _code(core.project_get, "j_nope") == ("NOT_FOUND", {"what": "job", "id": "j_nope"})
    assert _code(core.project_save, "j_nope", _project("j_nope")) == ("NOT_FOUND", {"what": "job", "id": "j_nope"})
    assert core.store.one("SELECT COUNT(*) AS n FROM projects")["n"] == 0


@pytest.mark.parametrize("change", [
    {"v": PROJECT_VERSION + 1}, {"v": 0}, {"v": -1}, {"v": "1"}, {"v": True}, {"v": 1.0}, {"v": 2.0}, {"v": None},
    {"jobId": "j_other"}, {"jobId": None},
    {"tracks": None}, {"tracks": {}}, {"items": None}, {"items": "i1"},
])
def test_bad_project_is_refused_and_nothing_changes(core, change):
    job = _job(core)
    first = core.project_save(job, _project(job))
    bad = {**_project(job, "changed"), **change}
    assert _code(core.project_save, job, bad) == ("BAD_ARGS", {"arg": "project"})
    assert core.project_get(job) == {"project": _project(job), "rev": 1, "history": None,
                                     "updated_at": first["updated_at"]}


@pytest.mark.parametrize("project", [None, [], "project", 1])
def test_a_project_that_is_not_an_object_is_refused(core, project):
    assert _code(core.project_save, _job(core), project) == ("BAD_ARGS", {"arg": "project"})


@pytest.mark.parametrize("history", [[], "h", 3, True])
def test_a_history_that_is_not_an_object_is_refused(core, history):
    job = _job(core)
    assert _code(core.project_save, job, _project(job), history) == ("BAD_ARGS", {"arg": "history"})
    assert core.project_get(job) == EMPTY


def test_nan_is_not_json_and_is_refused(core):
    job = _job(core)
    p = _project(job)
    p["items"][0]["srcIn"] = float("nan")
    assert _code(core.project_save, job, p) == ("BAD_ARGS", {"arg": "project"})
    assert _code(core.project_save, job, _project(job), {"t": float("inf")}) == ("BAD_ARGS", {"arg": "history"})


def _sized(job: str, n_bytes: int) -> dict[str, Any]:
    """A project whose compact UTF-8 JSON is exactly n_bytes (padded in the text item, 2 bytes per letter)."""
    p = _project(job, "")
    base = len(json.dumps(p, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    pad = n_bytes - base
    p["items"][1]["text"] = "ع" * (pad // 2) + "x" * (pad % 2)
    assert len(json.dumps(p, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) == n_bytes
    return p


def test_size_limit_counts_utf8_bytes_of_project_and_history_together(core):
    job = _job(core)
    assert core.project_save(job, _sized(job, PROJECT_MAX_BYTES))["rev"] == 1          # exactly the limit: ok
    assert _code(core.project_save, job, _sized(job, PROJECT_MAX_BYTES + 1)) == ("BAD_ARGS", {"arg": "project"})
    h = {"past": []}                                                                   # 11 bytes of JSON
    assert core.project_save(job, _sized(job, PROJECT_MAX_BYTES - 11), h)["rev"] == 2
    assert _code(core.project_save, job, _sized(job, PROJECT_MAX_BYTES - 10), h) == ("BAD_ARGS", {"arg": "history"})
    assert core.project_get(job)["rev"] == 2


def test_the_biggest_save_still_fits_one_protocol_line(core):
    job = _job(core)
    h = {"past": [], "future": []}
    hb = len(json.dumps(h, separators=(",", ":")).encode("utf-8"))
    core.project_save(job, _sized(job, PROJECT_MAX_BYTES - hb), h)
    line = protocol.encode(protocol.reply_ok("c999999", core.project_get(job)))
    assert len(line) < protocol.MAX_LINE_BYTES


# --- lifetime --------------------------------------------------------------------------------------
def test_project_survives_an_engine_restart(paths, core):
    job = _job(core)
    core.project_save(job, _project(job), _history(2))
    saved = core.project_save(job, _project(job, "again"), _history(4))
    core.shutdown()
    c2 = Core(paths)
    try:
        assert c2.project_get(job) == {"project": _project(job, "again"), "rev": 2, "history": _history(4),
                                       "updated_at": saved["updated_at"]}
        assert c2.project_save(job, _project(job))["rev"] == 3
    finally:
        c2.shutdown()


def test_removing_the_recording_removes_its_projects(core):
    job = _job(core)
    other = _job(core, "j_keep", "v_keep")
    core.project_save(job, _project(job), _history(1))
    core.project_save(other, _project(other))
    assert core.remove_vod("v_p1") == {"vod_id": "v_p1", "removed": True}
    assert core.store.all("SELECT job_id FROM projects") == [{"job_id": "j_keep"}]
    assert _code(core.project_get, job)[0] == "NOT_FOUND"


# --- over the protocol -------------------------------------------------------------------------------
class Lines:
    """The engine's output as the app reads it: each message through protocol.encode, one JSON line."""

    def __init__(self) -> None:
        self.msgs: list[dict] = []
        self._cv = threading.Condition()

    def send(self, msg: dict) -> None:
        line = protocol.encode(msg)
        with self._cv:
            self.msgs.append(json.loads(line))
            self._cv.notify_all()

    def replies(self, ids: list[str], timeout: float = 10.0) -> dict[str, dict]:
        end = time.monotonic() + timeout
        with self._cv:
            while True:
                got = {m["id"]: m for m in self.msgs if "event" not in m}
                if all(i in got for i in ids):
                    return got
                left = end - time.monotonic()
                if left <= 0:
                    raise AssertionError(f"no reply to {[i for i in ids if i not in got]}")
                self._cv.wait(left)


def _cmd(msg_id: str, cmd: str, args: dict | None = None) -> bytes:
    return json.dumps({"v": 1, "id": msg_id, "cmd": cmd, "args": args or {}}, ensure_ascii=False).encode() + b"\n"


def test_project_commands_over_json_lines(core):
    job = _job(core)
    out = Lines()
    eng = Engine(core, out)  # type: ignore[arg-type]  # Lines stands in for protocol.Writer
    try:
        def talk(*cmds: bytes) -> dict[str, dict]:
            eng.serve(io.BytesIO(b"".join(cmds)))
            return out.replies([json.loads(c)["id"] for c in cmds])

        r = talk(_cmd("h1", "hello", {"app_version": "0.1.0"}))
        assert r["h1"]["ok"]
        r = talk(_cmd("g1", "project.get", {"job_id": job}),
                 _cmd("s1", "project.save", {"job_id": job, "project": "not an object"}),
                 _cmd("s2", "project.save", {"project": _project(job)}),
                 _cmd("s3", "project.save", {"job_id": job, "project": _project(job), "history": []}),
                 _cmd("s4", "project.save", {"job_id": "j_nope", "project": _project("j_nope")}),
                 _cmd("s5", "project.save", {"job_id": job, "project": {**_project(job), "v": PROJECT_VERSION + 1}}),
                 _cmd("g2", "project.get", {}))
        assert r["g1"]["data"] == EMPTY
        assert r["s1"]["error"] == {"code": "BAD_ARGS", "key": "err.bad_args", "params": {"arg": "project"}}
        assert r["s2"]["error"]["params"] == {"arg": "job_id"}
        assert r["s3"]["error"]["params"] == {"arg": "history"}
        assert r["s4"]["error"] == {"code": "NOT_FOUND", "key": "err.not_found",
                                    "params": {"what": "job", "id": "j_nope"}}
        assert r["s5"]["error"]["params"] == {"arg": "project"}
        assert r["g2"]["error"]["params"] == {"arg": "job_id"}

        p = _project(job, "لقطة")
        r = talk(_cmd("s6", "project.save", {"job_id": job, "project": p, "history": _history(2)}))
        assert r["s6"]["ok"] and r["s6"]["data"]["rev"] == 1
        r = talk(_cmd("s7", "project.save", {"job_id": job, "project": p, "history": None}))
        assert r["s7"]["data"]["rev"] == 2
        r = talk(_cmd("g3", "project.get", {"job_id": job}))
        assert r["g3"]["data"] == {"project": p, "rev": 2, "history": None, "updated_at": r["s7"]["data"]["updated_at"]}
    finally:
        eng.stopping.set()


# --- T2 review fixes ----------------------------------------------------------------------------------
def test_backup_keeps_the_row_it_replaces_and_goes_with_its_recording(core):
    """PERSIST-3: the app asks for a backup on its first save after it could not open the saved project."""
    cols = [r["name"] for r in core.store.all("PRAGMA table_info(project_backups)")]
    assert cols == ["id", "job_id", "project_json", "history_json", "rev", "updated_at", "backed_up_at"]
    fk = core.store.all("PRAGMA foreign_key_list(project_backups)")
    assert [(f["table"], f["from"], f["to"], f["on_delete"]) for f in fk] == [("jobs", "job_id", "id", "CASCADE")]

    job = _job(core)
    assert core.project_save(job, _project(job), backup=True)["rev"] == 1      # nothing to back up yet
    assert core.store.all("SELECT * FROM project_backups") == []
    newer = {**_project(job, "from a newer app"), "futureField": [1, 2]}
    first = core.project_save(job, newer, _history(3))
    core.project_save(job, _project(job, "rebuilt"), backup=True)
    rows = core.store.all("SELECT job_id, project_json, history_json, rev, updated_at, backed_up_at FROM project_backups")
    assert len(rows) == 1
    assert json.loads(rows[0]["project_json"]) == newer and json.loads(rows[0]["history_json"]) == _history(3)
    assert (rows[0]["job_id"], rows[0]["rev"], rows[0]["updated_at"]) == (job, 2, first["updated_at"])
    assert UTC_MS.match(rows[0]["backed_up_at"])
    assert core.project_get(job)["project"] == _project(job, "rebuilt")       # the save itself is normal
    core.project_save(job, _project(job, "next"))                              # no backup unless asked
    assert len(core.store.all("SELECT id FROM project_backups")) == 1
    core.remove_vod("v_p1")
    assert core.store.all("SELECT id FROM project_backups") == []


def test_a_lone_surrogate_is_bad_args_not_a_crash(core):
    """PERSIST-6: JSON.stringify can write half a UTF-16 pair; that is bad data, not an engine fault."""
    job = _job(core)
    assert _code(core.project_save, job, _project(job, "ab\ud83d")) == ("BAD_ARGS", {"arg": "project"})
    assert _code(core.project_save, job, _project(job), {"past": ["\udc00"]}) == ("BAD_ARGS", {"arg": "history"})
    assert core.project_get(job) == EMPTY


def test_backup_arg_and_a_too_long_line_over_json_lines(core):
    """PERSIST-5: a save line over 1 MiB is answered with its own id at once (LINE_TOO_LONG)."""
    job = _job(core)
    out = Lines()
    eng = Engine(core, out)  # type: ignore[arg-type]
    try:
        def talk(*cmds: bytes) -> dict[str, dict]:
            eng.serve(io.BytesIO(b"".join(cmds)))
            return out.replies([json.loads(c)["id"] for c in cmds if len(c) <= protocol.MAX_LINE_BYTES]
                               + [i for i in ("big1",) if any(len(c) > protocol.MAX_LINE_BYTES for c in cmds)])

        assert talk(_cmd("h1", "hello", {"app_version": "0.1.0"}))["h1"]["ok"]
        r = talk(_cmd("b1", "project.save", {"job_id": job, "project": _project(job), "backup": "yes"}),
                 _cmd("b2", "project.save", {"job_id": job, "project": _project(job), "backup": True}))
        assert r["b1"]["error"]["params"] == {"arg": "backup"}
        assert r["b2"]["ok"] and r["b2"]["data"]["rev"] == 1
        big = _cmd("big1", "project.save", {"job_id": job, "project": _project(job, "ع" * (protocol.MAX_LINE_BYTES // 2))})
        assert len(big) > protocol.MAX_LINE_BYTES
        r = talk(big, _cmd("g1", "project.get", {"job_id": job}))
        assert r["big1"]["error"] == {"code": "LINE_TOO_LONG", "key": "err.protocol",
                                      "params": {"max_bytes": protocol.MAX_LINE_BYTES}}
        assert r["g1"]["data"]["rev"] == 1                                      # the stream stayed in step
    finally:
        eng.stopping.set()


# --- project versions (docs/05 §8.2: one bump per phase; v2 = T3, v3 = T4, v4 = T5, v5 = T6) ---------------
def test_every_version_up_to_project_version_is_kept_as_given(core):
    job = _job(core)
    for v in range(1, PROJECT_VERSION + 1):
        p = {**_project(job), "v": v, "transitions": [], "fadeIn": None, "fadeOut": None}
        core.project_save(job, p)
        assert core.project_get(job)["project"] == p
    assert PROJECT_VERSION == 5


def test_project_version_matches_the_app():
    """The engine's newest version is the app's PROJECT_VERSION (app/src/editor/model/types.ts)."""
    from pathlib import Path
    types_ts = Path(__file__).resolve().parents[3] / "app" / "src" / "editor" / "model" / "types.ts"
    m = re.search(r"PROJECT_VERSION\s*=\s*(\d+)", types_ts.read_text(encoding="utf-8"))
    assert m, "PROJECT_VERSION not found in types.ts"
    assert int(m.group(1)) == PROJECT_VERSION
