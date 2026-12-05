/**
 * Text animations (docs/05 §8.6): what a text looks like at one frame of its item. Pure, so the
 * preview (preview/graphics.ts on .pv-gfx) and the export (editor/export/sprites.ts) draw from the
 * same numbers, and every kind is unit-tested.
 *
 * Timing: an In of `d` frames runs q = k / d at item frames k = 0 … d − 1 (k = 0 is the start state:
 * a Fade is invisible, a Pop has zero size), then the text is at rest. An Out of `d` frames at the
 * end runs the same motion backwards: its frame j = 0 … d − 1 has q = (d − 1 − j) / d, so its last
 * frame is the In's first. Word by word (kinetic) is a reveal: word i pops in over KINETIC_POP_S at
 * `wordAt[i]` (or evenly spaced), and the newest word is "current" (the caption preset's colour).
 *
 * Arabic is never revealed by letters: Typewriter on a text with any Arabic counts whole words
 * (docs/05 decision 10), so the joined shapes of a word never break.
 */
import { KINETIC_POP_S, CATALOG, secFrames } from "./catalog";
import { DEFAULT_CAPTION_PRESET, hasArabic, textWords } from "./captions";
import type { Ctx, Project, TextItem } from "./types";

/** One word of word-by-word: its pop now (scale 0 and opacity 0 = not shown yet). */
export interface WordPop {
  scale: number;
  opacity: number;
}

/** The glitch now: slice offsets and colour ghosts, `amp` a share of the frame width. */
export interface GlitchState {
  amp: number;
  /** From the item id: the same text always glitches the same way. */
  seed: number;
  /** The animation frame (slices jump every frame). */
  k: number;
}

/** What a text looks like at one frame (see the file comment). */
export interface AnimState {
  /** 0 … 1, multiplies the colours' own opacities. */
  opacity: number;
  /** Offset of the whole text as a share of the frame width / height (+ = right / down). */
  dx: number;
  dy: number;
  /** Scale about the box centre (1 = at rest). */
  scale: number;
  /** Blur radius in em of the font size (0 = sharp). */
  blurEm: number;
  /** Typewriter: how many letters (no Arabic) or whole words (any Arabic) are drawn; null = all. */
  reveal: { unit: "letters" | "words"; n: number } | null;
  /** Word by word: each word's pop (index = word index); null = not word by word. */
  words: WordPop[] | null;
  glitch: GlitchState | null;
  /** Word by word: the newest shown word (−1: none). */
  current: number;
  /** True when this frame differs from its neighbours (inside an In / Out window or a word's pop). */
  animated: boolean;
}

/** At rest: drawn whole, no motion. */
export const REST: Readonly<AnimState> = Object.freeze({
  opacity: 1,
  dx: 0,
  dy: 0,
  scale: 1,
  blurEm: 0,
  reveal: null,
  words: null,
  glitch: null,
  current: -1,
  animated: false,
});

const clamp01 = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x);

/** Penner's easeOutCubic. */
export function easeOutCubic(t: number): number {
  const u = 1 - clamp01(t);
  return 1 - u * u * u;
}

const BACK_C1 = 1.70158;
const BACK_C3 = BACK_C1 + 1;
/** Penner's easeOutBack (peak 1.0998 at t = 0.581). */
export function easeOutBack(t: number): number {
  if (!(t > 0)) return 0;
  if (t >= 1) return 1;
  const u = t - 1;
  return 1 + BACK_C3 * u * u * u + BACK_C1 * u * u;
}
/** Where easeOutBack peaks (a Pop tile's still). */
export const BACK_PEAK_T = 1 + (-2 * BACK_C1) / (3 * BACK_C3);

/** Penner's easeOutBounce. */
export function easeOutBounce(t: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  let x = clamp01(t);
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75;
  if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375;
  return n1 * (x -= 2.625 / d1) * x + 0.984375;
}

/** Slide distances (share of H for up / down, of W for left / right), Bounce drop, Zoom start, Blur radius, Glitch amplitude. */
export const SLIDE_Y = 0.2;
export const SLIDE_X = 0.25;
export const BOUNCE_Y = 0.15;
export const ZOOM_FROM = 1.6;
export const BLUR_EM = 0.08;
export const GLITCH_AMP = 0.04;
/** Pop and word pops: opacity reaches 1 over this share of the motion. */
export const POP_FADE = 0.4;

/** A stable 32-bit hash of a string (FNV-1a): the glitch seed of an item. */
export function seedOf(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a small deterministic PRNG (glitch slices). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One glitch slice: rows [y0, y1) of the text's raster (shares of its height) shifted by `shift` × amp. */
export interface GlitchSlice {
  y0: number;
  y1: number;
  shift: number;
}

/**
 * The 3 slices of a glitch frame (docs/05 §8.6): deterministic for (seed, k), sorted, inside [0, 1),
 * each 8–30 % of the height, shifted by −1 … 1 × the amplitude (at least a third of it either way).
 */
export function glitchSlices(seed: number, k: number): GlitchSlice[] {
  const r = prng((seed ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0);
  const out: GlitchSlice[] = [];
  for (let i = 0; i < 3; i++) {
    const h = 0.08 + r() * 0.22;
    const y0 = (i / 3) * (1 - h) + r() * (1 / 3) * (1 - h);
    const mag = 1 / 3 + r() * (2 / 3);
    out.push({ y0, y1: Math.min(1, y0 + h), shift: r() < 0.5 ? -mag : mag });
  }
  return out.sort((a, b) => a.y0 - b.y0);
}

/** Letters a Typewriter counts (whitespace not counted): grapheme clusters, so é or an emoji is one. */
export function letterCount(text: string): number {
  return graphemes(text).filter((g) => !/^\s+$/.test(g)).length;
}

type Segmenter = { segment(s: string): Iterable<{ segment: string }> };
let segmenter: Segmenter | null | undefined;
/** A text cut into grapheme clusters (code points where Intl.Segmenter is missing). */
export function graphemes(text: string): string[] {
  if (segmenter === undefined) {
    const S = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => Segmenter }).Segmenter;
    segmenter = S ? new S(undefined, { granularity: "grapheme" }) : null;
  }
  return segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : Array.from(text);
}

/** Frames a word's pop lasts (0.2 s; at least 1). */
export function popFrames(rate: number): number {
  return Math.max(1, secFrames(KINETIC_POP_S, rate));
}

/** The In / Out windows of a text (item frames, [f0, f1)); null = none. Kinetic In = the reveal span. */
export function animWindows(item: TextItem): { in: [number, number] | null; out: [number, number] | null } {
  const outD = item.animOut ? Math.max(0, Math.min(item.dur, Math.round(item.animOut.dur))) : 0;
  const inD = item.animIn ? Math.max(0, Math.min(item.dur - outD, Math.round(item.animIn.dur))) : 0;
  return {
    in: item.animIn && inD > 0 ? [0, inD] : null,
    out: item.animOut && outD > 0 ? [item.dur - outD, item.dur] : null,
  };
}

/**
 * The frame each word of a word-by-word text appears at (item frames): `wordAt` when it has one
 * entry per word, else evenly over [0, max(1, span − pop − 0.5 s)) of the reveal span, so the full
 * line stays readable for at least kinetic_read_s.
 */
export function kineticTimes(item: TextItem, rate: number): number[] {
  const n = textWords(item.text).length;
  if (n === 0) return [];
  if (Array.isArray(item.wordAt) && item.wordAt.length === n && item.wordAt.every((v) => Number.isFinite(v))) {
    return item.wordAt.map((v) => Math.max(0, Math.round(v)));
  }
  const span = animWindows(item).in?.[1] ?? item.dur;
  const room = Math.max(1, span - popFrames(rate) - secFrames(CATALOG.text_anims.kinetic_read_s, rate));
  return Array.from({ length: n }, (_, i) => Math.floor((i * room) / n));
}

/** A word's pop `t` frames after it appeared over `pop` frames. */
function wordPop(t: number, pop: number): WordPop {
  if (t < 0) return { scale: 0, opacity: 0 };
  if (t >= pop) return { scale: 1, opacity: 1 };
  const q = t / pop;
  return { scale: easeOutBack(q), opacity: clamp01(q / POP_FADE) };
}

/** The look of one animation kind at progress q (0 = start state, 1 = rest); `side` only matters to no kind today. */
export function animAtQ(kind: string, q: number, item: Pick<TextItem, "id" | "text">, k = 0): AnimState {
  const s: AnimState = { ...REST, animated: true };
  const e = easeOutCubic(q);
  switch (kind) {
    case "fade":
      s.opacity = clamp01(q);
      break;
    case "pop":
      s.scale = easeOutBack(q);
      s.opacity = clamp01(q / POP_FADE);
      break;
    case "typewriter": {
      if (hasArabic(item.text)) s.reveal = { unit: "words", n: Math.floor(clamp01(q) * textWords(item.text).length) };
      else s.reveal = { unit: "letters", n: Math.floor(clamp01(q) * letterCount(item.text)) };
      break;
    }
    case "slideUp":
      s.dy = (1 - e) * SLIDE_Y;
      s.opacity = clamp01(q);
      break;
    case "slideDown":
      s.dy = -(1 - e) * SLIDE_Y;
      s.opacity = clamp01(q);
      break;
    case "slideLeft":
      s.dx = (1 - e) * SLIDE_X;
      s.opacity = clamp01(q);
      break;
    case "slideRight":
      s.dx = -(1 - e) * SLIDE_X;
      s.opacity = clamp01(q);
      break;
    case "bounce":
      s.dy = -(1 - easeOutBounce(q)) * BOUNCE_Y;
      break;
    case "glitch":
      s.glitch = { amp: (1 - clamp01(q)) * GLITCH_AMP, seed: seedOf(item.id), k };
      break;
    case "zoom":
      s.scale = ZOOM_FROM - (ZOOM_FROM - 1) * e;
      s.opacity = clamp01(q);
      break;
    case "blur":
      s.blurEm = (1 - clamp01(q)) * BLUR_EM;
      s.opacity = clamp01(q);
      break;
    default:
      return { ...REST };
  }
  return s;
}

/**
 * A text item's look at item frame `localFrame` (0 … dur − 1; fractions are floored) at `rate`
 * frames per second (see the file comment). Outside the item: at rest.
 */
export function textAnimAt(item: TextItem, localFrame: number, rate: number): AnimState {
  const k = Math.floor(localFrame);
  if (!(k >= 0 && k < item.dur)) return { ...REST };
  const w = animWindows(item);
  const kinetic = item.animIn?.kind === "kinetic";

  // Word by word: the reveal under whatever else runs (an Out moves all the words).
  let words: WordPop[] | null = null;
  let current = -1;
  let popping = false;
  if (kinetic) {
    const at = kineticTimes(item, rate);
    const pop = popFrames(rate);
    const end = w.in ? w.in[1] : 0;
    words = at.map((a) => (k >= end ? { scale: 1, opacity: 1 } : wordPop(k - a, pop)));
    at.forEach((a, i) => {
      if (a <= k || k >= end) current = i;
      if (k < end && k >= a && k < a + pop) popping = true;
    });
  }

  let s: AnimState;
  if (!kinetic && w.in && k < w.in[1] && item.animIn) {
    s = animAtQ(item.animIn.kind, k / (w.in[1] - w.in[0]), item, k);
  } else if (w.out && k >= w.out[0] && item.animOut) {
    const d = w.out[1] - w.out[0];
    s = animAtQ(item.animOut.kind, (d - 1 - (k - w.out[0])) / d, item, k);
  } else s = { ...REST };
  if (kinetic) {
    s.words = words;
    s.current = current;
    s.animated = s.animated || popping;
  }
  return s;
}

/**
 * The look of a text at item frame k as a key: equal keys draw the same picture. Null = the frame is
 * animated (its own sprite). Static frames: "rest", or "w<n>" for word by word with n words shown.
 */
export function frameKey(item: TextItem, localFrame: number, rate: number): string | null {
  const s = textAnimAt(item, localFrame, rate);
  if (s.animated) return null;
  if (s.words) return `w${s.words.filter((x) => x.opacity > 0).length}:${s.current}`;
  return "rest";
}

/**
 * The frames (item frames, sorted) where a text's look can change from the frame before: every frame
 * inside its In / Out windows and its words' pops, and the frame after each. Elsewhere it is static
 * (docs/05 §8.6: the export's sprite runs are computed from this, not by hashing pictures).
 */
export function changeFrames(item: TextItem, rate: number): number[] {
  const set = new Set<number>([0]);
  const add = (f0: number, f1: number) => {
    for (let f = Math.max(0, f0); f <= Math.min(item.dur, f1); f++) set.add(f);
  };
  const w = animWindows(item);
  if (item.animIn?.kind === "kinetic") {
    const pop = popFrames(rate);
    const end = w.in ? w.in[1] : 0;
    for (const a of kineticTimes(item, rate)) add(a, Math.min(end, a + pop));
    add(end, end);
  } else if (w.in) add(w.in[0], w.in[1]);
  if (w.out) add(w.out[0], w.out[1]);
  return [...set].filter((f) => f < item.dur).sort((a, b) => a - b);
}

/**
 * The progress a Text-pane tile shows at rest (docs/05 §8.7: a characteristic still): Pop at its
 * peak, Typewriter half typed, Glitch with its ghosts, Slide part-way in.
 */
export const TILE_STILL_Q: Readonly<Record<string, number>> = Object.freeze({
  fade: 0.5,
  pop: BACK_PEAK_T,
  typewriter: 0.5,
  slideUp: 0.45,
  slideDown: 0.45,
  slideLeft: 0.45,
  slideRight: 0.45,
  bounce: 0.25,
  glitch: 0.35,
  zoom: 0.4,
  blur: 0.45,
  kinetic: 0.5,
});

/**
 * The colour word by word gives its newest word (docs/05 §8.6): the caption preset's current-word
 * colour, for texts on the Captions track (they copy the approved caption look); null elsewhere, so
 * a text Sam styled himself keeps his colours.
 */
export function currentColorOf(p: Project, ctx: Pick<Ctx, "captionPreset">, item: TextItem): string | null {
  if (item.animIn?.kind !== "kinetic") return null;
  const track = p.tracks.find((t) => t.id === item.trackId);
  if (track?.role !== CATALOG.captions.track_role) return null;
  const c = ctx.captionPreset?.colors?.current ?? DEFAULT_CAPTION_PRESET.colors.current;
  return typeof c === "string" && /^#?[0-9a-f]{6}$/i.test(c.trim()) ? c : null;
}
