/**
 * Beat ticks on a song's block (docs/05 §9.3 UI contract): where an imported song's beats
 * (AssetInfo.beats, seconds into the file) fall on its audio block, in block px. Pure; Block.tsx draws
 * them. Too dense to read at the zoom (closer than BEAT_TICK_MIN_PX): every 2nd, 4th, 8th … beat.
 */

/** The closest two drawn ticks may be, px. */
export const BEAT_TICK_MIN_PX = 4;
/** At most this many ticks per block (a long song zoomed in: only the visible width matters). */
export const BEAT_TICKS_MAX = 2000;

export interface BeatTickGeom {
  /** Seconds into the file where the block starts (item.srcIn / rate for a file item at speed 1). */
  srcInS: number;
  /** The block's length in seconds. */
  durS: number;
  /** px per second (the timeline zoom). */
  zoom: number;
  /** px the drawn block starts after its exact start (blockBox's inset). */
  inset: number;
  /** The drawn block's width, px. */
  width: number;
}

/** x of every tick inside the block (sorted), thinned to every 2^k-th beat when they crowd. */
export function beatTicks(beats: readonly number[] | null | undefined, g: BeatTickGeom): number[] {
  if (!beats || !beats.length || !(g.zoom > 0) || !(g.width > 0)) return [];
  const t0 = g.srcInS;
  const t1 = g.srcInS + g.durS;
  const inside = beats.filter((b) => Number.isFinite(b) && b >= t0 && b < t1);
  if (!inside.length) return [];
  // The typical gap (median) decides the step, so one odd short gap does not thin the whole song.
  let step = 1;
  if (inside.length > 1) {
    const gaps = inside.slice(1).map((b, i) => b - inside[i]).sort((a, b) => a - b);
    const gapPx = gaps[gaps.length >> 1] * g.zoom;
    while (gapPx * step < BEAT_TICK_MIN_PX && step < 1 << 20) step *= 2;
  }
  const out: number[] = [];
  for (let i = 0; i < inside.length && out.length < BEAT_TICKS_MAX; i += step) {
    const x = (inside[i] - t0) * g.zoom - g.inset;
    if (x >= 0 && x <= g.width) out.push(Math.round(x * 10) / 10);
  }
  return out;
}
