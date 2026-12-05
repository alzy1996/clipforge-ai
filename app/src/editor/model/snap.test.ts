import { describe, expect, it } from "vitest";
import { SNAP_PX, beatFrames, pxToFrames, snapDelta, snapTargets, wordFrames } from "./snap";
import { audio, media, proj, testAssets, testCtx, text, withAssets } from "./testkit";
import type { Ctx } from "./types";

const p = () => proj([media("i1", "t1", 0, 300), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5), text("i4", "t5", 100, 90)]);

describe("snapTargets", () => {
  it("0, the playhead and every item edge on every track, sorted, no repeats", () => {
    expect(snapTargets(p(), [], 123.4)).toEqual([0, 100, 123, 190, 300, 450, 540]);
    expect(snapTargets(p(), [], 300)).toEqual([0, 100, 190, 300, 450, 540]);
  });

  it("leaves out the dragged items (array or set)", () => {
    expect(snapTargets(p(), ["i2", "i4"], 0)).toEqual([0, 300, 450, 540]);
    expect(snapTargets(p(), new Set(["i1"]), 0)).toEqual([0, 100, 190, 300, 450, 540]);
  });

  it("a broken or negative playhead adds nothing but 0", () => {
    expect(snapTargets(proj([]), [], Number.NaN)).toEqual([0]);
    expect(snapTargets(proj([]), [], -40)).toEqual([0]);
  });
});

describe("snapDelta", () => {
  it("the smallest correction that puts any moving edge on a target", () => {
    expect(snapDelta([100, 250], [0, 103, 300], 5)).toEqual({ delta: 3, at: 103 });
    expect(snapDelta([98, 297], [100, 300], 5)).toEqual({ delta: 2, at: 100 });
    expect(snapDelta([105, 297], [100, 300], 5)).toEqual({ delta: 3, at: 300 });
  });

  it("threshold is inclusive; beyond it → no snap", () => {
    expect(snapDelta([95], [100], 5)).toEqual({ delta: 5, at: 100 });
    expect(snapDelta([94], [100], 5)).toEqual({ delta: 0, at: null });
    expect(snapDelta([], [100], 5)).toEqual({ delta: 0, at: null });
    expect(snapDelta([100], [], 5)).toEqual({ delta: 0, at: null });
  });

  it("an edge already on a target snaps with delta 0; equal distances go to the later target", () => {
    expect(snapDelta([100], [100], 5)).toEqual({ delta: 0, at: 100 });
    expect(snapDelta([100], [97, 103], 5)).toEqual({ delta: 3, at: 103 });
  });

  it("works with the pixel threshold converted at the zoom", () => {
    // 8 px at 20 px/s, 30 fps = 12 frames.
    const thr = pxToFrames(SNAP_PX, 20, 30);
    expect(thr).toBe(12);
    expect(snapDelta([288], snapTargets(p(), ["i2"], 0), thr)).toEqual({ delta: 12, at: 300 });
    expect(snapDelta([287], snapTargets(p(), ["i2"], 0), thr)).toEqual({ delta: 0, at: null });
  });
});

describe("pxToFrames", () => {
  it("px / (px per second) × fps, not rounded; 0 for a broken zoom", () => {
    expect(pxToFrames(8, 10, 30)).toBe(24);
    expect(pxToFrames(8, 400, 30)).toBeCloseTo(0.6, 12);
    expect(pxToFrames(-20, 10, 30)).toBe(-60);
    expect(pxToFrames(8, 0, 30)).toBe(0);
  });
});

describe("T6: beat and word frames", () => {
  // The song's beats (seconds into the file); words of clip "a" (VOD seconds).
  const ctx = (): Ctx => {
    const c = withAssets(testCtx(), testAssets().map((a) => (a.id === "song" ? { ...a, beats: [0.5, 1, 1.5, 30, Number.NaN] } : a)));
    return { ...c, words: { a: [{ i: 0, t0_s: 101, t1_s: 101.5, text: "go" }, { i: 1, t0_s: 99, t1_s: 99.5, text: "before" }] } };
  };
  // Song at frame 100 from 1 s into the file, 2 s long; clip "a" at 0 from 100 s, 10 s.
  const p = () => proj([media("i1", "t1", 0, 300, "a", 100), audio("m", "t3", 100, 60, "song", 1, { origin: "file" })]);

  it("beats map through the item's start and srcIn, inside it only; words through srcIn and speed", () => {
    expect(beatFrames(p(), ctx())).toEqual([100, 115]);
    expect(wordFrames(p(), ctx())).toEqual([30]);
    const fast = proj([media("i1", "t1", 0, 150, "a", 100, { speed: 2 })]);
    expect(wordFrames(fast, ctx())).toEqual([15]);
  });

  it("snapTargets adds them with a ctx, leaves out dragged items, and is unchanged without one", () => {
    expect(snapTargets(p(), [], 0, ctx())).toEqual([0, 30, 100, 115, 160, 300]);
    expect(snapTargets(p(), ["m"], 0, ctx())).toEqual([0, 30, 300]);
    expect(snapTargets(p(), [], 0)).toEqual([0, 100, 160, 300]);
  });
});
