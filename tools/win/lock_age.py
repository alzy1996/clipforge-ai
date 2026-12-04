"""Check that every crates.io package in a Cargo.lock was published on or before a cut-off.

The pin rule (docs/02 §20): a dependency version must be at least 14 days old when it is locked, so
a bad release has time to be noticed and yanked first. uv enforces this for the engine lock with
--exclude-newer; cargo has no such switch, so this script reads each crate's `pubtime` from the
crates.io sparse index and lists the packages that are newer, with the newest semver-compatible,
non-yanked version before the cut-off (feed it to `cargo update -p NAME@VER --precise OLDER`).

    python3 tools/win/lock_age.py app/src-tauri/Cargo.lock --cutoff 2026-11-20T23:59:59Z \
        --allow pin-project-lite@0.2.19

--allow takes NAME@VERSION for a recorded exception (docs/02 §20 says why each one is allowed).
Exit code 0 when nothing unexpected is newer than the cut-off, 1 otherwise. Needs network access to
index.crates.io; Python 3.11+ (tomllib).
"""
from __future__ import annotations

import argparse
import json
import sys
import tomllib
import urllib.request
from concurrent.futures import ThreadPoolExecutor

INDEX = "https://index.crates.io/"


def index_path(name: str) -> str:
    """The sparse-index file path for a crate name (cargo's layout: 1/, 2/, 3/x/, ab/cd/)."""
    n = name.lower()
    if len(n) <= 2:
        return f"{len(n)}/{n}"
    if len(n) == 3:
        return f"3/{n[0]}/{n}"
    return f"{n[:2]}/{n[2:4]}/{n}"


def fetch(name: str) -> tuple[str, list[dict]]:
    with urllib.request.urlopen(INDEX + index_path(name), timeout=60) as r:
        return name, [json.loads(line) for line in r.read().decode().splitlines() if line.strip()]


def compatible(a: str, b: str) -> bool:
    """Cargo's caret rule: same major (1.x+), same minor for 0.x."""
    pa, pb = a.split("+")[0].split("."), b.split("+")[0].split(".")
    return pa[:2] == pb[:2] if pa[0] == "0" else pa[0] == pb[0]


def release_key(vers: str) -> tuple[int, ...]:
    return tuple(int(x) for x in vers.split("+")[0].split("-")[0].split("."))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("lock", help="path to Cargo.lock")
    ap.add_argument("--cutoff", required=True, help="RFC 3339 UTC time, e.g. 2026-11-20T23:59:59Z")
    ap.add_argument("--allow", action="append", default=[], metavar="NAME@VERSION")
    a = ap.parse_args()

    with open(a.lock, "rb") as f:
        lock = tomllib.load(f)
    pkgs = [(p["name"], p["version"]) for p in lock["package"] if p.get("source", "").startswith("registry+")]
    with ThreadPoolExecutor(16) as ex:
        rows = dict(ex.map(fetch, sorted({n for n, _ in pkgs})))

    late, allowed = [], []
    for name, vers in pkgs:
        entry = next((r for r in rows[name] if r["vers"] == vers), None)
        if entry is None:
            late.append((name, vers, "not in the index", None))
            continue
        # Index entries written before the pubtime field existed (2025) carry none: older than any cut-off.
        published = entry.get("pubtime") or ""
        if published <= a.cutoff:
            continue
        if f"{name}@{vers}" in a.allow:
            allowed.append((name, vers, published))
            continue
        older = [r for r in rows[name] if (r.get("pubtime") or "") <= a.cutoff and not r["yanked"]
                 and compatible(r["vers"], vers) and "-" not in r["vers"].split("+")[0]]
        older.sort(key=lambda r: release_key(r["vers"]))
        late.append((name, vers, published, older[-1]["vers"] if older else None))

    print(f"{len(pkgs)} crates.io packages in {a.lock}; cut-off {a.cutoff}")
    for name, vers, published in allowed:
        print(f"  allowed exception: {name} {vers} (published {published})")
    for name, vers, published, older in late:
        hint = f"newest compatible before the cut-off: {older}" if older else "no compatible version before the cut-off"
        print(f"  NEWER: {name} {vers} (published {published}); {hint}")
    stale_allow = sorted(set(a.allow) - {f"{n}@{v}" for n, v, _ in allowed})
    for spec in stale_allow:
        print(f"  unused --allow {spec} (not in the lock, or not newer than the cut-off)")
    print(f"{len(late)} package(s) newer than the cut-off without an exception")
    return 1 if late else 0


if __name__ == "__main__":
    sys.exit(main())
