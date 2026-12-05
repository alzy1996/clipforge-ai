import io
import json
import os

import pytest

from clipforge_engine import protocol
from clipforge_engine.errors import EngineError


def test_parse_valid_command():
    msg = protocol.parse_command(b'{"v":1,"id":"c17","cmd":"job.start","args":{"vod_id":"v_1"}}')
    assert msg == {"id": "c17", "cmd": "job.start", "args": {"vod_id": "v_1"}}


def test_args_default_to_empty_object():
    assert protocol.parse_command(b'{"v":1,"id":"c1","cmd":"hello"}')["args"] == {}


@pytest.mark.parametrize("line,code", [
    (b"not json", "BAD_JSON"),
    (b"\xff\xfe", "BAD_JSON"),
    (b"[1,2]", "BAD_REQUEST"),
    (b'{"v":1,"cmd":"hello"}', "BAD_REQUEST"),
    (b'{"v":1,"id":"","cmd":"hello"}', "BAD_REQUEST"),
    (b'{"v":1,"id":"c1"}', "BAD_REQUEST"),
    (b'{"v":1,"id":"c1","cmd":"x","args":[1]}', "BAD_REQUEST"),
])
def test_parse_rejects_bad_messages(line, code):
    with pytest.raises(EngineError) as e:
        protocol.parse_command(line)
    assert e.value.code == code
    assert e.value.key.startswith("err.")


def test_protocol_mismatch_keeps_request_id():
    with pytest.raises(EngineError) as e:
        protocol.parse_command(b'{"v":2,"id":"c9","cmd":"hello"}')
    assert e.value.code == "PROTOCOL_MISMATCH"
    assert e.value.msg_id == "c9"
    assert e.value.params == {"engine": 1, "got": 2}


def test_replies_and_events_carry_v1():
    ok = protocol.reply_ok("c1", {"a": 1})
    err = protocol.reply_err("c2", EngineError("VOD_STILL_RECORDING"))
    ev = protocol.event("job.progress", {"stage": "hear"})
    for m in (ok, err, ev):
        assert m["v"] == 1
    assert err["error"] == {"code": "VOD_STILL_RECORDING", "key": "err.vod_still_recording", "params": {}}


def test_encode_is_one_strict_json_line():
    data = protocol.encode(protocol.reply_ok("c1", {"x": float("nan"), "t": "عربي"}))
    assert data.endswith(b"\n") and data.count(b"\n") == 1
    obj = json.loads(data)
    assert obj["data"] == {"x": None, "t": "عربي"}  # NaN → null, UTF-8 kept


def test_encode_refuses_lines_over_1_mib():
    with pytest.raises(ValueError):
        protocol.encode(protocol.reply_ok("c1", {"blob": "x" * protocol.MAX_LINE_BYTES}))


def test_read_line_limits_and_resyncs():
    big = b"x" * (protocol.MAX_LINE_BYTES + 10) + b"\n"
    stream = io.BytesIO(big + b'{"v":1,"id":"c2","cmd":"hello"}\n')
    line, too_long = protocol.read_line(stream)
    assert too_long and line == b"x" * protocol.HEAD_BYTES  # only the head of the long line comes back
    line, too_long = protocol.read_line(stream)
    assert not too_long and json.loads(line)["id"] == "c2"
    assert protocol.read_line(stream) == (None, False)


def test_a_too_long_line_is_answered_with_its_own_id():
    """PERSIST-5: the app fails that one command at once instead of waiting 30 s for a TIMEOUT."""
    pad = "ك" * (protocol.MAX_LINE_BYTES // 2)
    big = json.dumps({"v": 1, "id": "c41", "cmd": "project.save",
                      "args": {"job_id": "j_1", "project": {"items": [{"id": "i4", "text": pad}]}}},
                     ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
    assert len(big) > protocol.MAX_LINE_BYTES
    line, too_long = protocol.read_line(io.BytesIO(big))
    assert too_long and protocol.id_in_head(line) == "c41"
    # An "id" inside args is never taken for the request's id; no id at all → None.
    assert protocol.id_in_head(b'{"v":1,"cmd":"project.save","args":{"project":{"items":[{"id":"i4"') is None
    assert protocol.id_in_head(b"x" * protocol.HEAD_BYTES) is None
    assert protocol.id_in_head(b'{"id" : "c7", "v":1') == "c7"


def test_writer_writes_whole_lines_to_fd():
    r, w = os.pipe()
    wr = protocol.Writer(w)
    wr.send(protocol.event("engine.heartbeat", {"job_id": "j_1"}))
    os.close(w)
    data = os.read(r, 1 << 16)
    os.close(r)
    assert json.loads(data) == {"v": 1, "event": "engine.heartbeat", "data": {"job_id": "j_1"}}


def test_writer_survives_closed_pipe():
    r, w = os.pipe()
    os.close(r)
    wr = protocol.Writer(w)
    wr.send(protocol.event("x", {}))  # BrokenPipe → marked closed, no exception
    assert wr.closed
    os.close(w)
