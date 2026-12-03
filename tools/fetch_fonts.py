"""Fetch the caption fonts (docs/03 §14) into engine/assets/fonts/, pinned by size + SHA-256.

Build-time tool (stdlib only). The installer bundles the result; the app never downloads fonts.

    python tools/fetch_fonts.py            # → engine/assets/fonts/
    python tools/fetch_fonts.py --out DIR

- Static instances served by Google Fonts (fonts.gstatic.com, versioned URLs). libass cannot pick a
  weight inside a variable font reliably, so static files are used: Montserrat ExtraBold (EN),
  Cairo Black + Lalezar (AR). Each keeps its GSUB/GPOS tables (Arabic joining and ligatures).
- Licence: SIL Open Font License 1.1 — the OFL.txt of each family is fetched next to the fonts and
  must ship with them.
- A size or hash mismatch stops the tool (upstream changed): re-pin on purpose, never skip the check.
- Writes manifest.json (file → size, SHA-256, family name for .ass styles).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

DEFAULT_OUT = Path(__file__).resolve().parents[1] / "engine" / "assets" / "fonts"
GSTATIC = "https://fonts.gstatic.com/s"
OFL_BASE = "https://raw.githubusercontent.com/google/fonts/main/ofl"

#: file → (url, size_bytes, sha256, family name used in .ass styles)
FONTS = {
    "Montserrat-ExtraBold.ttf": (f"{GSTATIC}/montserrat/v31/JTUHjIg1_i6t8kCHKm4532VJOt5-QNFgpCvr70w-.ttf",
                                 183604, "f0123e28dc0c4cac86559d1ffe587dded6ec57a4819956f56fcf6ad31d696eed",
                                 "Montserrat ExtraBold"),
    "Cairo-Black.ttf": (f"{GSTATIC}/cairo/v31/SLXgc1nY6HkvangtZmpQdkhzfH5lkSs2SgRjCAGMQ1z0hEk5W1Q.ttf",
                        91748, "f1ee9aa0c8f71b955ade18df058037eced413e89e07bf9a6cc32834bef445abe", "Cairo Black"),
    "Lalezar-Regular.ttf": (f"{GSTATIC}/lalezar/v16/zrfl0HLVx-HwTP82UaA.ttf",
                            253896, "f976dfc4dbfb52eb31d3303229276c8cb278c1aefcaee3d19586343be0c465f2", "Lalezar"),
}
LICENCES = {
    "OFL-Montserrat.txt": (f"{OFL_BASE}/montserrat/OFL.txt", 4400,
                           "8b7141c03fa4f8d44e6345d5d4931709290f0f67875e452e95ac1fd3a027802e"),
    "OFL-Cairo.txt": (f"{OFL_BASE}/cairo/OFL.txt", 4473,
                      "a4554e1799d42e1405924b61eb0e0722ae1623b1f1f07f995348f96c496362a9"),
    "OFL-Lalezar.txt": (f"{OFL_BASE}/lalezar/OFL.txt", 4383,
                        "327bac41d89cf9f32e0efe353228018e1661cff458a5d4905714958514df7bd5"),
}


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def fetch(url: str, size: int, digest: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "ClipForge-build-tools"})
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
    if len(data) != size or sha256(data) != digest:
        raise SystemExit(f"MISMATCH {url}: got {len(data)} bytes sha256 {sha256(data)}, "
                         f"pinned {size} bytes {digest} — upstream changed; re-pin on purpose")
    return data


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    a = ap.parse_args(argv)
    a.out.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, dict] = {}
    for name, (url, size, digest, *family) in {**FONTS, **LICENCES}.items():
        dst = a.out / name
        if not (dst.exists() and dst.stat().st_size == size and sha256(dst.read_bytes()) == digest):
            tmp = dst.with_suffix(dst.suffix + ".part")
            tmp.write_bytes(fetch(url, size, digest))
            tmp.replace(dst)
        manifest[name] = {"size_bytes": size, "sha256": digest, **({"family": family[0]} if family else {})}
        print(f"ok  {name}", file=sys.stderr)
    (a.out / "manifest.json").write_text(json.dumps({"licence": "SIL OFL 1.1", "files": manifest}, indent=1),
                                         encoding="utf-8")
    print(json.dumps({"out": str(a.out), "files": len(manifest)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
