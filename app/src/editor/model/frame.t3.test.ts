import { describe, expect, it } from "vitest";
import { nextLayersAt, nextPictureAt, resolveFrame } from "./frame";
import { media, proj, stdTracks, trans } from "./testkit";
import type { Project } from "./types";

/** MEDIA 1: i1 = a 0–300, i2 = b 300–450, i3 = c 450–540; a 16-frame fade on i1 | i2 (292–308). */
const withFade = (more: Partial<Project> = {}): Project =>
  proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5)], stdTracks(), 100, {
    transitions: [trans("x1", "i1", 16)],
    ...more,
  });

describe("resolveFrame T3: layers, trans and sound fades over the plan (docs/05 §8.3)", () => {
  it("keeps T2's picture (a before the cut, b from it) while drawing both layers in the window", () => {
    const p = withFade();
    const before = resolveFrame(p, 296);
    expect(before.picture?.item.id).toBe("i1");
    expect(before.layers.map((l) => l.item.id)).toEqual(["i1", "i2"]);
    expect(before.trans).toMatchObject({ kind: "fade", k: 4, n: 16 });
    const after = resolveFrame(p, 304);
    expect(after.picture?.item.id).toBe("i2");
    expect(after.layers.map((l) => l.item.id)).toEqual(["i1", "i2"]);
    // a runs into its tail: VOD 100 + 304/30 s.
    expect(after.layers[0].srcTime).toBeCloseTo(100 + 304 / 30, 9);
    expect(after.layers[0].srcFrame).toBe(Math.floor((100 + 304 / 30) * 30 + 1e-6));
  });

  it("one layer and no transition outside windows", () => {
    const v = resolveFrame(withFade(), 100);
    expect(v.layers.map((l) => l.item.id)).toEqual(["i1"]);
    expect(v.trans).toBeNull();
    expect(v.sounds.map((s) => [s.item.id, s.fade])).toEqual([["i1", 1]]);
  });

  it("sounds under the window carry equal-power fades", () => {
    const v = resolveFrame(withFade(), 300);
    const f = Object.fromEntries(v.sounds.map((s) => [s.item.id, s.fade]));
    expect(f.i1 ** 2 + f.i2 ** 2).toBeCloseTo(1, 2);
  });

  it("with no transitions every T3 field is T2's (one layer, fade 1)", () => {
    const p = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200)]);
    for (const f of [0, 150, 299, 300, 449]) {
      const v = resolveFrame(p, f);
      expect(v.layers.map((l) => l.item.id)).toEqual([v.picture!.item.id]);
      expect(v.trans).toBeNull();
      expect(v.sounds.every((s) => s.fade === 1)).toBe(true);
    }
  });
});

describe("nextLayersAt (the incoming clip is the next to preload)", () => {
  it("before a window: the window, with b fresh", () => {
    const n = nextLayersAt(withFade(), 250)!;
    expect(n.frame).toBe(292);
    expect(n.fresh.map((l) => l.item.id)).toEqual(["i2"]);
    expect(n.layers.map((l) => l.item.id)).toEqual(["i1", "i2"]);
  });

  it("inside a window: the clip after the next cut", () => {
    const n = nextLayersAt(withFade(), 300)!;
    expect(n.fresh.map((l) => l.item.id)).toEqual(["i3"]);
    expect(n.frame).toBe(450);
  });

  it("agrees with nextPictureAt on hard cuts", () => {
    const p = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200)]);
    expect(nextLayersAt(p, 10)!.fresh[0].item.id).toBe(nextPictureAt(p, 10)!.item.id);
    expect(nextLayersAt(p, 400)).toBeNull();
  });
});
