/** The export's text sprite runs (docs/05 §8.6): computed analytically; the count is pinned for a fixture. */
import { describe, expect, it } from "vitest";
import { media, proj, stdTracks, text } from "../model/testkit";
import { spriteCount, spriteName, spritePlan, spriteRuns } from "./sprites";

/**
 * The fixture timeline, 30 fps, 240 frames (MEDIA 1 0–240):
 * - i1 TEXT 1 [0, 60): static.
 * - i2 TEXT 2 [30, 120): fade In 10, pop Out 6.
 * - i3 TEXT 1 [150, 210): word by word "one two three" at wordAt 0, 20, 40 (pop 6 frames each).
 * - i4 on a hidden TEXT 3 [0, 240): never drawn.
 */
function fixture() {
  const tracks = [...stdTracks(), { id: "t7", kind: "text" as const, n: 3, main: false, hidden: true, locked: false }];
  return proj(
    [
      media("i0", "t1", 0, 240),
      text("i1", "t5", 0, 60),
      text("i2", "t6", 30, 90, { animIn: { kind: "fade", dur: 10 }, animOut: { kind: "pop", dur: 6 } }),
      text("i3", "t5", 150, 60, { text: "one two three", animIn: { kind: "kinetic", dur: 60 }, wordAt: [0, 20, 40] }),
      text("i4", "t7", 0, 240, { animIn: { kind: "glitch", dur: 12 } }),
    ],
    tracks,
  );
}

describe("spriteRuns", () => {
  it("covers [0, frames) without gaps, sorted", () => {
    const runs = spriteRuns(fixture());
    expect(runs[0].f0).toBe(0);
    expect(runs[runs.length - 1].f1).toBe(240);
    for (let i = 1; i < runs.length; i++) expect(runs[i].f0).toBe(runs[i - 1].f1);
    expect(runs.every((r) => r.f1 > r.f0)).toBe(true);
  });

  it("one sprite per static run, one per animated frame: the fixture needs 41 files", () => {
    const runs = spriteRuns(fixture());
    const animated = runs.filter((r) => r.animated);
    // Fade In 10 + Pop Out 6 + three word pops of 6 = 34 animated frames.
    expect(animated).toHaveLength(34);
    expect(animated.every((r) => r.f1 - r.f0 === 1)).toBe(true);
    const statics = runs.filter((r) => !r.animated).map((r) => [r.f0, r.f1, r.key]);
    expect(statics).toEqual([
      [0, 30, "i1:rest"],
      [40, 60, "i1:rest|i2:rest"],
      [60, 114, "i2:rest"],
      [120, 150, ""],
      [156, 170, "i3:w1:0"],
      [176, 190, "i3:w2:1"],
      [196, 210, "i3:w3:2"],
      [210, 240, ""],
    ]);
    // 34 + 8 = 42 runs; the two no-text runs share one blank file: 41 files.
    expect(runs).toHaveLength(42);
    expect(spriteCount(runs)).toBe(41);
  });

  it("draws the preview's texts: hidden tracks never, TEXT 1 under TEXT 2", () => {
    const runs = spriteRuns(fixture());
    expect(runs.some((r) => r.texts.some((t) => t.id === "i4"))).toBe(false);
    const both = runs.find((r) => r.f0 === 40);
    expect(both?.texts).toEqual([
      { id: "i1", k: 40 },
      { id: "i2", k: 10 },
    ]);
  });

  it("a timeline with no text is one blank run", () => {
    const p = proj([media("i0", "t1", 0, 90)]);
    expect(spriteRuns(p)).toEqual([{ f0: 0, f1: 90, key: "", animated: false, texts: [] }]);
  });
});

describe("spritePlan (gfx_<aspect>.json)", () => {
  it("names files as export.put allows, shares identical pictures, keeps the runs gap-free", () => {
    const p = fixture();
    const { manifest, draw } = spritePlan(p, "9x16");
    expect(manifest).toMatchObject({ v: 1, aspect: "9x16", w: 1080, h: 1920, rate: { num: 30, den: 1 }, frames: 240 });
    expect(manifest.files).toHaveLength(41);
    expect(new Set(manifest.files).size).toBe(41);
    for (const f of manifest.files) expect(f).toMatch(/^[a-z0-9_.-]{1,64}\.png$/);
    expect(manifest.files).toContain(spriteName("9x16", "blank"));
    expect(manifest.runs.filter((r) => r.file === "t9x16_blank.png").map((r) => [r.f0, r.f1])).toEqual([
      [120, 150],
      [210, 240],
    ]);
    expect(spriteName("16x9", 12)).toBe("t16x9_00012.png");
    expect(draw.size).toBe(41);
  });
});
