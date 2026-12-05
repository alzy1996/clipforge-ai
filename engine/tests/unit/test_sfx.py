"""T5 SFX made in code (docs/05 §9.2): length, peak and loudness within tolerance, never byte hashes
(numpy's sin / exp may differ by an ulp across OSes)."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import sfx
from clipforge_engine.core import load_catalog

from tests.conftest import needs_ffmpeg

CFG = load_catalog()["sfx"]
KINDS = {k["id"]: float(k["dur_s"]) for k in CFG["kinds"]}
#: ebur128 integrated loudness measured on the dev host (n6.1.1) for SFX_V 1; ±1.5 LU allowed. hit (0.35 s) is
#: shorter than one 400 ms gating block, so it has none.
LUFS = {"whoosh": -13.0, "riser": -12.3, "boom": -13.2, "hit": None}


def test_catalog_lists_the_four_kinds_three_variants():
    assert KINDS == {"whoosh": 0.6, "hit": 0.35, "riser": 2.0, "boom": 1.5}
    assert (CFG["rate"], CFG["peak_dbfs"], CFG["variants"]) == (44100, -3, 3)
    assert set(sfx.MAKERS) == set(KINDS)


@pytest.mark.parametrize("kind", sorted(KINDS))
def test_each_sfx_has_its_length_peak_and_quiet_edges(kind):
    rate = CFG["rate"]
    outs = [sfx.make(kind, v, CFG) for v in (1, 2, 3)]
    for x in outs:
        assert x.shape == (round(KINDS[kind] * rate), 2)
        assert np.isfinite(x).all()
        assert 20 * np.log10(np.abs(x).max()) == pytest.approx(-3.0, abs=0.01)
        assert np.abs(x[0]).max() < 1e-3 and np.abs(x[-1]).max() < 1e-3  # faded edges: no click
        q = sfx.to_pcm16(x)
        assert 20 * np.log10(np.abs(q.astype(np.int32)).max() / 32767) == pytest.approx(-3.0, abs=0.01)
    # same seed → same sound (to float tolerance); the three variants differ
    assert np.allclose(outs[0], sfx.make(kind, 1, CFG), atol=1e-9)
    assert not np.allclose(outs[0], outs[1], atol=1e-3) and not np.allclose(outs[1], outs[2], atol=1e-3)


def test_whoosh_pans_left_to_right_and_sits_in_its_band():
    x = sfx.make("whoosh", 1, CFG)
    n = x.shape[0]
    first, last = x[: n // 4], x[-n // 4:]
    assert np.sqrt((first[:, 0] ** 2).mean()) > 2 * np.sqrt((first[:, 1] ** 2).mean())
    assert np.sqrt((last[:, 1] ** 2).mean()) > 2 * np.sqrt((last[:, 0] ** 2).mean())
    spec = np.abs(np.fft.rfft(x[:, 0] + x[:, 1])) ** 2
    f = np.fft.rfftfreq(n, 1 / CFG["rate"])
    assert spec[(f > 250) & (f < 3500)].sum() > 0.95 * spec.sum()


def test_hit_and_boom_are_low():
    for kind, top in (("hit", 120.0), ("boom", 250.0)):
        x = sfx.make(kind, 1, CFG)[:, 0]
        spec = np.abs(np.fft.rfft(x)) ** 2
        f = np.fft.rfftfreq(x.size, 1 / CFG["rate"])
        assert spec[f < top].sum() > 0.8 * spec.sum(), kind


def test_riser_rises():
    x = sfx.make("riser", 1, CFG)[:, 0]
    q = x.size // 4
    assert np.sqrt((x[-q:] ** 2).mean()) > 3 * np.sqrt((x[:q] ** 2).mean())


@needs_ffmpeg
def test_ensure_writes_wavs_waves_and_loudness_once(tmp_path):
    rows = sfx.ensure(tmp_path, CFG)
    assert [r["sfx_id"] for r in rows] == [f"{k['id']}_{v}" for k in CFG["kinds"] for v in (1, 2, 3)]
    for r in rows:
        x, rate = sfx.read_wav(Path(r["path"]))
        assert rate == 44100 and x.shape == (round(KINDS[r["kind"]] * rate), 2)
        assert r["duration_s"] == pytest.approx(KINDS[r["kind"]], abs=1e-6)
        assert r["peak_dbfs"] == pytest.approx(-3.0, abs=0.01)
        want = LUFS[r["kind"]]
        if want is None:
            assert r["lufs"] is None
        else:
            assert r["lufs"] == pytest.approx(want, abs=1.5), r["sfx_id"]
        w = json.loads(Path(r["wave_path"]).read_text(encoding="utf-8"))
        assert len(w["peaks"]) == -(-x.shape[0] // round(0.02 * rate)) and max(w["peaks"]) == pytest.approx(0.708, abs=0.01)
    stamp = {r["sfx_id"]: Path(r["path"]).stat().st_mtime_ns for r in rows}
    assert sfx.ensure(tmp_path, CFG) == rows  # cached: nothing made again
    assert {r["sfx_id"]: Path(r["path"]).stat().st_mtime_ns for r in rows} == stamp
    assert all(Path(r["path"]).parent == sfx.folder(tmp_path) for r in rows)
