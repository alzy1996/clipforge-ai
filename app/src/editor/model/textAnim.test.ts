/** Text animations (docs/05 §8.6): the 12 kinds In and Out at k = 0, 1, mid, last; word by word; run keys. */
import { describe, expect, it } from "vitest";
import { TEXT_ANIM_KINDS } from "./catalog";
import {
  BACK_PEAK_T,
  BLUR_EM,
  BOUNCE_Y,
  GLITCH_AMP,
  REST,
  SLIDE_X,
  SLIDE_Y,
  TILE_STILL_Q,
  ZOOM_FROM,
  animAtQ,
  animWindows,
  changeFrames,
  currentColorOf,
  easeOutBack,
  easeOutBounce,
  easeOutCubic,
  frameKey,
  glitchSlices,
  kineticTimes,
  letterCount,
  popFrames,
  seedOf,
  textAnimAt,
} from "./textAnim";
import { proj, stdTracks, text } from "./testkit";
import type { TextItem } from "./types";

const RATE = 30;
const D = 12; // animation length in these tests (0.4 s)
const ITEM = 90;

/** A 90-frame text with an In (or Out) of D frames. */
function withAnim(kind: string, side: "in" | "out", more: Partial<TextItem> = {}): TextItem {
  return text("i7", "t5", 300, ITEM, { text: "NICE SHOT", [side === "in" ? "animIn" : "animOut"]: { kind, dur: D }, ...more });
}

/** The item frames of an In at q index j (0 … D − 1) and of an Out. */
const inFrame = (j: number) => j;
const outFrame = (j: number) => ITEM - D + j;

describe("easings", () => {
  it("are Penner's, from 0 to 1", () => {
    for (const f of [easeOutCubic, easeOutBack, easeOutBounce]) {
      expect(f(0)).toBeCloseTo(0, 12);
      expect(f(1)).toBeCloseTo(1, 12);
    }
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 12);
    // easeOutBack overshoots to ≈ 1.10 at t ≈ 0.581 (the Pop tile's still).
    expect(BACK_PEAK_T).toBeCloseTo(0.5806, 3);
    expect(easeOutBack(BACK_PEAK_T)).toBeCloseTo(1.0998, 3);
    expect(easeOutBounce(0.5)).toBeCloseTo(0.765625, 12);
  });
});

describe("the 12 kinds, In and Out at k = 0, 1, mid, last", () => {
  const kinds = TEXT_ANIM_KINDS.filter((k) => k.id !== "kinetic").map((k) => k.id);
  it("covers the catalog's 11 timed kinds (word by word is tested below)", () => {
    expect(kinds).toEqual(["fade", "pop", "typewriter", "slideUp", "slideDown", "slideLeft", "slideRight", "bounce", "glitch", "zoom", "blur"]);
  });

  // q = j / D for In frame j; the Out runs the same backwards: Out frame j has q = (D − 1 − j) / D.
  const qs = [0, 1, 6, 11].map((j) => j / D);
  const expected = (kind: string, q: number) => animAtQ(kind, q, { id: "i7", text: "NICE SHOT" }, 0);

  for (const kind of ["fade", "pop", "typewriter", "slideUp", "slideDown", "slideLeft", "slideRight", "bounce", "glitch", "zoom", "blur"]) {
    it(`${kind}: In at 0, 1, mid, last; Out mirrors it; rest outside`, () => {
      const In = withAnim(kind, "in");
      const Out = withAnim(kind, "out");
      [0, 1, 6, 11].forEach((j, n) => {
        const a = textAnimAt(In, inFrame(j), RATE);
        const b = textAnimAt(Out, outFrame(D - 1 - j), RATE);
        const e = expected(kind, qs[n]);
        for (const s of [a, b]) {
          expect(s.animated).toBe(true);
          expect(s.opacity).toBeCloseTo(e.opacity, 12);
          expect(s.dx).toBeCloseTo(e.dx, 12);
          expect(s.dy).toBeCloseTo(e.dy, 12);
          expect(s.scale).toBeCloseTo(e.scale, 12);
          expect(s.blurEm).toBeCloseTo(e.blurEm, 12);
          expect(s.reveal).toEqual(e.reveal);
          expect(s.glitch?.amp ?? 0).toBeCloseTo(e.glitch?.amp ?? 0, 12);
        }
      });
      // Rest right after the In and right before the Out; the item's last frame is the Out's start state.
      expect(textAnimAt(In, D, RATE)).toEqual({ ...REST });
      expect(textAnimAt(Out, ITEM - D - 1, RATE)).toEqual({ ...REST });
      const lastOut = textAnimAt(Out, ITEM - 1, RATE);
      const first = expected(kind, 0);
      expect(lastOut.opacity).toBeCloseTo(first.opacity, 12);
      expect(lastOut.scale).toBeCloseTo(first.scale, 12);
    });
  }

  it("each kind's numbers at the start, middle and end", () => {
    const at = (kind: string, q: number) => animAtQ(kind, q, { id: "i7", text: "NICE SHOT" }, 3);
    expect(at("fade", 0).opacity).toBe(0);
    expect(at("fade", 0.5).opacity).toBe(0.5);
    // Pop: zero size at k = 0, opacity full after 40 % of the motion.
    expect(at("pop", 0)).toMatchObject({ scale: 0, opacity: 0 });
    expect(at("pop", 0.4).opacity).toBe(1);
    // Typewriter EN: letters (spaces not counted).
    expect(letterCount("NICE SHOT")).toBe(8);
    expect(at("typewriter", 0.5).reveal).toEqual({ unit: "letters", n: 4 });
    expect(at("typewriter", 0.99).reveal).toEqual({ unit: "letters", n: 7 });
    // Slides start 20 % of H / 25 % of W away and fade in.
    expect(at("slideUp", 0)).toMatchObject({ dy: SLIDE_Y, opacity: 0 });
    expect(at("slideDown", 0).dy).toBe(-SLIDE_Y);
    expect(at("slideLeft", 0).dx).toBe(SLIDE_X);
    expect(at("slideRight", 0).dx).toBe(-SLIDE_X);
    expect(at("slideUp", 0.5).dy).toBeCloseTo((1 - 0.875) * SLIDE_Y, 12);
    // Bounce drops from 15 % of H above, fully shown.
    expect(at("bounce", 0)).toMatchObject({ dy: -BOUNCE_Y, opacity: 1 });
    // Glitch: amplitude 4 % of W shrinking to 0, seeded by the item id, per frame.
    expect(at("glitch", 0).glitch).toEqual({ amp: GLITCH_AMP, seed: seedOf("i7"), k: 3 });
    expect(at("glitch", 0.75).glitch?.amp).toBeCloseTo(0.01, 12);
    // Zoom 1.6 → 1, Blur 0.08 em → 0, both with a fade.
    expect(at("zoom", 0)).toMatchObject({ scale: ZOOM_FROM, opacity: 0 });
    expect(at("blur", 0)).toMatchObject({ blurEm: BLUR_EM, opacity: 0 });
    expect(at("blur", 0.5).blurEm).toBeCloseTo(BLUR_EM / 2, 12);
    // An unknown kind is at rest.
    expect(at("spin", 0.2)).toEqual({ ...REST });
  });

  it("Typewriter on any Arabic reveals whole words, never letters (In and Out)", () => {
    const ar = withAnim("typewriter", "in", { text: "GG يا شباب" });
    expect(textAnimAt(ar, 0, RATE).reveal).toEqual({ unit: "words", n: 0 });
    expect(textAnimAt(ar, 4, RATE).reveal).toEqual({ unit: "words", n: 1 });
    expect(textAnimAt(ar, 8, RATE).reveal).toEqual({ unit: "words", n: 2 });
    expect(textAnimAt(ar, 11, RATE).reveal).toEqual({ unit: "words", n: 2 });
    const out = withAnim("typewriter", "out", { text: "يا شباب" });
    expect(textAnimAt(out, ITEM - D, RATE).reveal).toEqual({ unit: "words", n: 1 });
    expect(textAnimAt(out, ITEM - 1, RATE).reveal).toEqual({ unit: "words", n: 0 });
  });

  it("In and Out on one item: each in its own window", () => {
    const both = text("i7", "t5", 0, 60, { animIn: { kind: "fade", dur: 10 }, animOut: { kind: "zoom", dur: 20 } });
    expect(animWindows(both)).toEqual({ in: [0, 10], out: [40, 60] });
    expect(textAnimAt(both, 5, RATE).opacity).toBe(0.5);
    expect(textAnimAt(both, 20, RATE).animated).toBe(false);
    expect(textAnimAt(both, 59, RATE).scale).toBeCloseTo(ZOOM_FROM - (ZOOM_FROM - 1) * easeOutCubic(0), 12);
    // Outside the item: rest.
    expect(textAnimAt(both, -1, RATE)).toEqual({ ...REST });
    expect(textAnimAt(both, 60, RATE)).toEqual({ ...REST });
  });
});

describe("word by word (kinetic)", () => {
  const k = (more: Partial<TextItem>) => text("i9", "t5", 0, 60, { text: "one two three", animIn: { kind: "kinetic", dur: 60 }, ...more });

  it("each word pops in over 0.2 s at its wordAt; the newest is current", () => {
    const it0 = k({ wordAt: [0, 10, 30] });
    expect(popFrames(RATE)).toBe(6);
    const at = (f: number) => textAnimAt(it0, f, RATE);
    expect(at(0).words).toEqual([
      { scale: 0, opacity: 0 },
      { scale: 0, opacity: 0 },
      { scale: 0, opacity: 0 },
    ]);
    expect(at(0).current).toBe(0);
    expect(at(3).words?.[0].scale).toBeCloseTo(easeOutBack(0.5), 12);
    expect(at(6).words?.[0]).toEqual({ scale: 1, opacity: 1 });
    expect(at(9)).toMatchObject({ current: 0, animated: false });
    expect(at(10)).toMatchObject({ current: 1, animated: true });
    expect(at(40)).toMatchObject({ current: 2, animated: false });
    expect(at(40).words).toEqual([1, 1, 1].map(() => ({ scale: 1, opacity: 1 })));
  });

  it("no wordAt: words evenly over [0, max(1, span − pop − 0.5 s))", () => {
    // 60 − 6 − 15 = 39 frames for 3 words.
    expect(kineticTimes(k({}), RATE)).toEqual([0, 13, 26]);
    // A short item still starts every word at once or later, never before 0.
    expect(kineticTimes(text("i9", "t5", 0, 10, { text: "a b", animIn: { kind: "kinetic", dur: 10 } }), RATE)).toEqual([0, 0]);
    // A stale wordAt (wrong count) falls back to even spacing.
    expect(kineticTimes(k({ wordAt: [0, 5] }), RATE)).toEqual([0, 13, 26]);
  });

  it("an Out after word by word moves all the words", () => {
    const it0 = k({ wordAt: [0, 10, 20], animIn: { kind: "kinetic", dur: 48 }, animOut: { kind: "fade", dur: 12 } });
    const s = textAnimAt(it0, 54, RATE);
    expect(s.words?.every((w) => w.opacity === 1)).toBe(true);
    expect(s.current).toBe(2);
    expect(s.opacity).toBeCloseTo(5 / 12, 12);
  });

  it("the current-word colour is the caption preset's, on the Captions track only", () => {
    const tracks = stdTracks().map((t) => (t.id === "t6" ? { ...t, role: "captions" as const } : t));
    const cap = text("i9", "t6", 0, 60, { text: "a b", animIn: { kind: "kinetic", dur: 60 } });
    const own = { ...cap, trackId: "t5" };
    const p = proj([cap, own], tracks);
    expect(currentColorOf(p, {}, cap)).toBe("#FFD60A");
    expect(currentColorOf(p, { captionPreset: { colors: { current: "#00FF00" } } as never }, cap)).toBe("#00FF00");
    expect(currentColorOf(p, {}, own)).toBeNull();
    expect(currentColorOf(p, {}, { ...cap, animIn: null })).toBeNull();
  });
});

describe("static keys and change frames (the export's sprite runs)", () => {
  it("animated frames have no key; static ones share one", () => {
    const it0 = text("i1", "t5", 0, 60, { animIn: { kind: "fade", dur: 10 }, animOut: { kind: "pop", dur: 5 } });
    expect(frameKey(it0, 0, RATE)).toBeNull();
    expect(frameKey(it0, 9, RATE)).toBeNull();
    expect(frameKey(it0, 10, RATE)).toBe("rest");
    expect(frameKey(it0, 54, RATE)).toBe("rest");
    expect(frameKey(it0, 55, RATE)).toBeNull();
    expect(changeFrames(it0, RATE)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 55, 56, 57, 58, 59]);
  });

  it("word by word: changes only inside the pops; between them static per words shown", () => {
    const it0 = text("i1", "t5", 0, 60, { text: "a b", animIn: { kind: "kinetic", dur: 60 }, wordAt: [0, 30] });
    expect(changeFrames(it0, RATE)).toEqual([0, 1, 2, 3, 4, 5, 6, 30, 31, 32, 33, 34, 35, 36]);
    expect(frameKey(it0, 10, RATE)).toBe("w1:0");
    expect(frameKey(it0, 40, RATE)).toBe("w2:1");
  });

  it("a static text changes nowhere but its first frame", () => {
    expect(changeFrames(text("i1", "t5", 0, 60), RATE)).toEqual([0]);
  });
});

describe("glitch slices", () => {
  it("are deterministic per seed and frame, 3 sorted slices inside the box", () => {
    const a = glitchSlices(seedOf("i7"), 4);
    expect(glitchSlices(seedOf("i7"), 4)).toEqual(a);
    expect(glitchSlices(seedOf("i7"), 5)).not.toEqual(a);
    expect(glitchSlices(seedOf("i8"), 4)).not.toEqual(a);
    expect(a).toHaveLength(3);
    for (const s of a) {
      expect(s.y0).toBeGreaterThanOrEqual(0);
      expect(s.y1).toBeLessThanOrEqual(1);
      expect(s.y1 - s.y0).toBeGreaterThanOrEqual(0.08 - 1e-12);
      expect(Math.abs(s.shift)).toBeGreaterThanOrEqual(1 / 3);
      expect(Math.abs(s.shift)).toBeLessThanOrEqual(1);
    }
    expect([...a].sort((x, y) => x.y0 - y.y0)).toEqual(a);
  });
});

describe("tile stills", () => {
  it("every kind has a characteristic still progress", () => {
    for (const k of TEXT_ANIM_KINDS) expect(TILE_STILL_Q[k.id]).toBeGreaterThan(0);
    expect(animAtQ("pop", TILE_STILL_Q.pop, { id: "x", text: "Pop" }).scale).toBeGreaterThan(1.09);
  });
});
