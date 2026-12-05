"""GPU / tier / disk checks (docs/02 §6).

P2 covers NVIDIA via nvidia-smi (Sam's RTX 3070). The DXGI path for AMD / Intel and the
Windows free-VRAM counter for them are marked "verify" in docs/02 and come in P3/P5.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from . import log
from .procs import CancelToken

_log = log.get("hardware")

#: Tier limits from docs/02 §6 (VRAM in MiB). Cards report a little under their label
#: (an "8 GB" card can show 7,979–8,192 MiB), so the limits sit 0.5 GB below the label.
T1_MIN_MB = 7680    # "8–11 GB"
T2_MIN_MB = 11776   # "≥ 12 GB"
VRAM_HEADROOM_MB = 512  # free < need + 0.5 GB → paused (docs/02 §6)


def parse_nvidia_smi(text: str) -> list[dict[str, Any]]:
    """Parse `--query-gpu=name,memory.total,memory.used,driver_version --format=csv,noheader,nounits`."""
    gpus = []
    for line in text.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 4:
            continue
        try:
            total, used = int(float(parts[1])), int(float(parts[2]))
        except ValueError:
            continue
        gpus.append({"name": parts[0], "vendor": "nvidia", "vram_mb": total,
                     "used_mb": used, "free_mb": max(0, total - used), "driver": parts[3]})
    return gpus


def nvidia_gpus(timeout: float = 10) -> list[dict[str, Any]]:
    exe = shutil.which("nvidia-smi")
    if not exe:
        return []
    try:
        # Through procs, like every child: no console window, stdin NUL, and a stuck driver call cannot
        # hold the caller past the timeout (subprocess.run waits without a limit after its kill on Windows).
        r = CancelToken().run([exe, "--query-gpu=name,memory.total,memory.used,driver_version",
                               "--format=csv,noheader,nounits"], timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        _log.warning("nvidia-smi failed: %s", e)
        return []
    if r.returncode != 0:
        return []
    return parse_nvidia_smi(r.stdout.decode("utf-8", "replace"))


def tier_for(gpus: list[dict[str, Any]]) -> str:
    best = max((g.get("vram_mb", 0) for g in gpus), default=0)
    if best >= T2_MIN_MB:
        return "T2"
    if best >= T1_MIN_MB:
        return "T1"
    return "T0"


def gpu_has_room(gpu: dict[str, Any], need_mb: int) -> bool:
    return gpu.get("free_mb", 0) >= need_mb + VRAM_HEADROOM_MB


def disk_free_mb(path: Path) -> int:
    p = Path(path)
    while not p.exists() and p != p.parent:
        p = p.parent
    return int(shutil.disk_usage(p).free // (1024 * 1024))


#: Free disk that must stay after a download / proxies / an export (docs/02 §13 DISK_LOW).
DISK_RESERVE_MB = 1024


def check_disk(path: Path, need_mb: int) -> None:
    """DISK_LOW when `path`'s drive has less than need + reserve free."""
    from .errors import EngineError
    free = disk_free_mb(path)
    if free < need_mb + DISK_RESERVE_MB:
        raise EngineError("DISK_LOW", {"need_gb": round((need_mb + DISK_RESERVE_MB) / 1024, 1),
                                       "free_gb": round(free / 1024, 1), "path": str(path)})


#: Lowest NVIDIA driver for CUDA 12.x minor-version compatibility (Windows 527.41, Linux 525.60.13).
CUDA12_MIN_DRIVER = {"win32": (527, 41), "linux": (525, 60)}


def driver_ok(driver: str, platform: str) -> bool:
    try:
        parts = tuple(int(x) for x in driver.split(".")[:2])
    except ValueError:
        return False
    return parts >= CUDA12_MIN_DRIVER.get(platform, CUDA12_MIN_DRIVER["linux"])


def summary(data_root: Path, encoder: str | None = None) -> dict[str, Any]:
    gpus = nvidia_gpus()
    return {
        "gpus": [{k: g[k] for k in ("name", "vendor", "vram_mb", "driver")} for g in gpus],
        "tier": tier_for(gpus),
        "cuda_ok": bool(gpus) and all(driver_ok(g.get("driver", ""), sys.platform) for g in gpus),
        "driver_min": ".".join(str(x) for x in CUDA12_MIN_DRIVER.get(sys.platform, CUDA12_MIN_DRIVER["linux"])),
        "vulkan_ok": None,            # P3 (llama.cpp --list-devices)
        "encoders": [encoder] if encoder else [],   # the H.264 encoder RENDER will use (encoders.choose)
        "disk_free_mb": disk_free_mb(data_root),
    }
