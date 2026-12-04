"""Check that every registry package in a lock file was published on or before a cut-off.

The pin rule (docs/02 §20): a dependency version must be at least 14 days old when it is locked, so
a bad release has time to be noticed and yanked first. uv enforces this for the engine lock with
--exclude-newer. Cargo has no such switch and npm's `before` is easy to forget, so this script reads
each package's publish time from its registry and lists the packages that are newer, with the newest
compatible (caret rule), non-yanked, non-prerelease version before the cut-off.

    python3 tools/win/lock_age.py app/src-tauri/Cargo.lock --cutoff 2026-11-20T23:59:59Z \
        --allow pin-project-lite@0.2.19
    python3 tools/win/lock_age.py app/package-lock.json --cutoff 2026-11-20T23:59:59Z

Cargo.lock → crates.io sparse index (`pubtime`); fix with `cargo update -p NAME@VER --precise OLDER`.
package-lock.json (v2/v3) → registry.npmjs.org (`time`); fix with an exact pin or an `overrides` entry.
--allow takes NAME@VERSION for a recorded exception (docs/02 §20 says why each one is allowed).
Exit code 0 when nothing unexpected is newer than the cut-off, 1 otherwise. Needs network access to
the registry; Python 3.11+ (tomllib).
"""
from __future__ import annotations

import argparse
import json
import sys
import tomllib
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

CRATES_INDEX = "https://index.crates.io/"
NPM_REGISTRY = "https://registry.npmjs.org/"


def when(stamp: str) -> datetime:
    return datetime.fromisoformat(stamp.replace("Z", "+00:00"))


def _get_json_lines(url: str) -> list[dict]:
    with urllib.request.urlopen(url, timeout=120) as r:
        return [json.loads(line) for line in r.read().decode().splitlines() if line.strip()]


# --- Cargo ---------------------------------------------------------------------------------------
def crate_index_path(name: str) -> str:
    """The sparse-index file path for a crate name (cargo's layout: 1/, 2/, 3/x/, ab/cd/)."""
    n = name.lower()
    if len(n) <= 2:
        return f"{len(n)}/{n}"
    if len(n) == 3:
        return f"3/{n[0]}/{n}"
    return f"{n[:2]}/{n[2:4]}/{n}"


def cargo_packages(lock: Path) -> list[tuple[str, str]]:
    with open(lock, "rb") as f:
        data = tomllib.load(f)
    return [(p["name"], p["version"]) for p in data["package"] if p.get("source", "").startswith("registry+")]


def cargo_history(name: str) -> list[dict]:
    """[{vers, published (None = before the index recorded times, 2025), yanked}]"""
    rows = _get_json_lines(CRATES_INDEX + crate_index_path(name))
    return [{"vers": r["vers"], "published": r.get("pubtime"), "yanked": r["yanked"]} for r in rows]


# --- npm -----------------------------------------------------------------------------------------
def npm_packages(lock: Path) -> list[tuple[str, str]]:
    data = json.loads(lock.read_text(encoding="utf-8"))
    out = set()
    for key, meta in data.get("packages", {}).items():
        if not key or meta.get("link") or not str(meta.get("resolved", "")).startswith(NPM_REGISTRY):
            continue
        name = meta.get("name") or key.rsplit("node_modules/", 1)[-1]
        out.add((name, meta["version"]))
    return sorted(out)


def npm_history(name: str) -> list[dict]:
    url = NPM_REGISTRY + urllib.parse.quote(name, safe="@")
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        doc = json.loads(r.read())
    times, versions = doc.get("time", {}), doc.get("versions", {})
    # An unpublished version is missing from `versions`: it can't be installed, like a yanked crate.
    return [{"vers": v, "published": times.get(v), "yanked": v not in versions} for v in times
            if v not in ("created", "modified")]


# --- common --------------------------------------------------------------------------------------
def compatible(a: str, b: str) -> bool:
    """Caret rule: same major (1.x+), same minor for 0.x."""
    pa, pb = a.split("+")[0].split("."), b.split("+")[0].split(".")
    return pa[:2] == pb[:2] if pa[0] == "0" else pa[0] == pb[0]


def release_key(vers: str) -> tuple[int, ...]:
    return tuple(int(x) for x in vers.split("+")[0].split("-")[0].split("."))


def is_release(vers: str) -> bool:
    core = vers.split("+")[0]
    return "-" not in core and all(x.isdigit() for x in core.split("."))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("lock", type=Path, help="Cargo.lock or package-lock.json")
    ap.add_argument("--cutoff", required=True, help="RFC 3339 UTC time, e.g. 2026-11-20T23:59:59Z")
    ap.add_argument("--allow", action="append", default=[], metavar="NAME@VERSION")
    a = ap.parse_args()
    cutoff = when(a.cutoff)

    if a.lock.name == "Cargo.lock":
        pkgs, history, threads = cargo_packages(a.lock), cargo_history, 16
    elif a.lock.name == "package-lock.json":
        pkgs, history, threads = npm_packages(a.lock), npm_history, 8
    else:
        ap.error("the lock file must be named Cargo.lock or package-lock.json")
    with ThreadPoolExecutor(threads) as ex:
        rows = dict(zip(sorted({n for n, _ in pkgs}), ex.map(history, sorted({n for n, _ in pkgs}))))

    def old_enough(r: dict) -> bool:
        return r["published"] is None or when(r["published"]) <= cutoff

    late, allowed = [], []
    for name, vers in pkgs:
        entry = next((r for r in rows[name] if r["vers"] == vers), None)
        if entry is None:
            late.append((name, vers, "not in the registry", None))
            continue
        if old_enough(entry):
            continue
        if f"{name}@{vers}" in a.allow:
            allowed.append((name, vers, entry["published"]))
            continue
        older = [r for r in rows[name] if old_enough(r) and not r["yanked"] and is_release(r["vers"])
                 and compatible(r["vers"], vers)]
        older.sort(key=lambda r: release_key(r["vers"]))
        late.append((name, vers, entry["published"], older[-1]["vers"] if older else None))

    print(f"{len(pkgs)} registry packages in {a.lock}; cut-off {a.cutoff}")
    for name, vers, published in allowed:
        print(f"  allowed exception: {name} {vers} (published {published})")
    for name, vers, published, older in late:
        hint = f"newest compatible before the cut-off: {older}" if older else "no compatible version before the cut-off"
        print(f"  NEWER: {name} {vers} (published {published}); {hint}")
    for spec in sorted(set(a.allow) - {f"{n}@{v}" for n, v, _ in allowed}):
        print(f"  unused --allow {spec} (not in the lock, or not newer than the cut-off)")
    print(f"{len(late)} package(s) newer than the cut-off without an exception")
    return 1 if late else 0


if __name__ == "__main__":
    sys.exit(main())
