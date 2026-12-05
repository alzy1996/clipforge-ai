"""Staging for the montage export (engine/clipforge_engine/staging.py, docs/05 §8.8 "Protocol")."""

from __future__ import annotations

import base64
import json

import pytest

from clipforge_engine import staging
from clipforge_engine.errors import EngineError
from clipforge_engine.staging import Stages

PNG = staging.PNG_MAGIC + b"rest of a png"


def b64(b: bytes) -> str:
    return base64.b64encode(b).decode("ascii")


def code(fn, *a, **kw) -> tuple[str, dict]:
    with pytest.raises(EngineError) as e:
        fn(*a, **kw)
    return e.value.code, e.value.params


def test_put_then_read_and_png_check(tmp_path):
    st = Stages(tmp_path / "stage")
    sid = st.create("j_1")["stage_id"]
    assert sid.startswith("s_") and (tmp_path / "stage" / sid).is_dir()
    assert st.put(sid, "plan_16x9.json", b64(b'{"v": 1}')) == {"bytes": 8}
    assert st.put(sid, "t16x9_blank.png", b64(PNG)) == {"bytes": len(PNG)}
    s = st.get(sid)
    assert st.read_json(s, "plan_16x9.json") == {"v": 1}
    assert st.check_png(s, "t16x9_blank.png") and s.bytes == 8 + len(PNG)
    # a put of the same name replaces it (the byte count follows)
    st.put(sid, "plan_16x9.json", b64(b"{}"))
    assert st.get(sid).bytes == 2 + len(PNG) and st.read_json(s, "plan_16x9.json") == {}
    st.put(sid, "notpng.png", b64(b"GIF89a"))
    assert not st.check_png(s, "notpng.png")
    assert code(st.read_json, s, "gfx_16x9.json") == ("PLAN_INVALID", {"path": "gfx_16x9.json", "why": "not staged"})
    st.put(sid, "bad.json", b64(b"{oops"))
    assert code(st.read_json, s, "bad.json")[1]["why"] == "not JSON"


@pytest.mark.parametrize("name", ["Plan.json", "../x.json", "a/b.png", "x.txt", "x" * 65 + ".png", ".json"])
def test_bad_names_are_refused(tmp_path, name):
    st = Stages(tmp_path)
    sid = st.create("j")["stage_id"]
    assert code(st.put, sid, name, b64(b"x")) == ("BAD_ARGS", {"arg": "name"})


def test_data_limits(tmp_path, monkeypatch):
    st = Stages(tmp_path)
    sid = st.create("j")["stage_id"]
    assert code(st.put, sid, "a.json", "x" * (staging.MAX_DATA_CHARS + 1)) == ("BAD_ARGS", {"arg": "data"})
    assert code(st.put, sid, "a.json", "not base64!") == ("BAD_ARGS", {"arg": "data"})
    assert code(st.put, "s_nope", "a.json", b64(b"{}"))[0] == "NOT_FOUND"
    monkeypatch.setattr(staging, "MAX_STAGE_BYTES", 10)
    st.put(sid, "a.json", b64(b"12345678"))
    assert code(st.put, sid, "b.json", b64(b"123"))[1] == {"arg": "data", "why": "stage_full"}
    st.put(sid, "a.json", b64(b"1234567890"))                # replacing within the limit is fine


def test_parts_arrive_in_order_and_join(tmp_path):
    st = Stages(tmp_path)
    sid = st.create("j")["stage_id"]
    doc = json.dumps({"video": list(range(5000))}).encode()
    chunks = [doc[i:i + 7000] for i in range(0, len(doc), 7000)]
    assert code(st.put, sid, "plan_9x16.json", b64(chunks[1]), part=1, parts=len(chunks))[1] == \
        {"arg": "part", "expected": 0}
    for i, c in enumerate(chunks):
        r = st.put(sid, "plan_9x16.json", b64(c), part=i, parts=len(chunks))
        if i < len(chunks) - 1:
            assert not st.has(st.get(sid), "plan_9x16.json")
    assert r == {"bytes": len(doc)}
    assert st.read_json(st.get(sid), "plan_9x16.json")["video"][-1] == 4999
    assert st.get(sid).bytes == len(doc)
    assert code(st.put, sid, "x.json", b64(b"1"), part=2, parts=2)[1] == {"arg": "part"}
    assert code(st.put, sid, "x.json", b64(b"1"), part=0, parts=0)[1] == {"arg": "parts"}


def test_freeze_blocks_puts_and_drops_until_released(tmp_path):
    st = Stages(tmp_path)
    sid = st.create("j_1")["stage_id"]
    st.put(sid, "a.json", b64(b"1"), part=0, parts=2)
    assert code(st.freeze, sid, "j_1", "m_1")[1] == {"arg": "stage_id", "why": "incomplete", "name": "a.json"}
    st.put(sid, "a.json", b64(b"2"), part=1, parts=2)
    assert code(st.freeze, sid, "j_2", "m_1")[1]["why"] == "another job"
    s = st.freeze(sid, "j_1", "m_1")
    assert s.batch_id == "m_1"
    assert code(st.put, sid, "b.json", b64(b"1"))[0] == "BUSY"
    assert code(st.drop, sid)[0] == "BUSY"
    assert code(st.freeze, sid, "j_1", "m_2")[0] == "BUSY"
    st.unfreeze(sid)                                         # a refused Start: the app may retry
    st.freeze(sid, "j_1", "m_2")
    st.release(sid)
    assert not s.dir.exists() and code(st.get, sid)[0] == "NOT_FOUND"


def test_drop_sweep_and_clear_all(tmp_path):
    st = Stages(tmp_path / "stage")
    a = st.create("j")["stage_id"]
    b = st.create("j")["stage_id"]
    c = st.create("j")["stage_id"]
    assert st.drop(a) == {"stage_id": a, "dropped": True} and not (tmp_path / "stage" / a).exists()
    st.freeze(c, "j", "m_1")
    old = st.get(b).touched
    assert st.sweep(now=old + staging.MAX_IDLE_S - 1) == []
    assert st.sweep(now=old + staging.MAX_IDLE_S + 1) == [b]      # never the frozen one
    assert st.has(st.get(c), "x.json") is False
    (tmp_path / "stage" / "s_left_over").mkdir()
    assert st.clear_all() == 2 and list((tmp_path / "stage").iterdir()) == []
