"""data/catalog.json (docs/05 §8.2): one catalog for app and engine, read through importlib.resources.

The app imports the same file (app/src/editor/model/catalog.ts), so these checks guard both sides:
27 transition kinds and their defaults, 12 text animations, the tiles, and FFmpeg names that are all
LGPL (the shipped build is LGPL n8.1.3; GPL filters and xfade's custom expressions are never used).
"""

from __future__ import annotations

import json
import re
from importlib import resources
from pathlib import Path

import pytest

from clipforge_engine.core import CATALOG_SCHEMA, load_catalog

from .test_ffmpeg_lgpl import GPL_ONLY


@pytest.fixture(scope="module")
def cat() -> dict:
    return load_catalog()


def test_loads_through_importlib_resources_and_is_the_file_in_the_package(cat):
    f = resources.files("clipforge_engine").joinpath("data", "catalog.json")
    assert f.is_file()
    assert json.loads(f.read_text(encoding="utf-8")) == cat
    assert cat["schema"] == CATALOG_SCHEMA


def test_package_data_ships_the_catalog():
    """pyproject.toml's package-data carries data/*.json (and the T4 looks), so a wheel has the file."""
    text = (Path(__file__).resolve().parents[2] / "pyproject.toml").read_text(encoding="utf-8")
    m = re.search(r"^clipforge_engine\s*=\s*\[(.*)\]\s*$", text, re.M)
    assert m, "no package-data line for clipforge_engine"
    globs = re.findall(r'"([^"]+)"', m.group(1))
    assert "data/*.json" in globs and "data/looks/*.cube" in globs and "migrations/*.sql" in globs


def test_27_transition_kinds_with_their_defaults(cat):
    t = cat["transitions"]
    kinds = t["kinds"]
    ids = [k["id"] for k in kinds]
    assert len(ids) == 27 and len(set(ids)) == 27
    by = {k["id"]: k for k in kinds}
    assert (t["min_s"], t["min_frames"], t["max_s"], t["default_kind"]) == (0.1, 2, 3.0, "fade")
    # Soft 0.5 s, moves 0.4 s, flash / whip 0.3 s; Zoom out at most 1 s; only Flash needs no handles.
    for k in kinds:
        assert 0.1 <= k["default_s"] <= k["max_s"] <= 3.0, k["id"]
        assert k["psnr"] in ("G1", "G2", "G3")
    assert {i: by[i]["default_s"] for i in ("fade", "dipBlack", "wipeL", "pushL", "slideL", "flash", "whipL")} == {
        "fade": 0.5, "dipBlack": 0.5, "wipeL": 0.4, "pushL": 0.4, "slideL": 0.4, "flash": 0.3, "whipL": 0.3}
    assert by["zoomOut"]["max_s"] == 1.0
    assert [k["id"] for k in kinds if not k["handles"]] == ["flash"]
    assert t["edge"]["in"]["default_s"] == 0.5 and t["edge"]["out"]["default_s"] == 1.0


def test_17_tiles_cover_every_kind_once(cat):
    t = cat["transitions"]
    tiles = t["tiles"]
    assert len(tiles) == 17
    assert [x["group"] for x in tiles] == ["soft"] * 6 + ["fast"] * 3 + ["moves"] * 4 + ["shapes"] * 4
    assert [x.get("edge") for x in tiles if x.get("edge")] == ["in", "out"]
    in_tiles = [k for x in tiles for k in x["kinds"]]
    assert sorted(in_tiles) == sorted(k["id"] for k in t["kinds"])
    fam = {k["id"]: k["family"] for k in t["kinds"]}
    for x in tiles:
        assert all(fam[k] == x["family"] for k in x["kinds"]), x["family"]


def test_12_text_animations_kinetic_in_only(cat):
    a = cat["text_anims"]
    ids = [k["id"] for k in a["kinds"]]
    assert ids == ["fade", "pop", "typewriter", "slideUp", "slideDown", "slideLeft", "slideRight", "bounce", "glitch",
                   "zoom", "blur", "kinetic"]
    kin = a["kinds"][-1]
    assert (kin["in"], kin["out"], kin["default_s"]) == (True, False, None)
    assert all(k["in"] and k["out"] and k["default_s"] for k in a["kinds"][:-1])
    assert len(a["tiles"]) == 9
    assert sorted(k for x in a["tiles"] for k in x["kinds"]) == sorted(ids)
    assert (a["min_frames"], a["pop_s"], a["kinetic_read_s"]) == (2, 0.2, 0.5)
    assert cat["text"]["k916"] == 0.75


def test_every_export_name_is_lgpl_and_listed(cat):
    f = cat["filters"]
    assert set(f["gpl_forbidden"]) == GPL_ONLY  # one list, kept equal to the LGPL smoke test's
    used = set(f["lgpl_proven"]) | set(f["lgpl_new"])
    assert not used & GPL_ONLY
    assert "custom" in f["xfade_forbidden"] and not set(f["xfade_names"]) & set(f["xfade_forbidden"])
    for k in cat["transitions"]["kinds"]:
        how, _, name = k["export"].partition(":")
        assert how in ("xfade", "flash", "zoomout", "whip"), k["id"]
        if how == "xfade":
            assert name in f["xfade_names"], k["id"]
        if how == "whip":
            assert name in f["xfade_names"], k["id"]
    for side in ("in", "out"):
        assert cat["transitions"]["edge"][side]["export"].partition(":")[2] in f["xfade_names"]
    assert cat["limits"]["timeline_max_inputs"] == 48
