"""Phase 2 command line (docs/02 §19): `clipforge run "<vod>" --mode both --formats 16x9,9x16`.

Progress goes to stderr; the final result (JSON) goes to stdout.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from . import __version__, log, models
from .core import Core
from .errors import EngineError
from .paths import Paths
from .util import json_safe


def _progress_printer(quiet: bool):
    last = {"stage": None}

    def emit(name: str, d: dict[str, Any]) -> None:
        if quiet:
            return
        if name == "job.progress":
            eta = d.get("eta_s")
            eta_txt = f" · ETA {eta // 60}m{eta % 60:02d}s" if isinstance(eta, int) else ""
            end = "\n" if d["stage_pct"] >= 100 else "\r"
            print(f"  [{d['stage']:>7}] {d['stage_pct']:5.1f} %  (overall {d['overall_pct']:5.1f} %{eta_txt})   ",
                  end=end, file=sys.stderr, flush=True)
            last["stage"] = d["stage"]
        elif name == "job.stage_done":
            print(f"  [{d['stage']:>7}] done in {d['duration_s']:.1f} s", file=sys.stderr, flush=True)
        elif name in ("job.failed", "job.done", "job.candidates"):
            print(f"  {name}: {json.dumps(d, ensure_ascii=False)}", file=sys.stderr, flush=True)
    return emit


def parse_verdict_line(text: str) -> dict[int, str]:
    """Sam's one-line verdict → {rank: 'KEEP'|'DELETE'}.  e.g. 'KEEP 1 2 4 7 · DELETE 3 5 6 8 9 10'."""
    out: dict[int, str] = {}
    for word, nums in re.findall(r"(KEEP|DELETE)\s*:?\s*([\d\s,]+)", text.upper()):
        for n in re.findall(r"\d+", nums):
            r = int(n)
            if r in out and out[r] != word:
                raise EngineError("BAD_ARGS", {"arg": "verdict", "rank": r}, detail=f"rank {r} is both KEEP and DELETE")
            out[r] = word
    if not out:
        raise EngineError("BAD_ARGS", {"arg": "verdict"}, detail="no KEEP / DELETE ranks found")
    return out


def _models(paths: Paths, action: str, name: str, quiet: bool) -> dict[str, Any]:
    spec = models.SPECS[name]
    folder = models.whisper_dir(paths) if name == "whisper" else paths.models / spec["name"]
    if action == "fetch":
        state = {"pct": -1}

        def progress(done: int, total: int) -> None:
            pct = int(1000 * done / total)
            if not quiet and pct != state["pct"]:
                state["pct"] = pct
                print(f"  [download] {pct / 10:5.1f} %  {done / 1e6:8.1f} / {total / 1e6:.1f} MB   ",
                      end="\r", file=sys.stderr, flush=True)
        models.fetch(spec, folder, progress=progress)
        if not quiet:
            print(file=sys.stderr)
    models.verify_manifest(folder)  # MODEL_MISSING (absent or corrupt) unless every file checks out
    return {"model": spec["name"], "repo": spec["repo"], "revision": spec["revision"], "path": str(folder),
            "size_bytes": sum(s for s, _ in spec["files"].values()), "verified": True}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="clipforge", description="ClipForge engine — Phase 2 command line")
    ap.add_argument("--data-dir", help="data folder (default: %%LOCALAPPDATA%%\\ClipForge or ~/.local/share)")
    ap.add_argument("--profiles-dir")
    ap.add_argument("-q", "--quiet", action="store_true")
    sub = ap.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="find clips in a recording and export them")
    r.add_argument("vod")
    r.add_argument("--mode", default="both", choices=["skill", "funny", "both"])
    r.add_argument("--formats", default="16x9,9x16")
    r.add_argument("--game", help="profile id (default: from the file name, else generic)")
    r.add_argument("--mic-track", type=int)
    r.add_argument("--caption-lang", default="auto", choices=["auto", "en", "ar"])
    r.add_argument("--out", help="export folder (default: <Videos>/ClipForge/<Game>/<VOD name>)")
    r.add_argument("--layout", choices=["A", "C"], help="9:16 layout: A centre crop (default), C full frame + blur")
    r.add_argument("--top", type=int, help="export only the best N clips (default: all picked)")
    r.add_argument("--only", help="comma list of stages to run (debug)")
    r.add_argument("--resume", help="job id to resume instead of starting a new job (--out/--layout/--top update it)")
    r.add_argument("--redo", help="comma list of stages to run again on --resume (later stages follow)")

    p = sub.add_parser("probe", help="INGEST only: probe + track roles + game")
    p.add_argument("vod")

    c = sub.add_parser("clips", help="list a job's clips")
    c.add_argument("job_id")

    lb = sub.add_parser("label", help="store Sam's verdict line for a job's ranks")
    lb.add_argument("job_id")
    lb.add_argument("verdict", help="e.g. \"KEEP 1 2 4 7 · DELETE 3 5 6 8 9 10\"")

    m = sub.add_parser("models", help="model files: status, or download once at setup (pinned + SHA-256)")
    m.add_argument("action", choices=["status", "fetch"])
    m.add_argument("name", nargs="?", default="whisper", choices=sorted(models.SPECS))

    sub.add_parser("version")
    a = ap.parse_args(argv)

    if a.cmd == "version":
        print(json.dumps({"engine_version": __version__}))
        return 0

    paths = Paths.make(a.data_dir, a.profiles_dir)
    log.setup(paths.logs)
    try:
        core = Core(paths)
        if a.cmd == "models":
            res = _models(paths, a.action, a.name, a.quiet)
        elif a.cmd == "probe":
            res = core.add_vod(str(Path(a.vod).resolve()))
        elif a.cmd == "clips":
            res = {"clips": core.list_clips(a.job_id)}
        elif a.cmd == "label":
            verdicts = parse_verdict_line(a.verdict)
            ranks = {c["rank"]: c["id"] for c in core.list_clips(a.job_id) if c["rank"] is not None}
            missing = sorted(set(verdicts) - set(ranks))
            if missing:
                raise EngineError("BAD_ARGS", {"arg": "verdict", "ranks": missing}, detail=f"no clip with rank {missing}")
            res = {"labels": [core.set_label(ranks[k], v) for k, v in sorted(verdicts.items())]}
        else:  # run
            emit = _progress_printer(a.quiet)
            if a.resume:
                job_id = a.resume
                core.update_job_options(job_id, {"out_dir": a.out, "layout": a.layout, "top": a.top})
                for st in (s.strip() for s in (a.redo or "").split(",") if s.strip()):
                    core.store.run("DELETE FROM stage_runs WHERE job_id=? AND stage=?", (job_id, st))
                core.store.run("UPDATE jobs SET status='queued' WHERE id=?", (job_id,))
            else:
                vod = core.add_vod(str(Path(a.vod).resolve()))
                if not a.quiet:
                    print(f"VOD {vod['vod_id']} · game {vod['game']['id'] or 'generic'} · "
                          f"warnings {vod['warnings']}", file=sys.stderr)
                job_id = core.create_job(vod["vod_id"], mode=a.mode, formats=[f.strip() for f in a.formats.split(",")],
                                         game_id=a.game, mic_track=a.mic_track, caption_lang=a.caption_lang,
                                         options={"out_dir": a.out, "layout": a.layout or "A", "top": a.top})
            only = tuple(s.strip() for s in a.only.split(",")) if a.only else None
            job = core.run_job(job_id, emit=emit, only=only)
            res = {"job": job, "clips": core.list_clips(job_id)}
            if job["status"] != "done":
                print(json.dumps(json_safe(res), ensure_ascii=False, indent=1))
                return 1
        print(json.dumps(json_safe(res), ensure_ascii=False, indent=1))
        return 0
    except EngineError as e:
        print(json.dumps({"error": e.to_dict(), "detail": e.detail}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
