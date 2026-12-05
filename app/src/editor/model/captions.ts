/**
 * Text in project v2 (docs/05 §8.2, §8.6): In / Out animations, word by word, the 9:16 placement and
 * word-by-word captions from a clip's caption words. Pure functions; each operation returns the same
 * project when it cannot apply.
 */
import { ANIM_MIN_FRAMES, CATALOG, K916, animAllowed, animDefaultFrames, secFrames } from "./catalog";
import { STYLE_LIMITS, addTrack, itemById, itemEnd, mergeStyle, trackById } from "./ops";
import { srcRate } from "./time";
import {
  DEFAULT_TEXT_STYLE,
  MIN_ITEM_FRAMES,
  type Aspect,
  type CaptionPreset,
  type Ctx,
  type Item,
  type MediaItem,
  type Placement,
  type Project,
  type TextAnim,
  type TextItem,
  type Word,
} from "./types";

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
/** Arabic letters (any of them makes a caption Arabic: Cairo, never upper-cased, revealed by words). */
const ARABIC = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;

/** The space-separated words of a text (what `wordAt` has one entry for). */
export function textWords(text: string): string[] {
  return text.split(/\s+/).filter((w) => w.length > 0);
}

/** How many space-separated words a text has. */
export function wordCount(text: string): number {
  return textWords(text).length;
}

/** Whether a text has any Arabic letter. */
export function hasArabic(text: string): boolean {
  return ARABIC.test(text);
}

const sameAnim = (a: TextAnim | null, b: TextAnim | null) => a === b || (a !== null && b !== null && a.kind === b.kind && a.dur === b.dur);
const sameWords = (a: number[] | null, b: number[] | null) =>
  a === b || (a !== null && b !== null && a.length === b.length && a.every((v, i) => v === b[i]));

/**
 * A text item with invariant 5 restored (docs/05 §8.2): each animation at least ANIM_MIN_FRAMES and
 * In + Out within the item (Out shrinks first); word by word (kinetic In) spans the item up to its
 * Out; an animation of a kind not allowed on its side is dropped; `wordAt` clamped into [0, dur − 1],
 * whole and non-decreasing, or null when its count no longer matches the words. The same object when
 * nothing changes.
 */
export function settleText(it: TextItem): TextItem {
  const min = ANIM_MIN_FRAMES;
  let animIn = it.animIn && animAllowed(it.animIn.kind, "in") ? it.animIn : null;
  let animOut = it.animOut && animAllowed(it.animOut.kind, "out") ? it.animOut : null;
  const whole = (x: number) => (isNum(x) ? Math.round(x) : min);
  let inD = animIn ? clamp(whole(animIn.dur), min, it.dur) : 0;
  let outD = animOut ? clamp(whole(animOut.dur), min, it.dur) : 0;
  if (animIn?.kind === "kinetic") {
    if (animOut) outD = Math.min(outD, it.dur - min);
    inD = it.dur - outD;
  } else if (inD + outD > it.dur) {
    if (animOut) outD = Math.max(min, it.dur - inD);
    if (inD + outD > it.dur) inD = it.dur - outD;
  }
  if (animIn && animIn.dur !== inD) animIn = { kind: animIn.kind, dur: inD };
  if (animOut && animOut.dur !== outD) animOut = { kind: animOut.kind, dur: outD };

  let wordAt = it.wordAt;
  if (wordAt !== null) {
    if (!Array.isArray(wordAt) || wordAt.length !== wordCount(it.text)) wordAt = null;
    else {
      let floor = 0;
      const next = wordAt.map((v) => {
        floor = Math.max(floor, clamp(isNum(v) ? Math.round(v) : 0, 0, it.dur - 1));
        return floor;
      });
      if (!sameWords(next, wordAt)) wordAt = next;
    }
  }
  if (sameAnim(animIn, it.animIn) && sameAnim(animOut, it.animOut) && wordAt === it.wordAt) return it;
  return {
    ...it,
    animIn: sameAnim(animIn, it.animIn) ? it.animIn : animIn,
    animOut: sameAnim(animOut, it.animOut) ? it.animOut : animOut,
    wordAt,
  };
}

/** `p` with one item swapped for `next` (the same project when it is the same object). */
function withItem(p: Project, next: Item): Project {
  const old = itemById(p, next.id);
  return old === next ? p : { ...p, items: p.items.map((x) => (x.id === next.id ? next : x)) };
}

/** A text item on an unlocked track, or undefined. */
function editableText(p: Project, id: string): TextItem | undefined {
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  return it?.kind === "text" && track && !track.locked ? it : undefined;
}

/**
 * Sets (or with null removes) a text's In or Out animation. `dur` (frames) defaults to the kind's
 * catalog default (word by word: the whole item). The side set wins the room: setting In shrinks
 * Out first; Out is kept within what In leaves (at least ANIM_MIN_FRAMES, In giving way). A kind not
 * allowed on that side (word by word as an Out), a locked track or no change → the same project.
 */
export function setTextAnim(p: Project, id: string, side: "in" | "out", anim: { kind: string; dur?: number } | null): Project {
  const it = editableText(p, id);
  if (!it) return p;
  if (anim === null) {
    const next = side === "in" ? { ...it, animIn: null } : { ...it, animOut: null };
    return (side === "in" ? it.animIn : it.animOut) === null ? p : withItem(p, settleText(next));
  }
  if (!anim || !animAllowed(anim.kind, side)) return p;
  const def = animDefaultFrames(anim.kind, srcRate(p));
  const want = isNum(anim.dur) ? Math.round(anim.dur) : (def ?? it.dur);
  let next: TextItem;
  if (side === "in") {
    const dur = anim.kind === "kinetic" ? it.dur : clamp(want, ANIM_MIN_FRAMES, it.dur);
    // In wins: Out keeps what is left (at least the minimum, In then giving way in settleText).
    const out = it.animOut ? { kind: it.animOut.kind, dur: Math.max(ANIM_MIN_FRAMES, Math.min(it.animOut.dur, it.dur - dur)) } : null;
    next = { ...it, animIn: { kind: anim.kind, dur }, animOut: out };
  } else {
    // Word by word gives way down to the minimum; another In keeps its length.
    const room = it.dur - (it.animIn ? (it.animIn.kind === "kinetic" ? ANIM_MIN_FRAMES : it.animIn.dur) : 0);
    next = { ...it, animOut: { kind: anim.kind, dur: clamp(want, ANIM_MIN_FRAMES, Math.max(ANIM_MIN_FRAMES, room)) } };
  }
  next = settleText(next);
  return sameAnim(next.animIn, it.animIn) && sameAnim(next.animOut, it.animOut) && next.wordAt === it.wordAt ? p : withItem(p, next);
}

/** A text's 9:16 placement when it has none of its own: same x, y; size × K916. */
export function derived916(it: TextItem): Placement {
  return { x: it.x, y: it.y, size: Math.round(it.style.size * K916 * 100) / 100 };
}

/** A text's placement in a format: 16:9 its x, y, size; 9:16 its own placement or the derived one. */
export function placementFor(it: TextItem, aspect: Aspect): Placement {
  if (aspect === "9x16") return it.at916 ?? derived916(it);
  return { x: it.x, y: it.y, size: it.style.size };
}

/**
 * Moves or resizes a text in one format (docs/05 §8.2): 16:9 writes x, y and style.size as in T2;
 * 9:16 writes its own placement, created from the derived one on the first edit. Numbers clamped
 * (x, y 0 … 1, size STYLE_LIMITS); missing or broken ones keep their value. Locked → same project.
 */
export function setTextPlacement(p: Project, id: string, aspect: Aspect, place: Partial<Placement>): Project {
  const it = editableText(p, id);
  if (!it || typeof place !== "object" || place === null) return p;
  const cur = placementFor(it, aspect);
  const x = isNum(place.x) ? clamp(place.x, 0, 1) : cur.x;
  const y = isNum(place.y) ? clamp(place.y, 0, 1) : cur.y;
  const size = isNum(place.size) ? clamp(place.size, ...STYLE_LIMITS.size) : cur.size;
  if (aspect === "9x16") {
    if (it.at916 && it.at916.x === x && it.at916.y === y && it.at916.size === size) return p;
    if (!it.at916 && !isNum(place.x) && !isNum(place.y) && !isNum(place.size)) return p;
    return withItem(p, { ...it, at916: { x, y, size } });
  }
  if (x === it.x && y === it.y && size === it.style.size) return p;
  return withItem(p, { ...it, x, y, style: size === it.style.size ? it.style : { ...it.style, size } });
}

/** The generic profile's caption preset (engine/profiles/generic.json), for a ctx without one. */
export const DEFAULT_CAPTION_PRESET: CaptionPreset = {
  words_per_line: [1, 3],
  gap_new_line_s: 0.6,
  hold_after_s: 0.4,
  min_line_s: 1.0,
  uppercase_en: true,
  strip_chars: ".,;:…،؛",
  colors: { text: "#FFFFFF", current: "#FFD60A", outline: "#000000" },
  size_pct: { "916": { en: 3.75, ar: 4.2 }, "169": { en: 5.0, ar: 5.6 } },
  caption_y: { "916_A": 0.68, "169": 0.85 },
};

/** A caption word placed on the timeline. */
interface PlacedWord {
  text: string;
  /** Timeline frames: where it starts, where its sound ends. */
  f0: number;
  f1: number;
}

/** A caption line before it becomes a text item. */
interface Phrase {
  words: PlacedWord[];
  start: number;
  end: number;
  /** The end of the media item it came from: it is never held past it. */
  limit: number;
}

/** A word's text as the caption shows it: strip characters off, EN upper-cased (the preset's rules). */
function captionWord(text: string, preset: CaptionPreset): string {
  const strip = new Set(Array.from(preset.strip_chars ?? ""));
  const clean = Array.from(text)
    .filter((ch) => !strip.has(ch))
    .join("")
    .trim();
  return preset.uppercase_en && !hasArabic(clean) ? clean.toUpperCase() : clean;
}

/** The caption words a media item shows, on the timeline (inside the item, by their start). */
function wordsOn(it: MediaItem, words: readonly Word[], rate: number, preset: CaptionPreset): PlacedWord[] {
  const srcEnd = it.srcIn + (it.dur / rate) * it.speed;
  const at = (t: number) => it.start + Math.round(((t - it.srcIn) * rate) / it.speed);
  const out: PlacedWord[] = [];
  for (const w of [...words].sort((a, b) => a.t0_s - b.t0_s || a.i - b.i)) {
    if (!isNum(w.t0_s) || !isNum(w.t1_s) || typeof w.text !== "string") continue;
    if (w.t0_s < it.srcIn - 1e-6 || w.t0_s >= srcEnd) continue;
    const f0 = clamp(at(w.t0_s), it.start, itemEnd(it) - 1);
    const f1 = clamp(at(Math.max(w.t0_s, w.t1_s)), f0, itemEnd(it));
    for (const part of textWords(captionWord(w.text, preset))) out.push({ text: part, f0, f1 });
  }
  return out;
}

/** Groups an item's words into caption lines: at most words_per_line, a new line after a pause. */
function phrasesOf(words: PlacedWord[], limit: number, rate: number, preset: CaptionPreset): Phrase[] {
  const perLine = Math.max(1, Math.round(preset.words_per_line?.[1] ?? 3));
  const gap = secFrames(preset.gap_new_line_s, rate);
  const out: Phrase[] = [];
  for (const w of words) {
    const last = out[out.length - 1];
    const prev = last?.words[last.words.length - 1];
    if (last && prev && last.words.length < perLine && w.f0 - prev.f1 < gap) last.words.push(w);
    else out.push({ words: [w], start: w.f0, end: w.f0, limit });
  }
  return out;
}

/**
 * Word-by-word captions (docs/05 §8.2): each media item's caption words (ctx.words, VOD seconds,
 * through its srcIn and speed) become kinetic text items, never shifted in time, on a new visible
 * TEXT track with the captions role (or an empty one already there). Lines follow the profile's
 * caption preset: words_per_line, a new line after a gap_new_line_s pause, held hold_after_s after
 * its last word and at least min_line_s, never past its clip nor into the next line (a line that
 * would be shorter than MIN_ITEM_FRAMES takes the next one's words instead). Style: the preset's
 * colours with a full border, Inter 800 (EN, upper-cased) or Cairo 900 (any Arabic), the preset's
 * sizes per format, y from caption_y ("169"; "916_A" for 9:16). `ids` = the new items, in time
 * order; no words → the same project and no ids.
 */
export function captionsToText(p: Project, ctx: Ctx, mediaIds: readonly string[]): { project: Project; ids: string[] } {
  const none = { project: p, ids: [] };
  const preset = ctx.captionPreset ?? DEFAULT_CAPTION_PRESET;
  const rate = srcRate(p);
  const seen = new Set<string>();
  const media = mediaIds
    .map((id) => (seen.has(id) ? undefined : (seen.add(id), itemById(p, id))))
    .filter((it): it is MediaItem => it?.kind === "media")
    .sort((a, b) => a.start - b.start);
  const hold = secFrames(preset.hold_after_s, rate);
  const minLine = Math.max(MIN_ITEM_FRAMES, secFrames(preset.min_line_s, rate));

  let lines: Phrase[] = [];
  for (const it of media) {
    const words = ctx.words && Object.hasOwn(ctx.words, it.clipId) ? ctx.words[it.clipId] : [];
    const placed = wordsOn(it, words, rate, preset);
    if (!placed.length) continue;
    const ph = phrasesOf(placed, itemEnd(it), rate, preset);
    // Lines that would start less than MIN_ITEM_FRAMES apart become one.
    const merged: Phrase[] = [];
    for (const x of ph) {
      const last = merged[merged.length - 1];
      if (last && x.start - last.start < MIN_ITEM_FRAMES) last.words.push(...x.words);
      else merged.push(x);
    }
    lines.push(...merged);
  }
  lines.sort((a, b) => a.start - b.start);
  // Ends: held after the last word, at least the minimum, never past the clip or into the next line;
  // a line that cannot keep MIN_ITEM_FRAMES before the next one (two clips' captions meeting) is left out.
  const kept: Phrase[] = [];
  for (let k = 0; k < lines.length; k++) {
    const x = lines[k];
    const lastWord = x.words[x.words.length - 1];
    let end = Math.max(lastWord.f1 + hold, x.start + minLine);
    end = Math.max(Math.min(end, x.limit), x.start + MIN_ITEM_FRAMES);
    const prev = kept[kept.length - 1];
    if (prev && x.start < prev.end) {
      if (x.start - prev.start >= MIN_ITEM_FRAMES) prev.end = x.start;
      else continue;
    }
    x.end = end;
    kept.push(x);
  }
  lines = kept;
  if (!lines.length) return none;

  // The track: an empty, visible, unlocked captions track, or a new one.
  const role = CATALOG.captions.track_role;
  const reuse = p.tracks.find((t) => t.kind === "text" && t.role === role && !t.hidden && !t.locked && !p.items.some((it) => it.trackId === t.id));
  let q = p;
  let trackId: string;
  if (reuse) trackId = reuse.id;
  else {
    const r = addTrack(p, "text");
    trackId = r.id;
    q = { ...r.project, tracks: r.project.tracks.map((t) => (t.id === trackId ? { ...t, role } : t)) };
  }

  const y169 = isNum(preset.caption_y?.["169"]) ? preset.caption_y["169"] : CATALOG.captions.y_169;
  const y916 = isNum(preset.caption_y?.["916_A"]) ? preset.caption_y["916_A"] : CATALOG.captions.y_916;
  let nextId = q.nextId;
  const items: TextItem[] = [];
  for (const x of lines) {
    const text = x.words.map((w) => w.text).join(" ");
    const lang = hasArabic(text) ? "ar" : "en";
    const face = CATALOG.captions.font[lang];
    // Sizes are pixels at 1080 px of frame height (TextStyle.size): percent of the output height × 10.8.
    const size169 = Math.round((preset.size_pct?.["169"]?.[lang] ?? DEFAULT_CAPTION_PRESET.size_pct["169"][lang]) * 1080) / 100;
    const size916 = Math.round((preset.size_pct?.["916"]?.[lang] ?? DEFAULT_CAPTION_PRESET.size_pct["916"][lang]) * 1080) / 100;
    const style = mergeStyle(DEFAULT_TEXT_STYLE, {
      font: face.font,
      weight: face.weight,
      size: size169,
      letterSpacing: 0,
      align: "center",
      italic: false,
      underline: false,
      color: preset.colors?.text ?? "#FFFFFF",
      colorOpacity: 1,
      border: preset.colors?.outline ?? "#000000",
      borderOpacity: 1,
    });
    const dur = x.end - x.start;
    let floor = 0;
    const wordAt = x.words.map((w) => (floor = Math.max(floor, clamp(w.f0 - x.start, 0, dur - 1))));
    items.push({
      id: `i${nextId++}`,
      kind: "text",
      trackId,
      start: x.start,
      dur,
      text,
      style: { ...style },
      x: 0.5,
      y: y169,
      animIn: { kind: "kinetic", dur },
      animOut: null,
      wordAt,
      at916: { x: 0.5, y: y916, size: clamp(size916, ...STYLE_LIMITS.size) },
    });
  }
  return { project: { ...q, items: [...q.items, ...items], nextId }, ids: items.map((it) => it.id) };
}
