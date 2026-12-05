/**
 * Pure maths of the T4 screens (docs/05 §9.1 UI contract), kept apart from React so it is unit-tested:
 *
 * - the Speed tab's curve: speed ↔ height on a log scale (0.25× … 4×), the item's source span ↔
 *   width, and the ramp point edits (add, move, remove; ≤ 32 points, sorted, never crossing);
 * - Crop mode: a handle or the box dragged by a share of the frame, clamped like the model
 *   (each side ≥ 0, l + r ≤ 0.9, t + b ≤ 0.9);
 * - keyframes: the diamond marks of a block, a property's key state at the playhead;
 * - the picture a Looks / Crop / Adjust / Facecam action works on;
 * - the Move tab's display units (percent, degrees).
 */
import { itemEnd, mainTrack } from "./model/ops";
import {
  CROP_MAX,
  RAMP_MAX_POINTS,
  SPEED_MAX,
  SPEED_MIN,
  type CropRect,
  type Item,
  type KeyProp,
  type MediaItem,
  type Project,
  type RampPoint,
  type StillItem,
} from "./model/types";
import { keysOf } from "./model/keys";

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const LOG_MIN = Math.log2(SPEED_MIN);
const LOG_MAX = Math.log2(SPEED_MAX);
/** Ramp points closer than this (source seconds) are one point. */
export const RAMP_GAP_S = 0.02;
/** A dragged speed this close to 1× (in log2 units) snaps to 1×. */
const SNAP_ONE = 0.06;

// ---------------------------------------------------------------------------
// Speed curve
// ---------------------------------------------------------------------------

/** Height share 0 (top, 4×) … 1 (bottom, 0.25×) of a speed on the log scale. */
export function speedToShare(speed: number): number {
  const l = Math.log2(clamp(speed, SPEED_MIN, SPEED_MAX));
  return (LOG_MAX - l) / (LOG_MAX - LOG_MIN);
}

/** The speed at height share `y` (0 = top), rounded to 0.01 and snapped to 1× near it. */
export function shareToSpeed(y: number): number {
  const l = LOG_MAX - clamp(y, 0, 1) * (LOG_MAX - LOG_MIN);
  if (Math.abs(l) < SNAP_ONE) return 1;
  return clamp(Math.round(2 ** l * 100) / 100, SPEED_MIN, SPEED_MAX);
}

/** One arrow-key step of a point's speed: ×/÷ 2^(1/8), snapping through 1×. */
export function stepSpeed(speed: number, dir: 1 | -1): number {
  const l0 = Math.log2(clamp(speed, SPEED_MIN, SPEED_MAX));
  const l = l0 + dir / 8;
  if (Math.abs(l) < 1e-6 || (l0 !== 0 && Math.sign(l) !== Math.sign(l0))) return 1;
  return clamp(Math.round(2 ** l * 100) / 100, SPEED_MIN, SPEED_MAX);
}

const roundSec = (s: number) => Math.round(s * 1000) / 1000;

/** The source span (VOD seconds) the curve is drawn over: the item's own. */
export function rampSpan(it: Pick<MediaItem, "srcIn" | "srcLen">): { a: number; b: number } {
  return { a: it.srcIn, b: it.srcIn + it.srcLen };
}

/** The points the curve edits: the item's ramp, or its constant speed as two points over its span. */
export function curvePoints(it: Pick<MediaItem, "srcIn" | "srcLen" | "speed" | "ramp">): RampPoint[] {
  if (it.ramp && it.ramp.length >= 2) return it.ramp.map((p) => ({ ...p }));
  const { a, b } = rampSpan(it);
  return [
    { src: roundSec(a), speed: it.speed },
    { src: roundSec(b), speed: it.speed },
  ];
}

/** A point added at source second `src` (inside the span) with `speed`; null when full or too close to another. */
export function addRampPoint(points: readonly RampPoint[], span: { a: number; b: number }, src: number, speed: number): RampPoint[] | null {
  if (points.length >= RAMP_MAX_POINTS) return null;
  const s = roundSec(clamp(src, span.a, span.b));
  if (points.some((p) => Math.abs(p.src - s) < RAMP_GAP_S)) return null;
  const next = [...points, { src: s, speed: clamp(speed, SPEED_MIN, SPEED_MAX) }];
  next.sort((x, y) => x.src - y.src);
  return next;
}

/**
 * Point `i` moved to (src, speed): its source second stays between its neighbours (RAMP_GAP_S apart)
 * and inside the span, so points never cross. The end points keep their source second.
 */
export function moveRampPoint(points: readonly RampPoint[], i: number, span: { a: number; b: number }, src: number, speed: number): RampPoint[] {
  if (i < 0 || i >= points.length) return [...points];
  const last = points.length - 1;
  let s = points[i].src;
  if (i > 0 && i < last) {
    const lo = Math.max(span.a, points[i - 1].src + RAMP_GAP_S);
    const hi = Math.min(span.b, points[i + 1].src - RAMP_GAP_S);
    s = lo <= hi ? roundSec(clamp(src, lo, hi)) : points[i].src;
  }
  return points.map((p, j) => (j === i ? { src: s, speed: clamp(speed, SPEED_MIN, SPEED_MAX) } : { ...p }));
}

/** Point `i` removed; null when only two are left (the caller goes back to a constant speed). */
export function removeRampPoint(points: readonly RampPoint[], i: number): RampPoint[] | null {
  if (points.length <= 2 || i < 0 || i >= points.length) return null;
  return points.filter((_, j) => j !== i);
}

/** Whether every point runs at the same speed (the ramp can be a constant speed instead). */
export function isFlat(points: readonly RampPoint[]): boolean {
  return points.every((p) => p.speed === points[0].speed);
}

// ---------------------------------------------------------------------------
// Crop mode
// ---------------------------------------------------------------------------

/** What a crop drag holds: one edge, a corner, or the whole box. */
export type CropGrip = "l" | "t" | "r" | "b" | "tl" | "tr" | "bl" | "br" | "move";

export const NO_CROP: Readonly<CropRect> = Object.freeze({ l: 0, t: 0, r: 0, b: 0 });

const r4 = (x: number) => Math.round(x * 10000) / 10000;

/**
 * The crop after a drag of `grip` by (dx, dy) shares of the frame (right and down positive), from
 * `start`. Edges stop at the frame and where the box would be smaller than 10 % (l + r ≤ CROP_MAX).
 */
export function dragCrop(start: CropRect, grip: CropGrip, dx: number, dy: number): CropRect {
  let { l, t, r, b } = start;
  if (grip === "move") {
    const mx = clamp(dx, -l, r);
    const my = clamp(dy, -t, b);
    return { l: r4(l + mx), t: r4(t + my), r: r4(r - mx), b: r4(b - my) };
  }
  if (grip.includes("l")) l = clamp(l + dx, 0, CROP_MAX - r);
  if (grip.includes("r") && grip !== "tl" && grip !== "bl") r = clamp(r - dx, 0, CROP_MAX - l);
  if (grip.startsWith("t")) t = clamp(t + dy, 0, CROP_MAX - b);
  if (grip.startsWith("b")) b = clamp(b - dy, 0, CROP_MAX - t);
  return { l: r4(l), t: r4(t), r: r4(r), b: r4(b) };
}

/** Whether a crop takes nothing off. */
export const isNoCrop = (c: CropRect | undefined) => !c || (c.l === 0 && c.t === 0 && c.r === 0 && c.b === 0);

// ---------------------------------------------------------------------------
// Keyframes
// ---------------------------------------------------------------------------

/** The diamonds of a block: each key time (local frames) inside [0, dur) once, sorted, with its props. */
export function keyMarks(it: Item, props: readonly KeyProp[]): { at: number; props: KeyProp[] }[] {
  const by = new Map<number, KeyProp[]>();
  for (const prop of props) {
    for (const k of keysOf(it, prop)) {
      if (k.at < 0 || k.at >= it.dur) continue;
      const list = by.get(k.at);
      if (list) list.push(prop);
      else by.set(k.at, [prop]);
    }
  }
  return [...by.entries()].sort((x, y) => x[0] - y[0]).map(([at, ps]) => ({ at, props: ps }));
}

/** A property at local frame `local`: "on" = a key there, "off" = keys elsewhere, "none" = no keys. */
export function keyState(it: Item, prop: KeyProp, local: number): "on" | "off" | "none" {
  const keys = keysOf(it, prop);
  if (!keys.length) return "none";
  return keys.some((k) => k.at === local) ? "on" : "off";
}

/** The key before / after local frame `local` across `props` (null at the ends): the Move tab's ◀ ▶. */
export function nearKey(it: Item, props: readonly KeyProp[], local: number, dir: -1 | 1): number | null {
  let best: number | null = null;
  for (const prop of props) {
    for (const k of keysOf(it, prop)) {
      if (dir < 0 ? k.at < local && (best === null || k.at > best) : k.at > local && (best === null || k.at < best)) best = k.at;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

export type PictureItem = MediaItem | StillItem;

/**
 * The picture a Looks tile, Crop, Adjust or Facecam works on: the newest selected media / still
 * item, else the MEDIA 1 picture under the playhead; null when there is none.
 */
export function pictureTarget(p: Project, selection: readonly string[], playhead: number, kinds: readonly ("media" | "still")[] = ["media", "still"]): PictureItem | null {
  for (let i = selection.length - 1; i >= 0; i--) {
    const it = p.items.find((x) => x.id === selection[i]);
    if (it && (kinds as readonly string[]).includes(it.kind)) return it as PictureItem;
  }
  const main = mainTrack(p);
  const at = Math.floor(playhead);
  const under = p.items.find((x) => x.trackId === main?.id && x.start <= at && at < itemEnd(x) && (kinds as readonly string[]).includes(x.kind));
  return (under as PictureItem | undefined) ?? null;
}

// ---------------------------------------------------------------------------
// Move tab units
// ---------------------------------------------------------------------------

/** How a property is shown and typed: × factor, step and decimals of the shown number, its unit. */
export const PROP_UNIT: Record<KeyProp, { factor: number; step: number; decimals: number; suffix: string }> = {
  x: { factor: 100, step: 1, decimals: 0, suffix: "%" },
  y: { factor: 100, step: 1, decimals: 0, suffix: "%" },
  scale: { factor: 100, step: 1, decimals: 0, suffix: "%" },
  rotation: { factor: 1, step: 1, decimals: 0, suffix: "°" },
  opacity: { factor: 100, step: 1, decimals: 0, suffix: "%" },
  amount: { factor: 100, step: 1, decimals: 0, suffix: "%" },
};

/** A shown number back to the model's value. */
export const fromShown = (prop: KeyProp, n: number) => n / PROP_UNIT[prop].factor;
/** A model value as the shown number (rounded like the field). */
export function toShown(prop: KeyProp, v: number): number {
  const u = PROP_UNIT[prop];
  const k = 10 ** u.decimals;
  return Math.round(v * u.factor * k) / k;
}
