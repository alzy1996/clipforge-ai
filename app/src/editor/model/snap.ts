/**
 * Snapping (docs/05 §7.5): a dragged edge is pulled to the playhead, frame 0 or any block edge
 * within SNAP_PX on screen. Pure: the timeline converts SNAP_PX to frames for its zoom.
 * T6 (docs/05 §9.3): with a ctx, also the beats of songs on the timeline (asset `beats`) and the
 * start of every caption word under media items (ctx.words).
 */
import { itemEnd } from "./ops";
import { srcRate } from "./time";
import type { Ctx, Project } from "./types";

/** Snap distance on screen, pixels. */
export const SNAP_PX = 8;

/**
 * Frames a dragged edge can snap to: 0, the playhead and every item edge not in `excludeIds`; with
 * `ctx` (T6) also beat and word frames (beatFrames, wordFrames) of items not in `excludeIds`. Sorted,
 * no repeats.
 */
export function snapTargets(p: Project, excludeIds: Iterable<string>, playhead: number, ctx?: Ctx): number[] {
  const skip = new Set(excludeIds);
  const out = new Set<number>([0]);
  if (Number.isFinite(playhead)) out.add(Math.max(0, Math.round(playhead)));
  for (const it of p.items) {
    if (skip.has(it.id)) continue;
    out.add(it.start);
    out.add(itemEnd(it));
  }
  if (ctx) for (const f of [...beatFrames(p, ctx, skip), ...wordFrames(p, ctx, skip)]) out.add(f);
  return [...out].sort((a, b) => a - b);
}

/**
 * Timeline frames of the beats of every audio item playing an imported song with known beats
 * (AssetInfo.beats, seconds into the file; speed 1): start + round((beat − srcIn) × rate), inside the
 * item. Sorted, no repeats.
 */
export function beatFrames(p: Project, ctx: Ctx, skip: ReadonlySet<string> = new Set()): number[] {
  const rate = srcRate(p);
  const out = new Set<number>();
  for (const it of p.items) {
    if (it.kind !== "audio" || it.origin !== "file" || skip.has(it.id)) continue;
    const beats = ctx.assets?.[it.clipId]?.beats;
    if (!Array.isArray(beats)) continue;
    for (const b of beats) {
      if (!Number.isFinite(b)) continue;
      const f = it.start + Math.round((b - it.srcIn) * rate);
      if (f >= it.start && f <= itemEnd(it)) out.add(f);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Timeline frames where caption words start (ctx.words, VOD seconds) under media items of scanned
 * clips at constant speed: start + round((t0 − srcIn) × rate / speed), inside the item. Sorted, no repeats.
 */
export function wordFrames(p: Project, ctx: Ctx, skip: ReadonlySet<string> = new Set()): number[] {
  const rate = srcRate(p);
  const out = new Set<number>();
  for (const it of p.items) {
    if (it.kind !== "media" || it.origin || it.ramp || skip.has(it.id) || !(it.speed > 0)) continue;
    const words = ctx.words && Object.hasOwn(ctx.words, it.clipId) ? ctx.words[it.clipId] : undefined;
    if (!words) continue;
    for (const w of words) {
      if (!Number.isFinite(w.t0_s)) continue;
      const f = it.start + Math.round(((w.t0_s - it.srcIn) * rate) / it.speed);
      if (f >= it.start && f < itemEnd(it)) out.add(f);
    }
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
