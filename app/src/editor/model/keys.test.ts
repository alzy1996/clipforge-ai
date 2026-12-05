/** Keyframes (docs/05 §9.1): easing, evalProp, and the list maths (normalise, shift, split, remap, put). */
import { describe, expect, it } from "vitest";
import { ease, evalKeys, evalProp, evalTransform, isAnimated, normKeys, putKey, remapKf, settleKf, shiftKf, splitKf } from "./keys";
import { media, text } from "./testkit";
import { EASES, KEYS_MAX, type Key } from "./types";

const k = (at: number, v: number, e: Key["ease"] = "linear"): Key => ({ at, v, ease: e });

describe("ease", () => {
  it("every curve runs 0 → 1 and stays 0 / 1 outside [0, 1]", () => {
    for (const e of EASES) {
      expect(ease(e, 0)).toBe(0);
      expect(ease(e, 1)).toBe(1);
      expect(ease(e, -3)).toBe(0);
      expect(ease(e, 7)).toBe(1);
    }
  });

  it("linear t · in t³ · out 1 − (1 − t)³ · inOut smoothstep · hold steps at 1", () => {
    expect(ease("linear", 0.3)).toBeCloseTo(0.3, 12);
    expect(ease("in", 0.5)).toBe(0.125);
    expect(ease("out", 0.5)).toBe(0.875);
    expect(ease("inOut", 0.5)).toBe(0.5);
    expect(ease("inOut", 0.25)).toBeCloseTo(0.15625, 12);
    expect(ease("hold", 0.999)).toBe(0);
  });

  it("bounce is Penner's out-bounce (its four arcs), continuous and ending at 1", () => {
    expect(ease("bounce", 0.5)).toBeCloseTo(0.765625, 12);
    expect(ease("bounce", 1 / 2.75)).toBeCloseTo(1, 12);
    expect(ease("bounce", 0.9)).toBeCloseTo(0.988125, 6);
    for (let t = 0.001; t < 1; t += 0.001) expect(Math.abs(ease("bounce", t + 1e-7) - ease("bounce", t))).toBeLessThan(1e-5);
  });
});

describe("evalProp", () => {
  it("no keys: the base value (tf, text fields, effect amount)", () => {
    const m = media("i1", "t1", 0, 90, "a", 100, { tf: { x: 0.3, y: 0.5, scale: 2, rotation: 10, opacity: 0.5 } });
    expect(evalProp(m, "scale", 40)).toBe(2);
    expect(evalProp(media("i2", "t1", 0, 90), "scale", 10)).toBe(1);
    const t = text("i3", "t5", 0, 90, { x: 0.2, opacity: 0.4 });
    expect(evalTransform(t, 5)).toEqual({ x: 0.2, y: 0.25, scale: 1, rotation: 0, opacity: 0.4 });
  });

  it("holds the first value before the first key and the last after the last; eases between", () => {
    const keys = [k(10, 1, "in"), k(20, 3, "out"), k(40, 0)];
    expect(evalKeys(keys, -5, 9)).toBe(1);
    expect(evalKeys(keys, 10, 9)).toBe(1);
    expect(evalKeys(keys, 15, 9)).toBeCloseTo(1 + 2 * 0.125, 12);
    expect(evalKeys(keys, 20, 9)).toBe(3);
    expect(evalKeys(keys, 30, 9)).toBeCloseTo(3 - 3 * 0.875, 12);
    expect(evalKeys(keys, 40, 9)).toBe(0);
    expect(evalKeys(keys, 400, 9)).toBe(0);
    const m = media("i1", "t1", 0, 90, "a", 100, { kf: { scale: keys } });
    expect(evalProp(m, "scale", 15)).toBeCloseTo(1.25, 12);
    expect(isAnimated(m)).toBe(true);
    expect(isAnimated(media("i2", "t1", 0, 90))).toBe(false);
  });
});

describe("key lists", () => {
  it("normKeys: whole at, sorted, unique (last wins), clamped, known eases; the same array when legal", () => {
    const legal = [k(0, 1), k(5, 2, "out")];
    expect(normKeys(legal, [0, 10], 30)).toBe(legal);
    expect(normKeys([k(5.4, 2), k(1, 20), { at: 5, v: 3, ease: "wobble" }], [0, 10], 30)).toEqual([k(1, 10), k(5, 3)]);
    expect(normKeys("x", [0, 1], 30)).toEqual([]);
  });

  it("normKeys: at most 64, dropping the keys farthest outside the item first", () => {
    const many = Array.from({ length: 70 }, (_, i) => k(i - 3, 1));
    const out = normKeys(many, [0, 2], 60);
    expect(out).toHaveLength(KEYS_MAX);
    // −3 … 66 around [0, 59]: 66 … 62 and −3 go (ties: the later first).
    expect(out[0].at).toBe(-2);
    expect(out[out.length - 1].at).toBe(61);
  });

  it("settleKf drops props the kind cannot key and empty lists", () => {
    expect(settleKf({ amount: [k(0, 1)] }, "media", 30)).toBeUndefined();
    const kf = { scale: [k(0, 1)] };
    expect(settleKf(kf, "media", 30)).toBe(kf);
    expect(settleKf({ amount: [k(0, 2)], x: [k(0, 1)] }, "effect", 30)).toEqual({ amount: [k(0, 1)] });
  });

  it("a start trim shifts keys by −d; a split keeps both parts' motion with boundary keys", () => {
    const kf = { x: [k(0, 0), k(30, 1)] };
    expect(shiftKf(kf, 10)).toEqual({ x: [k(-10, 0), k(20, 1)] });
    const { left, right } = splitKf(kf, 12, () => 0.5, 12, 18, () => [-1, 2]);
    expect(left).toEqual({ x: [k(0, 0), k(12, 0.4), k(30, 1)] });
    expect(right).toEqual({ x: [k(-12, 0), k(0, 0.4), k(18, 1)] });
    for (const f of [0, 5, 11]) expect(evalKeys(left!.x!, f, 0)).toBeCloseTo(evalKeys(kf.x, f, 0), 12);
    for (const f of [0, 7, 17]) expect(evalKeys(right!.x!, f, 0)).toBeCloseTo(evalKeys(kf.x, f + 12, 0), 12);
  });

  it("a speed change re-times keys (merged when they land on one frame); putKey refuses a 65th key", () => {
    expect(remapKf({ y: [k(0, 1), k(10, 2), k(11, 3)] }, (a) => a / 4)).toEqual({ y: [k(0, 1), k(3, 3)] });
    const full = { x: Array.from({ length: KEYS_MAX }, (_, i) => k(i, 0)) };
    expect(putKey(full, "x", 100, 1, [0, 1])).toBe(full);
    expect(putKey(full, "x", 3, 1, [0, 1])!.x![3]).toEqual(k(3, 1));
    // A new key takes the ease of the segment it falls in.
    expect(putKey({ x: [k(0, 0, "out"), k(10, 1)] }, "x", 5, 0.2, [0, 1])).toEqual({ x: [k(0, 0, "out"), k(5, 0.2, "out"), k(10, 1)] });
  });
});
