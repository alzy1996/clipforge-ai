/** T4 sprite runs (docs/05 §9.1): moving stickers and keyed texts get a sprite per moving frame; badges per count. */
import { describe, expect, it } from "vitest";
import { media, proj, text } from "../model/testkit";
import type { Key, StickerItem } from "../model/types";
import { spriteCount, spriteRuns } from "./sprites";

const lin = (at: number, v: number): Key => ({ at, v, ease: "linear" });

/**
 * 30 fps, 120 frames:
 * - k1 TEXT 1 [0, 60): text keyed x 0.2 → 0.6 over item frames 10 … 20 (9 moving frames 11 … 19).
 * - s1 TEXT 2 [30, 90): arrow sticker, keys y 0.5 → 0.8 over item frames 0 … 4 (3 moving frames).
 * - b1 TEXT 2 [60, 120): kill badge counts 1 at 0, 2 at 20, then 2 again at 40 (no new picture).
 */
function fixture() {
  const s1: StickerItem = { id: "s1", kind: "sticker", trackId: "t6", start: 30, dur: 60, shape: "arrow", color: "#FFD400", kf: { y: [lin(0, 0.5), lin(4, 0.8)] } };
  const b1: StickerItem = {
    id: "b1",
    kind: "sticker",
    trackId: "t6",
    start: 60,
    dur: 60,
    shape: "killBadge",
    color: "#FFFFFF",
    counts: [
      { at: 0, n: 1 },
      { at: 20, n: 2 },
      { at: 40, n: 2 },
    ],
  };
  return proj([media("i0", "t1", 0, 120), text("k1", "t5", 0, 60, { kf: { x: [lin(10, 0.2), lin(20, 0.6)] } }), s1, b1]);
}

describe("spriteRuns with keys and stickers", () => {
  it("one sprite per moving frame, statics merged, badge counts cut", () => {
    const runs = spriteRuns(fixture());
    expect(runs[0].f0).toBe(0);
    expect(runs[runs.length - 1].f1).toBe(120);
    for (let i = 1; i < runs.length; i++) expect(runs[i].f0).toBe(runs[i - 1].f1);
    const animated = runs.filter((r) => r.animated);
    expect(animated.map((r) => r.f0)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 31, 32, 33]);
    const statics = runs.filter((r) => !r.animated).map((r) => [r.f0, r.f1, r.key]);
    expect(statics).toEqual([
      [0, 11, "k1:rest:0.2,0.25,1,0,1"],
      [20, 30, "k1:rest:0.6,0.25,1,0,1"],
      [30, 31, "k1:rest:0.6,0.25,1,0,1|s1:s:0.5,0.5,1,0,1"],
      [34, 60, "k1:rest:0.6,0.25,1,0,1|s1:s:0.5,0.8,1,0,1"],
      [60, 80, "s1:s:0.5,0.8,1,0,1|b1:n1"],
      [80, 90, "s1:s:0.5,0.8,1,0,1|b1:n2"],
      [90, 120, "b1:n2"],
    ]);
    // 12 moving frames + 7 distinct static pictures.
    expect(spriteCount(runs)).toBe(19);
    expect(runs.find((r) => r.f0 === 60)?.texts).toEqual([
      { id: "s1", k: 30 },
      { id: "b1", k: 0 },
    ]);
  });
});
