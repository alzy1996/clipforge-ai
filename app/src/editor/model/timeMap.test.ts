/** Speed ramps (docs/05 §9.1): the monotone cubic, dur exact, the inverse monotone, srcLen invariant. */
import { describe, expect, it } from "vitest";
import { mediaDur, splitItems, trimItem } from "./ops";
import { get, media, proj, problems, testCtx } from "./testkit";
import { durOf, framesOver, rampCurve, speedAt, srcLenAt, srcTimeAt } from "./timeMap";
import type { MediaItem, RampPoint } from "./types";
import { setRamp } from "./visual";

const RATE = 30;
const ramp: RampPoint[] = [
  { src: 100, speed: 1 },
  { src: 101.5, speed: 0.25 },
  { src: 103, speed: 0.25 },
  { src: 104, speed: 4 },
  { src: 106, speed: 1 },
];

/** ∫ du / v(u) by a fine midpoint rule (1e6 steps): the reference for dur. */
function reference(pts: RampPoint[], u0: number, u1: number): number {
  const v = rampCurve(pts);
  const n = 1_000_000;
  const h = (u1 - u0) / n;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += h / v(u0 + (i + 0.5) * h);
  return sum;
}

describe("rampCurve (Fritsch–Carlson)", () => {
  it("passes through its points, never overshoots, constant outside", () => {
    const v = rampCurve(ramp);
    for (const p of ramp) expect(v(p.src)).toBeCloseTo(p.speed, 12);
    for (let i = 0; i + 1 < ramp.length; i++) {
      const lo = Math.min(ramp[i].speed, ramp[i + 1].speed);
      const hi = Math.max(ramp[i].speed, ramp[i + 1].speed);
      for (let u = ramp[i].src; u <= ramp[i + 1].src; u += 0.01) {
        expect(v(u)).toBeGreaterThanOrEqual(lo - 1e-12);
        expect(v(u)).toBeLessThanOrEqual(hi + 1e-12);
      }
    }
    expect(v(50)).toBe(1);
    expect(v(500)).toBe(1);
  });
});

describe("time map", () => {
  it("a flat ramp gives exactly the constant-speed dur (lengths off the .5 ties)", () => {
    for (const s of [0.25, 0.5, 1, 1.5, 2, 4]) {
      const flat = { speed: 1, ramp: [{ src: 90, speed: s }, { src: 125, speed: s }] };
      for (const len of [0.21, 1.03, 3.37, 10]) expect(durOf(flat, 100, len, RATE)).toBe(Math.round((len * RATE) / s));
    }
  });

  it("dur = round(rate × ∫ du / v) for a real ramp (Simpson within 1e-6 frames of a fine reference)", () => {
    const t = { speed: 1, ramp };
    for (const [u0, len] of [[100, 6], [100.7, 2.2], [99, 9], [102.9, 0.4]] as const) {
      const ref = reference(ramp, u0, u0 + len) * RATE;
      expect(Math.abs(framesOver(t, u0, u0 + len, RATE) - ref)).toBeLessThan(1e-6);
      expect(durOf(t, u0, len, RATE)).toBe(Math.round(ref));
    }
  });

  it("the inverse is monotone and undoes the map", () => {
    const it = { speed: 1, ramp, srcIn: 100.2 };
    let last = -Infinity;
    for (let f = 0; f <= 400; f += 0.25) {
      const u = srcTimeAt(it, f, RATE);
      expect(u).toBeGreaterThan(last);
      last = u;
      expect(framesOver(it, it.srcIn, u, RATE)).toBeCloseTo(f, 6);
    }
    expect(srcTimeAt(it, 0, RATE)).toBeCloseTo(100.2, 9);
    expect(speedAt(it, 0, RATE)).toBeCloseTo(rampCurve(ramp)(100.2), 9);
  });

  it("srcLen ↔ dur round-trip: what dur frames show gives back dur", () => {
    const t = { speed: 1, ramp };
    for (let dur = 6; dur < 300; dur += 7) {
      const len = srcLenAt(t, 100, dur, RATE);
      expect(durOf(t, 100, len, RATE)).toBe(dur);
    }
  });
});

describe("ramps in the model: srcLen stays the invariant", () => {
  const ctx = testCtx();

  it("setRamp keeps srcIn and srcLen, sets dur from the integral, ripples MEDIA 1; null goes back", () => {
    const p = proj([media("i1", "t1", 0, 180, "a", 100), media("i2", "t1", 180, 60, "b", 200)]);
    const q = setRamp(p, ctx, "i1", ramp);
    const a = get(q, "i1") as MediaItem;
    expect(a.srcIn).toBe(100);
    expect(a.srcLen).toBe(6);
    expect(a.dur).toBe(Math.round(reference(ramp, 100, 106) * RATE));
    expect(a.dur).toBe(mediaDur(ctx.sources.a, RATE, 100, 6, 1, ramp));
    expect(get(q, "i2").start).toBe(a.dur);
    expect(problems(q, ctx)).toEqual([]);
    const back = setRamp(q, ctx, "i1", null);
    expect(get(back, "i1").dur).toBe(180);
    expect(setRamp(p, ctx, "i1", [{ src: 100, speed: 2 }])).toBe(p); // one point is no ramp
  });

  it("trims and splits of a ramped clip keep every rule (the parts show what the whole showed)", () => {
    let q = setRamp(proj([media("i1", "t1", 0, 180, "a", 100)]), ctx, "i1", ramp);
    const whole = get(q, "i1") as MediaItem;
    const end = srcTimeAt(whole, whole.dur, RATE);
    q = splitItems(q, null, 40).project;
    expect(problems(q, ctx)).toEqual([]);
    const right = q.items.find((x) => x.id !== "i1") as MediaItem;
    expect(Math.abs(srcTimeAt(right, right.dur, RATE) - end)).toBeLessThan(0.5 / RATE);
    q = trimItem(q, ctx, "i1", "start", 9);
    q = trimItem(q, ctx, right.id, "end", -11);
    expect(problems(q, ctx)).toEqual([]);
  });
});
