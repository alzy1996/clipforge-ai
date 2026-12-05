/**
 * Drawing texts (docs/05 §8.6) against a recording 2D context: whole lines vs words, direction per
 * line, stroke under fill, Arabic revealed by whole words, word by word's current colour. Pixels
 * (DOM = canvas, Arabic shaping, overlay PSNR) are checked in Chromium by scripts/parity-text.cjs.
 */
import { describe, expect, it } from "vitest";
import { text } from "../model/testkit";
import { DEFAULT_TEXT_STYLE, type TextItem, type TextStyle } from "../model/types";
import { drawGraphics, drawTextState } from "./graphics";
import { assembleLines, fontSpec, placeLayout, type RawRect, type TextLayout } from "./textLayout";
import { animAtQ } from "../model/textAnim";

type Call = [string, ...unknown[]];

/** A 2D context that records what is drawn and with which state. */
class Rec {
  calls: Call[] = [];
  font = "";
  letterSpacing = "0px";
  textBaseline = "alphabetic";
  textAlign = "start";
  direction = "inherit";
  lineJoin = "miter";
  miterLimit = 10;
  lineWidth = 1;
  fontKerning = "auto";
  fillStyle = "#000";
  strokeStyle = "#000";
  globalAlpha = 1;
  filter = "none";
  private stack: number[] = [];
  save() {
    this.stack.push(this.globalAlpha);
    this.calls.push(["save"]);
  }
  restore() {
    this.globalAlpha = this.stack.pop() ?? 1;
    this.calls.push(["restore"]);
  }
  translate(x: number, y: number) {
    this.calls.push(["translate", x, y]);
  }
  scale(x: number, y: number) {
    this.calls.push(["scale", x, y]);
  }
  fillText(t: string, x: number, y: number) {
    this.calls.push(["fill", t, x, y, this.direction, this.textAlign, this.fillStyle, this.globalAlpha]);
  }
  strokeText(t: string, x: number, y: number) {
    this.calls.push(["stroke", t, x, y, this.direction, this.strokeStyle, this.lineWidth, this.miterLimit]);
  }
  fillRect(x: number, y: number, w: number, h: number) {
    this.calls.push(["rect", x, y, w, h]);
  }
  measureText(t: string) {
    return { width: t.length * 10 };
  }
  texts(kind: "fill" | "stroke") {
    return this.calls.filter((c) => c[0] === kind).map((c) => c[1]);
  }
}

const rec = () => new Rec();
const asCtx = (r: Rec) => r as unknown as CanvasRenderingContext2D;

/** A laid-out text from hand-made rects (one per word, 110 px line boxes, 100 px font). */
function layoutOf(item: TextItem, rects: RawRect[][], wordsH = 120, style: TextStyle = item.style): TextLayout {
  const font = fontSpec(style, 100, 1080, item.text);
  const m = assembleLines({ text: item.text, style, font, boxW: 600, boxH: wordsH + 20, wordsLeft: 30, wordsTop: 10, wordsH, baselineOff: 92, rects });
  return placeLayout(m, "16x9", 1920, 1080, 0.5, 0.5);
}
const r = (left: number, top: number, width: number): RawRect => ({ left, top, width, height: 110 });

describe("drawGraphics", () => {
  const styled = (more: Partial<TextItem> = {}, style: Partial<TextStyle> = {}) =>
    text("i1", "t5", 0, 60, { text: "NICE SHOT\nيا شباب", style: { ...DEFAULT_TEXT_STYLE, borderOpacity: 1, ...style }, ...more });
  const twoLines = (it: TextItem) => layoutOf(it, [[r(30, 15, 200)], [r(260, 15, 200)], [r(300, 135, 80)], [r(100, 135, 180)]], 240);

  it("at rest: one fillText per line at its measured left, stroke first, direction per line", () => {
    const it0 = styled();
    const L = twoLines(it0);
    const c = rec();
    drawGraphics(asCtx(c), it0, L, 30, 30, 1);
    const paint = c.calls.filter((x) => x[0] === "fill" || x[0] === "stroke");
    expect(paint.map((x) => [x[0], x[1], x[4]])).toEqual([
      ["stroke", "NICE SHOT", "ltr"],
      ["fill", "NICE SHOT", "ltr"],
      ["stroke", "يا شباب", "rtl"],
      ["fill", "يا شباب", "rtl"],
    ]);
    // Measured left of the line + the box corner; baseline = line top + baseline offset.
    expect(paint[1][2]).toBeCloseTo(L.box.x + 30, 9);
    expect(paint[1][3]).toBeCloseTo(L.box.y + 10 + 92, 9);
    expect(paint[3][2]).toBeCloseTo(L.box.x + 100, 9);
    // The stroke is the DOM's: 0.08 em, Skia's miter limit.
    expect(paint[0][6]).toBeCloseTo(8, 9);
    expect(paint[0][7]).toBe(4);
    expect(c.font).toBe('900 100px "CF Text Nunito", "CF Text Cairo", sans-serif');
  });

  it("justified lines go word by word at their measured places", () => {
    const it0 = text("i1", "t5", 0, 60, { text: "aa bb cc", style: { ...DEFAULT_TEXT_STYLE, align: "justify" } });
    const L = layoutOf(it0, [[r(30, 15, 100)], [r(400, 15, 100)], [r(30, 135, 100)]], 240, it0.style);
    const c = rec();
    drawGraphics(asCtx(c), it0, L, 30, 30, 1);
    expect(c.texts("fill")).toEqual(["aa", "bb", "cc"]);
    expect(c.calls.filter((x) => x[0] === "fill")[1][2]).toBeCloseTo(L.box.x + 400, 9);
  });

  it("Typewriter: EN by letters at the word's start; Arabic by whole words only", () => {
    const en = text("i1", "t5", 0, 60, { text: "NICE SHOT", animIn: { kind: "typewriter", dur: 16 } });
    const Le = layoutOf(en, [[r(30, 15, 200)], [r(260, 15, 200)]]);
    const c = rec();
    drawGraphics(asCtx(c), en, Le, 10, 30, 1); // q = 10/16 → 5 of 8 letters
    expect(c.texts("fill")).toEqual(["NICE", "S"]);

    const ar = text("i1", "t5", 0, 60, { text: "يا شباب الحلوين", animIn: { kind: "typewriter", dur: 15 } });
    const La = layoutOf(ar, [[r(420, 15, 80)], [r(230, 15, 180)], [r(30, 15, 190)]]);
    const d = rec();
    drawGraphics(asCtx(d), ar, La, 10, 30, 1); // q = 10/15 → 2 of 3 words
    expect(d.texts("fill")).toEqual(["يا", "شباب"]);
    for (const f of d.calls.filter((x) => x[0] === "fill")) expect(f[4]).toBe("rtl");
  });

  it("word by word: shown words only, the newest in the current colour, each popping about its centre", () => {
    const it0 = text("i1", "t5", 0, 60, { text: "one two three", animIn: { kind: "kinetic", dur: 60 }, wordAt: [0, 10, 40] });
    const L = layoutOf(it0, [[r(30, 15, 150)], [r(200, 15, 150)], [r(370, 15, 200)]]);
    const c = rec();
    drawGraphics(asCtx(c), it0, L, 20, 30, 1, { currentColor: "#FFD60A" });
    const fills = c.calls.filter((x) => x[0] === "fill");
    expect(fills.map((x) => [x[1], x[6]])).toEqual([
      ["one", "rgba(91, 255, 147, 1)"],
      ["two", "rgba(255, 214, 10, 1)"],
    ]);
    // Mid-pop: scaled about the word.
    const d = rec();
    drawGraphics(asCtx(d), it0, L, 12, 30, 1);
    expect(d.calls.some((x) => x[0] === "scale" && (x[1] as number) > 0 && (x[1] as number) !== 1)).toBe(true);
  });

  it("motion: offsets in frame shares, opacity, nothing at zero opacity or before a word", () => {
    const it0 = text("i1", "t5", 0, 60, { text: "GG", animIn: { kind: "slideLeft", dur: 12 } });
    const L = layoutOf(it0, [[r(30, 15, 100)]]);
    const c = rec();
    drawGraphics(asCtx(c), it0, L, 6, 30, 0.5);
    const tr = c.calls.find((x) => x[0] === "translate");
    expect(tr?.[1]).toBeCloseTo(animAtQ("slideLeft", 0.5, it0).dx * 1920, 9);
    expect(c.calls.find((x) => x[0] === "fill")?.[7]).toBeCloseTo(0.5, 12);
    const none = rec();
    drawGraphics(asCtx(none), it0, L, 0, 30, 1);
    expect(none.calls).toEqual([]);
  });

  it("an empty text draws nothing; underline is a rect under the baseline", () => {
    const blank = text("i1", "t5", 0, 60, { text: "   " });
    const c = rec();
    drawTextState(asCtx(c), blank, layoutOf(blank, []), animAtQ("fade", 1, blank), 1);
    expect(c.calls).toEqual([]);
    const u = text("i1", "t5", 0, 60, { text: "GG", style: { ...DEFAULT_TEXT_STYLE, underline: true } });
    const L = layoutOf(u, [[r(30, 15, 100)]], 120, u.style);
    const d = rec();
    drawGraphics(asCtx(d), u, L, 30, 30, 1);
    const rect = d.calls.find((x) => x[0] === "rect");
    expect(rect?.slice(1)).toEqual([L.box.x + 30, L.box.y + 102 + 10, 100, 6]);
  });
});
