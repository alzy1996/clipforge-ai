/**
 * Setup step 1 (docs/03 S0, docs/04 §2): system.hardware → rows for the graphics card, video
 * memory, driver, free disk and speed level, each ok / warn / fail with one line saying why.
 * Pure functions, so the thresholds are unit-tested.
 */
import type { Gpu, HardwareReply } from "../engine/types";
import { mibToGbMsg, type Msg } from "../i18n/format";

export type Level = "ok" | "warn" | "fail" | "na";
export type HwRowId = "gpu" | "vram" | "driver" | "disk" | "tier";

export interface HwRow {
  id: HwRowId;
  level: Level;
  /** What was found: a Latin name/version (shown left-to-right) or a message. */
  value: Msg | string;
  reason: Msg | null;
}

/** Minimum video memory (docs/02 §6: RTX 2070 Super class, 8 GB). */
export const VRAM_MIN_GB = 8;
/** Below this much free disk the row warns (models ≈ 2.2 GB once, then clips and previews). */
export const DISK_LOW_MB = 10 * 1024;

/** "566.36" vs "527.41" → > 0. Missing parts count as 0; non-numbers compare as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-_]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.\-_]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The card scans use: NVIDIA first, then the most video memory. */
export function pickGpu(h: HardwareReply): Gpu | null {
  if (!h.gpus.length) return null;
  return [...h.gpus].sort((x, y) => {
    const nv = Number(y.vendor.toLowerCase() === "nvidia") - Number(x.vendor.toLowerCase() === "nvidia");
    return nv !== 0 ? nv : y.vram_mb - x.vram_mb;
  })[0];
}

const isNvidia = (g: Gpu | null) => !!g && g.vendor.toLowerCase() === "nvidia";

export function driverIsOld(h: HardwareReply): boolean {
  const g = pickGpu(h);
  return isNvidia(g) && !!h.driver_min && !!g!.driver && compareVersions(g!.driver, h.driver_min) < 0;
}

export function hwRows(h: HardwareReply): HwRow[] {
  const g = pickGpu(h);
  const notChecked: Msg = { key: "setup.notChecked" };
  const rows: HwRow[] = [];

  rows.push(
    !g
      ? { id: "gpu", level: "fail", value: { key: "setup.gpu.none" }, reason: { key: "setup.gpu.noneHint" } }
      : isNvidia(g)
        ? { id: "gpu", level: "ok", value: g.name, reason: { key: "setup.gpu.ok" } }
        : { id: "gpu", level: "warn", value: g.name, reason: { key: "setup.gpu.other" } },
  );

  if (!g) rows.push({ id: "vram", level: "na", value: notChecked, reason: null });
  else {
    const enough = g.vram_mb >= VRAM_MIN_GB * 1024 - 256; // cards report a little under 8192
    rows.push({
      id: "vram",
      level: enough ? "ok" : "warn",
      value: mibToGbMsg(g.vram_mb),
      reason: enough ? { key: "setup.vram.ok" } : { key: "setup.vram.low", params: { min: VRAM_MIN_GB } },
    });
  }

  if (!g || !g.driver) rows.push({ id: "driver", level: "na", value: g?.driver || notChecked, reason: null });
  else if (driverIsOld(h)) {
    rows.push({ id: "driver", level: "warn", value: g.driver, reason: { key: "setup.driver.old", params: { min: h.driver_min ?? "" } } });
  } else rows.push({ id: "driver", level: "ok", value: g.driver, reason: { key: "setup.driver.ok" } });

  const lowDisk = h.disk_free_mb < DISK_LOW_MB;
  rows.push({
    id: "disk",
    level: lowDisk ? "warn" : "ok",
    value: mibToGbMsg(h.disk_free_mb),
    reason: { key: lowDisk ? "setup.disk.low" : "setup.disk.ok" },
  });

  const tier = ["T0", "T1", "T2"].includes(h.tier) ? h.tier : null;
  rows.push({
    id: "tier",
    level: !tier ? "na" : tier === "T0" ? "warn" : "ok",
    value: { key: tier ? `setup.tier.${tier}` : "setup.tier.other" },
    reason: tier ? { key: `setup.tierHint.${tier}` } : null,
  });
  return rows;
}

/** The banner above the rows: no card at all, below the minimum, or fine. */
export function hwVerdict(h: HardwareReply): "noGpu" | "belowMin" | "ok" {
  if (!pickGpu(h)) return "noGpu";
  if (h.tier === "T0") return "belowMin";
  return "ok";
}
