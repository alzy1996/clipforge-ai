/** Text layout helpers (docs/05 §8.6): directions, fonts, the edge margin, line assembly from DOM rects. */
import { describe, expect, it } from "vitest";
import { DEFAULT_TEXT_STYLE } from "../model/types";
import { K916, TEXT_EDGE_FRAC, edgeMargin, edgeShare } from "./look";
import {
  OUT_SIZE,
  assembleLines,
  canvasFont,
  canvasSize,
  firstStrongDir,
  fontPx,
  fontSpec,
  measureKey,
  paragraphAt,
  paragraphDirs,
  placeCentre,
  placeLayout,
  wordTokens,
  type RawMeasure,
  type RawRect,
} from "./textLayout";

describe("directions (unicode-bidi: plaintext)", () => {
  it("the first strong letter decides; digits and punctuation do not", () => {
    expect(firstStrongDir("GG يا شباب")).toBe("ltr");
    expect(firstStrongDir("يا شباب GG")).toBe("rtl");
    expect(firstStrongDir("123 !! يا")).toBe("rtl");
    expect(firstStrongDir("١٢٣ GG")).toBe("ltr");
    expect(firstStrongDir("42 !?")).toBeNull();
    expect(firstStrongDir("שלום")).toBe("rtl");
  });
  it("each paragraph (typed line) has its own; none = LTR", () => {
    expect(paragraphDirs("GG\nيا شباب\n42")).toEqual(["ltr", "rtl", "ltr"]);
    expect(paragraphAt("ab\ncd\nef", 0)).toBe(0);
    expect(paragraphAt("ab\ncd\nef", 3)).toBe(1);
    expect(paragraphAt("ab\ncd\nef", 6)).toBe(2);
  });
  it("words are the space-separated ones, with UTF-16 offsets", () => {
    expect(wordTokens("  GG  يا\nشباب ")).toEqual([
      { i: 0, text: "GG", start: 2, end: 4 },
      { i: 1, text: "يا", start: 6, end: 8 },
      { i: 2, text: "شباب", start: 9, end: 13 },
    ]);
  });
});

describe("fonts at export size", () => {
  it("size is px at 1080 of frame height; Arabic gets no letter spacing", () => {
    expect(fontPx(72, 1080)).toBe(72);
    expect(fontPx(54, 1920)).toBe(96);
    const en = fontSpec({ ...DEFAULT_TEXT_STYLE, borderOpacity: 1 }, 72, 1080, "NICE");
    expect(en).toEqual({
      css: '900 72px "CF Text Nunito", "CF Text Cairo", sans-serif',
      px: 72,
      letterSpacingPx: 0.015 * 72,
      lineHeightPx: 1.2 * 72,
      strokePx: 0.08 * 72,
    });
    expect(fontSpec(DEFAULT_TEXT_STYLE, 72, 1080, "GG يا").letterSpacingPx).toBe(0);
    expect(fontSpec(DEFAULT_TEXT_STYLE, 72, 1080, "GG").strokePx).toBe(0);
    expect(canvasFont({ font: "Cairo", weight: 400, italic: true }, 10)).toBe('italic 400 10px "CF Text Cairo", "CF Text Inter", sans-serif');
  });
  it("the measure key ignores the place, not the words, style, size or frame", () => {
    const k = measureKey("a", DEFAULT_TEXT_STYLE, 72, 1920, 1080);
    expect(measureKey("a", DEFAULT_TEXT_STYLE, 72, 1920, 1080)).toBe(k);
    expect(measureKey("b", DEFAULT_TEXT_STYLE, 72, 1920, 1080)).not.toBe(k);
    expect(measureKey("a", DEFAULT_TEXT_STYLE, 54, 1920, 1080)).not.toBe(k);
    expect(measureKey("a", DEFAULT_TEXT_STYLE, 72, 1080, 1920)).not.toBe(k);
  });
});

describe("placement: TEXT_EDGE_FRAC inside the frame (decision 11)", () => {
  it("is 1.5 % of min(w, h): 16.2 px at 1080, ≈ 6 px on a 400-px preview", () => {
    expect(TEXT_EDGE_FRAC).toBe(0.015);
    expect(K916).toBe(0.75);
    expect(edgeMargin(1920, 1080)).toBeCloseTo(16.2, 12);
    expect(edgeMargin(1080, 1920)).toBeCloseTo(16.2, 12);
    expect(edgeMargin(711, 400)).toBeCloseTo(6, 12);
    expect(edgeShare(100, 500, 6)).toBeCloseTo(112 / 500, 12);
    expect(edgeShare(100, 0, 6)).toBe(0);
  });
  it("keeps the box inside, centred when it cannot fit, the same at any scale", () => {
    // A 400 × 100 box pushed into the top-left corner of 1920 × 1080.
    const c = placeCentre(0, 0, 400, 100, 1920, 1080);
    expect(c.x * 1920 - 200).toBeCloseTo(16.2, 9);
    expect(c.y * 1080 - 50).toBeCloseTo(16.2, 9);
    // The same text on a half-size preview lands at the same shares.
    const h = placeCentre(0, 0, 200, 50, 960, 540);
    expect(h.x).toBeCloseTo(c.x, 12);
    expect(h.y).toBeCloseTo(c.y, 12);
    expect(placeCentre(0.3, 0.6, 2000, 100, 1920, 1080).x).toBe(0.5);
    expect(placeCentre(0.3, 0.6, 400, 100, 1920, 1080)).toEqual({ x: 0.3, y: 0.6 });
  });
  it("export sizes per format; the preview canvas is the frame × DPR, capped at that size", () => {
    expect(OUT_SIZE["16x9"]).toEqual({ w: 1920, h: 1080 });
    expect(OUT_SIZE["9x16"]).toEqual({ w: 1080, h: 1920 });
    expect(canvasSize({ width: 640, height: 360 }, "16x9", 2)).toEqual({ w: 1280, h: 720 });
    expect(canvasSize({ width: 1600, height: 900 }, "16x9", 2)).toEqual({ w: 1920, h: 1080 });
    expect(canvasSize({ width: 225, height: 400 }, "9x16", 1.5)).toEqual({ w: 338, h: 600 });
  });
});

describe("assembleLines (DOM rects → lines and words)", () => {
  const style = { ...DEFAULT_TEXT_STYLE, size: 100 };
  const font = fontSpec(style, 100, 1080, "x");
  const r = (left: number, top: number, width: number): RawRect => ({ left, top, width, height: 110 });
  const base = (text: string, rects: RawRect[][], more: Partial<RawMeasure> = {}): RawMeasure => ({
    text,
    style,
    font,
    boxW: 500,
    boxH: 260,
    wordsLeft: 30,
    wordsTop: 10,
    wordsH: 240,
    baselineOff: 92,
    rects,
    ...more,
  });

  it("puts words on line boxes of equal height, whole lines in logical order", () => {
    const m = assembleLines(base("NICE SHOT\nGG", [[r(30, 15, 200)], [r(260, 15, 200)], [r(180, 135, 120)]]));
    expect(m.lines).toHaveLength(2);
    expect(m.lines[0]).toMatchObject({ dir: "ltr", text: "NICE SHOT", x: 30, w: 430, top: 10, baseline: 102, justified: false });
    expect(m.lines[1]).toMatchObject({ text: "GG", x: 180, w: 120, top: 130, baseline: 222 });
    expect(m.words.map((w) => [w.i, w.line])).toEqual([
      [0, 0],
      [1, 0],
      [2, 1],
    ]);
    expect(m.wordCount).toBe(3);
  });

  it("an Arabic paragraph is RTL even after an English one; its line text stays logical", () => {
    const m = assembleLines(base("GG\nيا شباب", [[r(30, 15, 100)], [r(300, 135, 80)], [r(100, 135, 180)]]));
    expect(m.lines[1]).toMatchObject({ dir: "rtl", text: "يا شباب", x: 100, w: 280 });
  });

  it("justified lines are all but each paragraph's last", () => {
    const js = { ...style, align: "justify" as const };
    const m = assembleLines(base("aa bb cc", [[r(30, 15, 100)], [r(400, 15, 100)], [r(30, 135, 100)]], { style: js }));
    expect(m.lines.map((l) => l.justified)).toEqual([true, false]);
  });

  it("an empty typed line keeps its place; a word broken over lines becomes pieces", () => {
    const m = assembleLines(base("a\n\nb", [[r(30, 15, 50)], [r(30, 255, 50)]], { wordsH: 360 }));
    expect(m.lines.map((l) => l.text)).toEqual(["a", "", "b"]);
    expect(m.words[1].line).toBe(2);

    const long = "ABCDEF";
    const pieces = {
      0: [...long].map((ch, k) => ({ text: ch, start: k, end: k + 1, rects: [r(k < 4 ? 30 + k * 100 : 30 + (k - 4) * 100, k < 4 ? 15 : 135, 100)] })),
    };
    const b = assembleLines(base(long, [[r(30, 15, 400), r(30, 135, 200)]], { pieces }));
    expect(b.words.map((w) => [w.text, w.line, w.x, w.w])).toEqual([
      ["ABCD", 0, 30, 400],
      ["EF", 1, 30, 200],
    ]);
    expect(b.lines.map((l) => l.text)).toEqual(["ABCD", "EF"]);
  });

  it("placeLayout centres the box at the place, inside the edge margin", () => {
    const m = assembleLines(base("GG", [[r(30, 15, 100)]], { boxW: 200, boxH: 100, wordsH: 120 }));
    const l = placeLayout(m, "16x9", 1920, 1080, 0.5, 0.99);
    expect(l.box).toEqual({ x: 860, y: 1080 - 16.2 - 100, w: 200, h: 100 });
  });
});
