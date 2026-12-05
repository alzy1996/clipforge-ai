"""The 10 looks (docs/05 §9.1 "Looks"): committed 33³ .cube files equal to what looks.py makes, byte for byte."""

from __future__ import annotations

import hashlib

from clipforge_engine import looks
from clipforge_engine.core import load_catalog


def test_committed_cube_files_are_byte_exact():
    for lid in looks.LOOKS:
        want = looks.cube_bytes(lid)
        got = looks.cube_path(lid).read_bytes()
        if got != want:
            # Report hashes and the first differing line, never the 1 MB strings: pytest's diff of them
            # ran for over an hour on Windows (CRLF checkout before .gitattributes).
            gl, wl = got.splitlines(), want.splitlines()
            i = next((k for k, (a, b) in enumerate(zip(gl, wl)) if a != b), min(len(gl), len(wl)))
            raise AssertionError(
                f"{lid}.cube differs from looks.py (run python -m clipforge_engine.looks): "
                f"sha256 {hashlib.sha256(got).hexdigest()[:12]} != {hashlib.sha256(want).hexdigest()[:12]}, "
                f"CR in file: {b'\r' in got}, first differing line {i}: {gl[i:i+1]!r} vs {wl[i:i+1]!r}")


def test_cube_shape_and_catalog():
    cat = load_catalog()["looks"]
    assert list(looks.LOOKS) == [k["id"] for k in cat["kinds"]] and cat["size"] == looks.SIZE == 33
    lines = looks.cube_text("warm").splitlines()
    assert lines[1] == "LUT_3D_SIZE 33" and len(lines) == 4 + 33 ** 3
    vals = [float(v) for ln in lines[4:] for v in ln.split()]
    assert min(vals) >= 0 and max(vals) <= 1
    assert b"\r" not in looks.cube_bytes("noir")
    # red varies fastest: line 2 is (r = 1/32, g = 0, b = 0) through the look
    assert lines[5] == " ".join(f"{max(0.0, min(1.0, v)):.6f}" for v in looks.warm(1 / 32, 0.0, 0.0))


def test_looks_are_distinct_and_noir_is_grey():
    digests = {hashlib.sha256(looks.cube_bytes(lid)).hexdigest() for lid in looks.LOOKS}
    assert len(digests) == len(looks.LOOKS)
    for r, g, b in ((0.1, 0.5, 0.9), (0.8, 0.2, 0.3)):
        y = looks.noir(r, g, b)
        assert y[0] == y[1] == y[2]
