/** The T4 screens' maths (t4ui.ts): speed curve, ramp point edits, crop drags, key marks, targets. */
import { describe, expect, it } from "vitest";
import { media, proj } from "./model/testkit";
import type { Key, MediaItem, RampPoint } from "./model/types";
import {
  addRampPoint,
  curvePoints,
  dragCrop,
  fromShown,
  isFlat,
  keyMarks,
  keyState,
  moveRampPoint,
  nearKey,
  pictureTarget,
  removeRampPoint,
  shareToSpeed,
  speedToShare,
  stepSpeed,
  toShown,
} from "./t4ui";

const k = (at: number, v: number): Key => ({ at, v, ease: "linear" });

describe("speed curve scale", () => {
  it("puts 4× at the top, 1× in the middle and 0.25× at the bottom (log scale)", () => {
    expect(speedToShare(4)).toBeCloseTo(0);
    expect(speedToShare(1)).toBeCloseTo(0.5);
    expect(speedToShare(0.25)).toBeCloseTo(1);
    expect(speedToShare(2)).toBeCloseTo(0.25);
    expect(speedToShare(100)).toBeCloseTo(0);
  });

  it("reads a height back to a speed, snapping near 1×", () => {
    expect(shareToSpeed(0)).toBe(4);
    expect(shareToSpeed(1)).toBe(0.25);
    expect(shareToSpeed(0.25)).toBe(2);
    expect(shareToSpeed(0.51)).toBe(1);
    for (const s of [0.25, 0.5, 2, 3, 4]) expect(shareToSpeed(speedToShare(s))).toBeCloseTo(s, 2);
  });

  it("arrow steps go up and down and pass through 1×", () => {
    expect(stepSpeed(1, 1)).toBeGreaterThan(1);
    expect(stepSpeed(1, -1)).toBeLessThan(1);
    expect(stepSpeed(4, 1)).toBe(4);
    expect(stepSpeed(0.25, -1)).toBe(0.25);
    expect(stepSpeed(0.95, 1)).toBe(1);
  });
});

describe("ramp point edits", () => {
  const it0 = { srcIn: 10, srcLen: 4, speed: 1 } as Pick<MediaItem, "srcIn" | "srcLen" | "speed" | "ramp">;
  const span = { a: 10, b: 14 };

  it("a constant clip edits as two points over its span", () => {
    expect(curvePoints(it0)).toEqual([
      { src: 10, speed: 1 },
      { src: 14, speed: 1 },
    ]);
    const ramp: RampPoint[] = [
      { src: 10, speed: 1 },
      { src: 12, speed: 0.5 },
      { src: 14, speed: 1 },
    ];
    expect(curvePoints({ ...it0, ramp })).toEqual(ramp);
  });

  it("adds a point in order, refuses one on top of another or past 32", () => {
    const two = curvePoints(it0);
    const three = addRampPoint(two, span, 12, 0.5)!;
    expect(three.map((p) => p.src)).toEqual([10, 12, 14]);
    expect(addRampPoint(three, span, 12.01, 2)).toBeNull();
    let many: RampPoint[] = two;
    for (let i = 1; i <= 30; i++) many = addRampPoint(many, span, 10 + (i * 4) / 31, 1)!;
    expect(many).toHaveLength(32);
    expect(addRampPoint(many, span, 13.99, 1)).toBeNull();
  });

  it("a moved point never crosses its neighbours; the ends keep their second", () => {
    const pts = addRampPoint(curvePoints(it0), span, 12, 1)!;
    const a = moveRampPoint(pts, 1, span, 20, 3);
    expect(a[1].src).toBeCloseTo(13.98);
    expect(a[1].speed).toBe(3);
    const b = moveRampPoint(pts, 0, span, 11, 0.1);
    expect(b[0]).toEqual({ src: 10, speed: 0.25 });
    expect(removeRampPoint(pts, 1)).toEqual([pts[0], pts[2]]);
    expect(removeRampPoint(curvePoints(it0), 0)).toBeNull();
    expect(isFlat(pts)).toBe(true);
    expect(isFlat(a)).toBe(false);
  });
});

describe("crop drags", () => {
  const none = { l: 0, t: 0, r: 0, b: 0 };
  it("an edge moves inward and stops at the frame and at 90 %", () => {
    expect(dragCrop(none, "l", 0.2, 0)).toEqual({ l: 0.2, t: 0, r: 0, b: 0 });
    expect(dragCrop(none, "l", -0.2, 0)).toEqual(none);
    expect(dragCrop(none, "r", -0.3, 0)).toEqual({ l: 0, t: 0, r: 0.3, b: 0 });
    expect(dragCrop({ l: 0.5, t: 0, r: 0, b: 0 }, "r", -0.9, 0).r).toBeCloseTo(0.4);
    expect(dragCrop(none, "br", -0.1, -0.2)).toEqual({ l: 0, t: 0, r: 0.1, b: 0.2 });
    expect(dragCrop(none, "tl", 0.1, 0.2)).toEqual({ l: 0.1, t: 0.2, r: 0, b: 0 });
  });

  it("the box moves without changing size, inside the frame", () => {
    const c = { l: 0.1, t: 0.1, r: 0.3, b: 0.3 };
    expect(dragCrop(c, "move", 0.2, -0.5)).toEqual({ l: 0.3, t: 0, r: 0.1, b: 0.4 });
    const m = dragCrop(c, "move", 1, 1);
    expect(m.l + m.r).toBeCloseTo(0.4);
    expect(m.r).toBe(0);
  });
});

describe("keys on screen", () => {
  const item = media("i1", "t1", 0, 100, "a", 0, { kf: { x: [k(-5, 0), k(10, 0.2), k(40, 0.8)], scale: [k(10, 1), k(90, 2), k(120, 1)] } });

  it("one diamond per key time inside the block, with its props", () => {
    expect(keyMarks(item, ["x", "y", "scale"])).toEqual([
      { at: 10, props: ["x", "scale"] },
      { at: 40, props: ["x"] },
      { at: 90, props: ["scale"] },
    ]);
  });

  it("key state and the keys before / after the playhead", () => {
    expect(keyState(item, "x", 10)).toBe("on");
    expect(keyState(item, "x", 11)).toBe("off");
    expect(keyState(item, "y", 10)).toBe("none");
    expect(nearKey(item, ["x", "scale"], 40, 1)).toBe(90);
    expect(nearKey(item, ["x", "scale"], 40, -1)).toBe(10);
    expect(nearKey(item, ["x"], 40, 1)).toBeNull();
  });

  it("shown units round-trip", () => {
    expect(toShown("scale", 1.25)).toBe(125);
    expect(fromShown("scale", 125)).toBe(1.25);
    expect(toShown("rotation", 12.4)).toBe(12);
  });
});

describe("picture target", () => {
  const p = proj([media("i1", "t1", 0, 60), media("i2", "t1", 60, 60)]);
  it("the newest selected picture, else MEDIA 1 under the playhead, else none", () => {
    expect(pictureTarget(p, ["i1"], 90)?.id).toBe("i1");
    expect(pictureTarget(p, [], 90)?.id).toBe("i2");
    expect(pictureTarget(p, [], 500)).toBeNull();
  });
});
