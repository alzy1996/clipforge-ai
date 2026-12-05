"""tools/dev_bridge.py unmasks client frames with one big-integer XOR (docs/05 §8.8): a 700 KB
export.put must not crawl through a per-byte loop in dev and e2e."""

from __future__ import annotations

import importlib.util
import io
import os
import struct
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
_spec = importlib.util.spec_from_file_location("dev_bridge_unmask", ROOT / "tools" / "dev_bridge.py")
db = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(db)


def masked_frame(payload: bytes, mask: bytes, op: int = 0x1, fin: bool = True) -> bytes:
    n = len(payload)
    head = bytes([(0x80 if fin else 0) | op])
    if n < 126:
        head += bytes([0x80 | n])
    elif n < 65536:
        head += bytes([0x80 | 126]) + struct.pack(">H", n)
    else:
        head += bytes([0x80 | 127]) + struct.pack(">Q", n)
    body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    return head + mask + body


def test_unmask_matches_the_byte_loop_for_every_length_mod_4():
    mask = b"\x9a\x01\xfe\x33"
    for n in range(0, 13):
        data = os.urandom(n)
        want = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        assert db._unmask(data, mask) == want, n


def test_a_700_kb_masked_frame_reads_fast_and_exact():
    payload = os.urandom(700_003)
    mask = b"\x12\x34\x56\x78"
    frame = masked_frame(payload, mask)
    t0 = time.monotonic()
    op, data = db.ws_read(io.BytesIO(frame))
    assert time.monotonic() - t0 < 0.5
    assert op == 0x1 and data == payload


def test_fragments_join():
    mask = b"\x01\x02\x03\x04"
    frames = masked_frame(b"hello ", mask, fin=False) + masked_frame(b"world", mask, op=0x0)
    assert db.ws_read(io.BytesIO(frames)) == (0x1, b"hello world")
