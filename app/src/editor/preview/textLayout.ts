/**
 * Text layout for the preview canvas and the export sprites (docs/05 §8.6). One layout per text and
 * format, measured ONCE at the export size (1920 × 1080 or 1080 × 1920) by a hidden DOM box with the
 * very CSS of the preview's `.pv-text` (look.ts textCss + text.css), so the browser does bidi, line
 * breaks, justify and shaping exactly as it does on screen; the preview draws that layout scaled, so
 * it cannot break lines differently from the export.
 *
 * - Words (space-separated, logical order) get their rects from Range.getClientRects(); a word the
 *   box breaks (overflow-wrap) becomes one piece per line.
 * - Each paragraph (a line of the typed text) takes its direction from its first strong letter
 *   (`unicode-bidi: plaintext`, text.css), never from the UI's `dir`.
 * - The box keeps TEXT_EDGE_FRAC × min(w, h) inside the frame (look.ts edgeMargin), as the DOM box.
 * - Fonts are loaded WITH the text (`document.fonts.load(font, text)`): textFonts.css splits latin /
 *   arabic by unicode-range, so a text-less load would never fetch Cairo's Arabic letters.
 *
 * The pure helpers (directions, fonts, placement, line grouping) are unit-tested; `measure` needs a
 * document and is checked by scripts/parity-text.cjs (DOM = canvas within 1 px).
 */
import type { CSSProperties } from "react";
import { placementFor } from "../model/captions";
import type { Aspect, TextItem, TextStyle } from "../model/types";
import { AUTO_LINE_HEIGHT, BORDER_EM, FONT_STACK, TEXT_REF_H, clampCentre, edgeMargin, edgeShare, isArabic, textCss } from "./look";

/** The export size of each format (docs/05 decision 19: 16:9 is 1920 × 1080; 9:16 1080 × 1920). */
export const OUT_SIZE: Readonly<Record<Aspect, { w: number; h: number }>> = Object.freeze({
  "16x9": Object.freeze({ w: 1920, h: 1080 }),
  "9x16": Object.freeze({ w: 1080, h: 1920 }),
});

/** The backing size of the canvas for a frame rect (CSS px): × DPR, never above the export size. */
export function canvasSize(frame: { width: number; height: number }, aspect: Aspect, dpr: number): { w: number; h: number } {
  const out = OUT_SIZE[aspect];
  const w = Math.max(0, frame.width * (dpr > 0 ? dpr : 1));
  const h = Math.max(0, frame.height * (dpr > 0 ? dpr : 1));
  const k = w > 0 && h > 0 ? Math.min(1, out.w / w, out.h / h) : 1;
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

/** The CSS border of `.pv-text` (text.css): 1 px on every side, outside the padding box. */
export const BOX_BORDER_PX = 1;

export type Dir = "ltr" | "rtl";

const RTL_LETTER =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]/u;
const LETTER = /\p{L}/u;

/** The direction of a string's first strong letter (Unicode bidi P2, letters only); null = none. */
export function firstStrongDir(s: string): Dir | null {
  for (const ch of s) if (LETTER.test(ch)) return RTL_LETTER.test(ch) ? "rtl" : "ltr";
  return null;
}

/** Each paragraph's direction (the text split at line breaks): its first strong letter, else LTR. */
export function paragraphDirs(text: string): Dir[] {
  return text.split("\n").map((p) => firstStrongDir(p) ?? "ltr");
}

/** The paragraph index of each UTF-16 offset's paragraph start, for {@link paragraphAt}. */
function paragraphStarts(text: string): number[] {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") out.push(i + 1);
  return out;
}

/** Which paragraph a UTF-16 offset is in. */
export function paragraphAt(text: string, offset: number): number {
  const starts = paragraphStarts(text);
  let p = 0;
  while (p + 1 < starts.length && starts[p + 1] <= offset) p++;
  return p;
}

/** A space-separated word with its UTF-16 offsets (logical order; the same words as captions.ts textWords). */
export interface WordToken {
  i: number;
  text: string;
  start: number;
  end: number;
}

/** The words of a text with their offsets. */
export function wordTokens(text: string): WordToken[] {
  const out: WordToken[] = [];
  const re = /\S+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push({ i: out.length, text: m[0], start: m.index, end: m.index + m[0].length });
  return out;
}

/** A text's font at one output size: what canvas and DOM both use. */
export interface FontSpec {
  /** Canvas `font` shorthand: [italic] weight px family-stack. */
  css: string;
  /** Font size in output px. */
  px: number;
  /** Letter spacing in output px (0 on any Arabic text: its letters must join). */
  letterSpacingPx: number;
  /** Line height in output px. */
  lineHeightPx: number;
  /** The stroke (border) width in output px: BORDER_EM, centred on the outline, under the fill. */
  strokePx: number;
}

/** Font size (px) of a text of `size` (px at 1080 of frame height) in a frame `frameH` high. */
export function fontPx(size: number, frameH: number): number {
  return Math.max(0, size) * (frameH / TEXT_REF_H);
}

/** The canvas font shorthand of a style at `px`. */
export function canvasFont(style: Pick<TextStyle, "font" | "weight" | "italic">, px: number): string {
  return `${style.italic ? "italic " : ""}${style.weight} ${px}px ${FONT_STACK[style.font] ?? FONT_STACK.Nunito}`;
}

/** A style's font at size `size` (TextStyle px) in a frame `frameH` high, for `text`. */
export function fontSpec(style: TextStyle, size: number, frameH: number, text: string): FontSpec {
  const px = fontPx(size, frameH);
  return {
    css: canvasFont(style, px),
    px,
    letterSpacingPx: isArabic(text) ? 0 : (style.letterSpacing / 100) * px,
    lineHeightPx: (style.lineHeight ?? AUTO_LINE_HEIGHT) * px,
    strokePx: style.borderOpacity > 0 ? BORDER_EM * px : 0,
  };
}

/** The CSS of a text's DOM box at a frame height (look.ts textCss with the format's size). */
export function boxCss(style: TextStyle, size: number, frameH: number, text: string): CSSProperties {
  return textCss({ ...style, size }, frameH, text);
}

/**
 * Where a box `boxW` × `boxH` (padding box, px) goes in a frame `frameW` × `frameH` for a centre
 * (x, y) in frame shares: kept edgeMargin inside the frame (centred when it cannot fit). Returns the
 * centre as shares; the preview's DOM boxes and the export layout both use it.
 */
export function placeCentre(x: number, y: number, boxW: number, boxH: number, frameW: number, frameH: number): { x: number; y: number } {
  const m = edgeMargin(frameW, frameH);
  return { x: clampCentre(x, edgeShare(boxW, frameW, m)), y: clampCentre(y, edgeShare(boxH, frameH, m)) };
}

/** A measured word (or the piece of one on one line), in px from the box's padding-box corner. */
export interface LaidWord {
  /** Word index (logical order); a broken word's pieces share it. */
  i: number;
  text: string;
  /** UTF-16 offsets of the piece in the text. */
  start: number;
  end: number;
  x: number;
  y: number;
  w: number;
  h: number;
  line: number;
}

/** A measured line, in px from the box's padding-box corner. */
export interface LaidLine {
  i: number;
  /** Its paragraph's direction (first strong letter). */
  dir: Dir;
  /** Its words in logical order, as one string (what a whole-line fillText draws). */
  text: string;
  /** Indexes into `words` (pieces on this line), logical order. */
  pieces: number[];
  /** Left of its leftmost word and the width to the right of its rightmost (px). */
  x: number;
  w: number;
  top: number;
  baseline: number;
  /** Justified by the DOM (spread words): drawn word by word at their measured places. */
  justified: boolean;
}

/** A text's layout at one output size, before it is placed (see {@link placeLayout}). */
export interface Measured {
  font: FontSpec;
  /** Padding box (px). */
  w: number;
  h: number;
  lines: LaidLine[];
  words: LaidWord[];
  /** How many space-separated words the text has. */
  wordCount: number;
}

/** A text's layout in a format: measured, then placed. */
export interface TextLayout extends Measured {
  aspect: Aspect;
  outW: number;
  outH: number;
  /** The padding box in output px (top-left corner). */
  box: { x: number; y: number; w: number; h: number };
  /** The box centre in frame shares (kept inside the edge margin). */
  centre: { x: number; y: number };
}

/** Places a measured text for a centre (x, y) in frame shares. */
export function placeLayout(m: Measured, aspect: Aspect, outW: number, outH: number, x: number, y: number): TextLayout {
  const c = placeCentre(x, y, m.w, m.h, outW, outH);
  return { ...m, aspect, outW, outH, centre: c, box: { x: c.x * outW - m.w / 2, y: c.y * outH - m.h / 2, w: m.w, h: m.h } };
}

/** A rect as the DOM reports it, relative to the words element (px). */
export interface RawRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** What {@link assembleLines} needs from the DOM. */
export interface RawMeasure {
  text: string;
  style: TextStyle;
  font: FontSpec;
  /** Padding box size. */
  boxW: number;
  boxH: number;
  /** The words element relative to the padding box: its top-left and height. */
  wordsLeft: number;
  wordsTop: number;
  wordsH: number;
  /** Baseline of a line from its line box's top (px). */
  baselineOff: number;
  /** Per word: its client rects relative to the padding box; a word over several lines has rects on each. */
  rects: RawRect[][];
  /** For a word with rects on more than one line: each grapheme's rects (same order as graphemes). */
  pieces?: Record<number, { text: string; start: number; end: number; rects: RawRect[] }[]>;
}

/**
 * Builds the lines and words of a layout from raw DOM rects (pure; the DOM part is {@link measure}):
 * lines are line boxes of equal height down the words element; a word sits on the line of its rect's
 * middle; a word with rects on several lines becomes one piece per line from its graphemes.
 */
export function assembleLines(r: RawMeasure): Measured {
  const tokens = wordTokens(r.text);
  const nominal = Math.max(1e-6, r.font.lineHeightPx);
  const nLines = Math.max(1, Math.round(r.wordsH / nominal));
  const lineH = r.wordsH > 0 ? r.wordsH / nLines : nominal;
  const lineOf = (rc: RawRect) => Math.min(nLines - 1, Math.max(0, Math.floor((rc.top + rc.height / 2 - r.wordsTop) / lineH)));
  const union = (rs: RawRect[]) => {
    const l = Math.min(...rs.map((x) => x.left));
    const t = Math.min(...rs.map((x) => x.top));
    const rr = Math.max(...rs.map((x) => x.left + x.width));
    const b = Math.max(...rs.map((x) => x.top + x.height));
    return { x: l, y: t, w: rr - l, h: b - t };
  };

  const words: LaidWord[] = [];
  tokens.forEach((tok) => {
    const rs = (r.rects[tok.i] ?? []).filter((x) => x.width > 0 || x.height > 0);
    if (!rs.length) return;
    const lines = new Set(rs.map(lineOf));
    if (lines.size <= 1) {
      words.push({ i: tok.i, text: tok.text, start: tok.start, end: tok.end, ...union(rs), line: lineOf(rs[0]) });
      return;
    }
    // Broken over lines: group its graphemes by line, in order.
    let cur: { line: number; text: string; start: number; end: number; rects: RawRect[] } | null = null;
    const flush = () => {
      if (cur && cur.rects.length) words.push({ i: tok.i, text: cur.text, start: cur.start, end: cur.end, ...union(cur.rects), line: cur.line });
    };
    for (const g of r.pieces?.[tok.i] ?? []) {
      const gr = g.rects.filter((x) => x.width > 0 || x.height > 0);
      if (!gr.length) continue;
      const ln = lineOf(gr[0]);
      if (cur && cur.line === ln) {
        cur.text += g.text;
        cur.end = g.end;
        cur.rects.push(...gr);
      } else {
        flush();
        cur = { line: ln, text: g.text, start: g.start, end: g.end, rects: [...gr] };
      }
    }
    flush();
  });

  const dirs = paragraphDirs(r.text);
  const paraLast = new Map<number, number>();
  tokens.forEach((t) => paraLast.set(paragraphAt(r.text, t.start), t.end));
  const lines: LaidLine[] = [];
  for (let li = 0; li < nLines; li++) {
    const pieces = words.map((w, k) => (w.line === li ? k : -1)).filter((k) => k >= 0);
    pieces.sort((a, b) => words[a].start - words[b].start);
    const top = r.wordsTop + li * lineH;
    if (!pieces.length) {
      lines.push({ i: li, dir: "ltr", text: "", pieces, x: r.wordsLeft, w: 0, top, baseline: top + r.baselineOff, justified: false });
      continue;
    }
    const first = words[pieces[0]];
    const last = words[pieces[pieces.length - 1]];
    const para = paragraphAt(r.text, first.start);
    const x = Math.min(...pieces.map((k) => words[k].x));
    const right = Math.max(...pieces.map((k) => words[k].x + words[k].w));
    lines.push({
      i: li,
      dir: dirs[para] ?? "ltr",
      text: r.text.slice(first.start, last.end),
      pieces,
      x,
      w: right - x,
      top,
      baseline: top + r.baselineOff,
      justified: r.style.align === "justify" && last.end < (paraLast.get(para) ?? last.end),
    });
  }
  return { font: r.font, w: r.boxW, h: r.boxH, lines, words, wordCount: tokens.length };
}

/** Sets React-style CSS on an element as React would (camelCase → kebab; textCss's numbers are unitless ones). */
export function applyCss(el: HTMLElement, css: CSSProperties): void {
  for (const [k, v] of Object.entries(css)) {
    if (v === undefined || v === null) continue;
    const name = k.startsWith("Webkit") ? `-webkit-${kebab(k.slice(6))}` : kebab(k);
    el.style.setProperty(name, String(v));
  }
}
const kebab = (s: string) => s.replace(/^[A-Z]/, (c) => c.toLowerCase()).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

// --- the DOM measurer ---------------------------------------------------------------------------

let host: HTMLDivElement | null = null;

/** The hidden box the measurer lays texts out in: the frame at export size, never seen or hit. */
function measureHost(doc: Document, w: number, h: number): HTMLDivElement {
  if (!host || host.ownerDocument !== doc || !host.isConnected) {
    host = doc.createElement("div");
    host.className = "cf-tm";
    host.setAttribute("aria-hidden", "true");
    doc.body.appendChild(host);
  }
  host.style.width = `${w}px`;
  host.style.height = `${h}px`;
  return host;
}

/** The style a text is drawn with in a format: its style with the format's size. */
export function styleFor(item: TextItem, aspect: Aspect): { style: TextStyle; size: number } {
  return { style: item.style, size: placementFor(item, aspect).size };
}

/**
 * Lays a text out in the DOM at output size `outW` × `outH` (see the file comment). Needs a document
 * and the text's fonts loaded ({@link ensureFonts}); the result is not placed yet ({@link placeLayout}).
 */
export function measure(text: string, style: TextStyle, size: number, outW: number, outH: number, doc: Document = document): Measured {
  const font = fontSpec(style, size, outH, text);
  const h = measureHost(doc, outW, outH);
  const box = doc.createElement("div");
  box.className = "pv-text";
  applyCss(box, boxCss(style, size, outH, text));
  const words = doc.createElement("div");
  words.className = "pv-words";
  words.dir = "auto";
  words.textContent = text;
  box.appendChild(words);
  const probe = doc.createElement("div");
  probe.className = "cf-tm-probe";
  probe.style.font = font.css;
  probe.style.lineHeight = String(style.lineHeight ?? AUTO_LINE_HEIGHT);
  const mark = doc.createElement("span");
  probe.appendChild(mark);
  h.append(box, probe);
  try {
    const br = box.getBoundingClientRect();
    const ox = br.left + BOX_BORDER_PX;
    const oy = br.top + BOX_BORDER_PX;
    const wr = words.getBoundingClientRect();
    const rel = (x: DOMRect): RawRect => ({ left: x.left - ox, top: x.top - oy, width: x.width, height: x.height });
    const baselineOff = mark.getBoundingClientRect().bottom - probe.getBoundingClientRect().top;
    const node = words.firstChild;
    const tokens = wordTokens(text);
    const rects: RawRect[][] = [];
    const pieces: NonNullable<RawMeasure["pieces"]> = {};
    if (node) {
      const range = doc.createRange();
      for (const tok of tokens) {
        range.setStart(node, tok.start);
        range.setEnd(node, tok.end);
        const rs = [...range.getClientRects()].map(rel);
        rects[tok.i] = rs;
        const tops = new Set(rs.map((x) => Math.round(x.top + x.height / 2)));
        if (tops.size > 1) {
          // Broken over lines: each grapheme's rects, so the word can be cut per line.
          const gs: { text: string; start: number; end: number; rects: RawRect[] }[] = [];
          let at = tok.start;
          for (const g of segment(tok.text)) {
            range.setStart(node, at);
            range.setEnd(node, at + g.length);
            gs.push({ text: g, start: at, end: at + g.length, rects: [...range.getClientRects()].map(rel) });
            at += g.length;
          }
          pieces[tok.i] = gs;
        }
      }
      range.detach();
    }
    return assembleLines({
      text,
      style,
      font,
      boxW: br.width - 2 * BOX_BORDER_PX,
      boxH: br.height - 2 * BOX_BORDER_PX,
      wordsLeft: wr.left - ox,
      wordsTop: wr.top - oy,
      wordsH: wr.height,
      baselineOff,
      rects,
      pieces,
    });
  } finally {
    box.remove();
    probe.remove();
  }
}

type Seg = { segment(s: string): Iterable<{ segment: string }> };
let seg: Seg | null | undefined;
function segment(s: string): string[] {
  if (seg === undefined) {
    const S = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => Seg }).Segmenter;
    seg = S ? new S(undefined, { granularity: "grapheme" }) : null;
  }
  return seg ? Array.from(seg.segment(s), (x) => x.segment) : Array.from(s);
}

// --- fonts and the cache ------------------------------------------------------------------------

const fontLoads = new Map<string, Promise<boolean>>();

/** The font string `document.fonts` is asked about for a style (size does not matter to loading). */
export function loadFont(style: Pick<TextStyle, "font" | "weight" | "italic">): string {
  return canvasFont(style, 16);
}

/**
 * Loads the faces a text needs WITH its text (and a space, for the box's primary font), then checks
 * them: false = a face could not be had (the export stops with FONT_MISSING). Cached per font + text.
 */
export function ensureFonts(
  style: Pick<TextStyle, "font" | "weight" | "italic">,
  text: string,
  fonts: FontFaceSet | undefined = globalThis.document?.fonts,
): Promise<boolean> {
  const f = loadFont(style);
  const key = `${f}\u0000${text}`;
  let p = fontLoads.get(key);
  if (!p) {
    p = !fonts
      ? Promise.resolve(true)
      : fonts.load(f, `${text} `).then(
          () => fonts.check(f, text || " "),
          () => false,
        );
    fontLoads.set(key, p);
    // A failed load may succeed later (a slow disk): ask again next time.
    void p.then((ok) => {
      if (!ok) fontLoads.delete(key);
    });
  }
  return p;
}

/** Whether a text's faces are loaded now (no waiting). */
export function fontsReady(
  style: Pick<TextStyle, "font" | "weight" | "italic">,
  text: string,
  fonts: FontFaceSet | undefined = globalThis.document?.fonts,
): boolean {
  if (!fonts) return true;
  try {
    return fonts.check(loadFont(style), text || " ");
  } catch {
    return false;
  }
}

const CACHE_MAX = 256;
const cache = new Map<string, Measured>();

/** The cache key of a measurement: what changes the layout (not the place). */
export function measureKey(text: string, style: TextStyle, size: number, outW: number, outH: number): string {
  return JSON.stringify([text, style, size, outW, outH]);
}

/**
 * A text's layout in a format at output size (default: the format's export size), placed; measured
 * once and cached (LRU). Null while its fonts are not loaded: call {@link ensureFonts} and ask again.
 */
export function layoutText(item: TextItem, aspect: Aspect, outW = OUT_SIZE[aspect].w, outH = OUT_SIZE[aspect].h, doc: Document = document): TextLayout | null {
  const { style, size } = styleFor(item, aspect);
  if (!fontsReady(style, item.text, doc.fonts)) return null;
  const key = measureKey(item.text, style, size, outW, outH);
  let m = cache.get(key);
  if (m) {
    cache.delete(key);
    cache.set(key, m);
  } else {
    m = measure(item.text, style, size, outW, outH, doc);
    cache.set(key, m);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  }
  const pl = placementFor(item, aspect);
  return placeLayout(m, aspect, outW, outH, pl.x, pl.y);
}

/** Forgets every measurement (a font finished loading after a fallback was measured). */
export function clearLayoutCache(): void {
  cache.clear();
}
