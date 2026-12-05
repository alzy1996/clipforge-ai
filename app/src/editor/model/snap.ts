/**
 * Snapping (docs/05 §7.5): a dragged edge is pulled to the playhead, frame 0 or any block edge
 * within SNAP_PX on screen. Pure: the timeline converts SNAP_PX to frames for its zoom.
 */
import { itemEnd } from "./ops";
import type { Project } from "./types";

/** Snap distance on screen, pixels. */
export const SNAP_PX = 8;

/** Frames a dragged edge can snap to: 0, the playhead and every item edge not in `excludeIds`. Sorted, no repeats. */
export function snapTargets(p: Project, excludeIds: Iterable<string>, playhead: number): number[] {
  const skip = new Set(excludeIds);
  const out = new Set<number>([0]);
  if (Number.isFinite(playhead)) out.add(Math.max(0, Math.round(playhead)));
  for (const it of p.items) {
    if (skip.has(it.id)) continue;
    out.add(it.start);
    out.add(itemEnd(it));
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * The smallest correction that puts any of the moving `edges` on a target at most
 * `thresholdFrames` away (ties: the later target). {delta: 0, at: null} when none is in reach.
 */
export function snapDelta(
  edges: readonly number[],
  targets: readonly number[],
  thresholdFrames: number,
): { delta: number; at: number | null } {
  let best: { delta: number; at: number | null } = { delta: 0, at: null };
  for (const e of edges) {
    for (const t of targets) {
      const d = t - e;
      if (Math.abs(d) > thresholdFrames) continue;
      if (best.at === null || Math.abs(d) < Math.abs(best.delta) || (Math.abs(d) === Math.abs(best.delta) && t > best.at)) {
        best = { delta: d, at: t };
      }
    }
  }
  return best;
}

/** Screen pixels → frames at a zoom (px per second); not rounded. 0 for a broken zoom. */
export function pxToFrames(px: number, pxPerSec: number, fps: number): number {
  return pxPerSec > 0 ? (px / pxPerSec) * fps : 0;
}
