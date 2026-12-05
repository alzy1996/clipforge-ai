/**
 * Clip timing (docs/05 §9.1): how a media item's timeline frames map onto source (VOD) seconds, for
 * a constant speed and for a speed ramp. Every place that turned frames into source seconds with
 * `× speed` (mediaDur, fitSource, trimLimits, the transition handle rooms, the frame pick) goes
 * through here, so a ramp changes all of them at once.
 *
 * A ramp is points {src, speed} over SOURCE time; the speed between them is the Fritsch–Carlson
 * monotone cubic (never overshoots, so it stays inside SPEED_MIN … SPEED_MAX), constant before the
 * first and after the last point. Timeline seconds from source u0 to u1 = ∫ du / v(u); an item's
 * dur = round(srcRate × ∫ over [srcIn, srcIn + srcLen]) (Simpson, 1/16-frame steps), so srcLen stays
 * the invariant exactly as at a constant speed. One table per ramp (cached on the ramp array, which
 * the model never mutates) holds the running integral at every step; values between steps use
 * Simpson on the part step, and the inverse is a binary search, so both are monotone.
 */
import { RAMP_SPAN_MAX_S, SPEED_MAX, SPEED_MIN, type RampPoint } from "./types";

/** Slack for frame limits computed from seconds (float error never costs a frame). */
const FRAME_EPS = 1e-3;
/** Simpson steps per frame of source at the project's rate. */
export const STEPS_PER_FRAME = 16;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const roundSec = (s: number) => Math.round(s * 1e6) / 1e6;

/** What timing needs from an item (media items; audio and others are speed 1). */
export interface Timed {
  speed: number;
  ramp?: readonly RampPoint[];
}

/** Fritsch–Carlson tangents for the points (sorted by src, at least 2). */
function tangents(pts: readonly RampPoint[]): number[] {
  const n = pts.length;
  const d: number[] = [];
  for (let i = 0; i + 1 < n; i++) d.push((pts[i + 1].speed - pts[i].speed) / (pts[i + 1].src - pts[i].src));
  const m: number[] = new Array(n).fill(0);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i + 1 < n; i++) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const s = a * a + b * b;
    if (s > 9) {
      const t = 3 / Math.sqrt(s);
      m[i] = t * a * d[i];
      m[i + 1] = t * b * d[i];
    }
  }
  return m;
}

/** A ramp's speed curve v(u) (monotone cubic; constant outside the points). */
export function rampCurve(pts: readonly RampPoint[]): (u: number) => number {
  const n = pts.length;
  if (n === 0) return () => 1;
  if (n === 1) return () => pts[0].speed;
  const m = tangents(pts);
  return (u: number) => {
    if (!(u > pts[0].src)) return pts[0].speed;
    if (u >= pts[n - 1].src) return pts[n - 1].speed;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].src <= u) lo = mid;
      else hi = mid;
    }
    const h = pts[hi].src - pts[lo].src;
    const t = (u - pts[lo].src) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const v =
      (2 * t3 - 3 * t2 + 1) * pts[lo].speed + (t3 - 2 * t2 + t) * h * m[lo] + (-2 * t3 + 3 * t2) * pts[hi].speed + (t3 - t2) * h * m[hi];
    // Monotone cubic stays inside its points; the clamp only absorbs float error.
    return clamp(v, SPEED_MIN, SPEED_MAX);
  };
}

/** A running integral of 1 / v(u): F(u) in timeline seconds (any origin), and its inverse. */
export interface SpeedMap {
  /** Timeline seconds at source second u, from a fixed origin (only differences mean anything). */
  F(u: number): number;
  /** The source second at timeline seconds t (F's inverse). */
  inv(t: number): number;
}

/** The table of one ramp at one rate. */
class RampMap implements SpeedMap {
  private readonly v: (u: number) => number;
  private readonly u0: number;
  private readonly u1: number;
  private readonly h: number;
  private readonly cum: Float64Array;
  private readonly g0: number;
  private readonly g1: number;

  constructor(pts: readonly RampPoint[], rate: number) {
    this.v = rampCurve(pts);
    this.u0 = pts[0].src;
    this.u1 = pts[pts.length - 1].src;
    const span = this.u1 - this.u0;
    const want = 1 / (STEPS_PER_FRAME * (rate > 0 ? rate : 30));
    const steps = Math.max(1, Math.ceil(span / want - 1e-9));
    this.h = span / steps;
    this.cum = new Float64Array(steps + 1);
    for (let k = 0; k < steps; k++) {
      const a = this.u0 + k * this.h;
      this.cum[k + 1] = this.cum[k] + this.part(a, a + this.h);
    }
    this.g0 = 1 / pts[0].speed;
    this.g1 = 1 / pts[pts.length - 1].speed;
  }

  /** Simpson's ∫ du / v over [a, b] (one step or less). */
  private part(a: number, b: number): number {
    return ((b - a) / 6) * (1 / this.v(a) + 4 / this.v((a + b) / 2) + 1 / this.v(b));
  }

  F(u: number): number {
    if (u <= this.u0) return (u - this.u0) * this.g0;
    const steps = this.cum.length - 1;
    if (u >= this.u1) return this.cum[steps] + (u - this.u1) * this.g1;
    const k = Math.min(steps - 1, Math.floor((u - this.u0) / this.h));
    const a = this.u0 + k * this.h;
    return this.cum[k] + (u > a ? this.part(a, u) : 0);
  }

  inv(t: number): number {
    const steps = this.cum.length - 1;
    if (t <= 0) return this.u0 + t / this.g0;
    if (t >= this.cum[steps]) return this.u1 + (t - this.cum[steps]) / this.g1;
    let lo = 0;
    let hi = steps;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.cum[mid] <= t) lo = mid;
      else hi = mid;
    }
    // Bisection inside the step: F is increasing, so the answer is monotone in t.
    let a = this.u0 + lo * this.h;
    let b = lo + 1 === steps ? this.u1 : this.u0 + (lo + 1) * this.h;
    for (let i = 0; i < 48 && b - a > 1e-12; i++) {
      const mid = (a + b) / 2;
      if (this.F(mid) <= t) a = mid;
      else b = mid;
    }
    return (a + b) / 2;
  }
}

const cache = new WeakMap<readonly RampPoint[], Map<number, RampMap>>();

/** The cached table of a ramp at a rate (one per ramp array: the model never mutates one). */
export function rampMap(ramp: readonly RampPoint[], rate: number): SpeedMap {
  let byRate = cache.get(ramp);
  if (!byRate) {
    byRate = new Map();
    cache.set(ramp, byRate);
  }
  let m = byRate.get(rate);
  if (!m) {
    m = new RampMap(ramp, rate);
    byRate.set(rate, m);
  }
  return m;
}

/** Whether a ramp is usable for timing (2+ sorted points within the span limit). */
export function hasRamp(it: Timed): it is Timed & { ramp: readonly RampPoint[] } {
  const r = it.ramp;
  return Array.isArray(r) && r.length >= 2 && r[r.length - 1].src - r[0].src <= RAMP_SPAN_MAX_S && r[r.length - 1].src > r[0].src;
}

/** The item's speed map (ramp table, or F(u) = u / speed). */
export function speedMap(it: Timed, rate: number): SpeedMap {
  if (hasRamp(it)) return rampMap(it.ramp, rate);
  const s = it.speed > 0 ? it.speed : 1;
  return { F: (u) => u / s, inv: (t) => t * s };
}

/** Timeline frames that source [u0, u1] takes (fractional; negative when u1 < u0). */
export function framesOver(it: Timed, u0: number, u1: number, rate: number): number {
  if (!hasRamp(it)) return ((u1 - u0) * rate) / (it.speed > 0 ? it.speed : 1);
  const m = rampMap(it.ramp, rate);
  return (m.F(u1) - m.F(u0)) * rate;
}

/**
 * The source second shown `local` frames after an item's start (fractional frames are fine). Constant
 * speed: srcIn + local / rate × speed, as in T3.
 */
export function srcTimeAt(it: Timed & { srcIn: number }, local: number, rate: number): number {
  if (!hasRamp(it)) return it.srcIn + (local / rate) * it.speed;
  const m = rampMap(it.ramp, rate);
  return m.inv(m.F(it.srcIn) + local / rate);
}

/** The source second just after an item's last frame. */
export function srcEndOf(it: Timed & { srcIn: number; dur: number }, rate: number): number {
  return srcTimeAt(it, it.dur, rate);
}

/** The effective speed `local` frames after an item's start. */
export function speedAt(it: Timed & { srcIn: number }, local: number, rate: number): number {
  if (!hasRamp(it)) return it.speed;
  return rampCurve(it.ramp)(srcTimeAt(it, local, rate));
}

/** Whether an item plays at anything but 1× anywhere (a ramp, or a constant speed ≠ 1): voice muted. */
export function isVarispeed(it: Timed): boolean {
  if (hasRamp(it)) return it.ramp.some((p) => p.speed !== 1);
  return it.speed !== 1;
}

/** dur for a source length: round(rate × ∫ du / v) over [srcIn, srcIn + srcLen] (no limits applied). */
export function durOf(it: Timed, srcIn: number, srcLen: number, rate: number): number {
  return Math.round(framesOver(it, srcIn, srcIn + srcLen, rate));
}

/** The source seconds `dur` frames from srcIn show (srcLen after a trim / split / paste), µs-rounded. */
export function srcLenAt(it: Timed, srcIn: number, dur: number, rate: number): number {
  if (!hasRamp(it)) return roundSec((dur / rate) * it.speed);
  return roundSec(srcTimeAt({ ...it, srcIn }, dur, rate) - srcIn);
}

/** Most frames an item starting at srcIn can last before the source window's end `max`. */
export function maxFramesTo(it: Timed, srcIn: number, max: number, rate: number): number {
  return Math.floor(framesOver(it, srcIn, max, rate) + FRAME_EPS);
}

/**
 * The frame-pick list of a ramped span (docs/05 §9.1 export): for local frames 0 … n − 1, the source
 * frame index (floor of source seconds × rate, + a tiny epsilon) each shows.
 */
export function srcFrames(it: Timed & { srcIn: number }, n: number, rate: number): number[] {
  const out: number[] = [];
  for (let f = 0; f < n; f++) out.push(Math.floor(srcTimeAt(it, f, rate) * rate + 1e-6));
  return out;
}
