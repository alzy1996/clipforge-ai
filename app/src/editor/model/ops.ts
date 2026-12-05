/**
 * Timeline operations (docs/05 §7.2). Every operation is a pure function that returns a new
 * project, or the SAME object when it cannot apply (so the caller records no undo step).
 *
 * Rules kept by every operation:
 * - the main track (MEDIA 1) is magnetic: packed from frame 0, no gaps, ripple on trim / delete;
 * - free tracks never overlap: a drop that would overlap goes to the nearest free slot (ties right);
 * - items are at least MIN_ITEM_FRAMES long; starts are ≥ 0;
 * - locked tracks are untouchable (nothing on them changes, nothing lands on them);
 * - clip items stay inside their source window (SourceInfo.min … max) at their speed;
 * - items live on tracks that host their kind (types.ts HOSTS): media / still on media tracks, audio on
 *   audio, text / sticker on text tracks, effect on the fx track;
 * - keyframes are tied to the content (docs/05 §9.1): a start trim moves them, a split adds a boundary
 *   key to each part, a speed change re-times them; an end trim keeps them.
 */
import { rescaleAudio, settleAudio, shiftVol, splitAudioFields } from "./audio";
import { propLimits, baseProp, remapKf, shiftKf, splitKf } from "./keys";
import { secToFrames, srcRate } from "./time";
import { framesOver, hasRamp, maxFramesTo, speedMap, srcLenAt, srcTimeAt, type Timed } from "./timeMap";
import {
  COUNTS_MAX,
  DEFAULT_TEXT_STYLE,
  hosts,
  MIN_ITEM_FRAMES,
  SPEED_MAX,
  SPEED_MIN,
  VOLUME_MAX,
  type Aspect,
  type AudioItem,
  type Ctx,
  type Item,
  type ItemKind,
  type Keyframes,
  type MediaItem,
  type Project,
  type RampPoint,
  type SourceInfo,
  type StickerCount,
  type TextAlign,
  type TextFont,
  type TextItem,
  type TextStyle,
  type Track,
  type TrackKind,
} from "./types";

/** Longest text in a text item (characters). */
export const TEXT_MAX_CHARS = 500;
/** Length of a new text item, seconds. */
export const TEXT_DEFAULT_S = 3;
/** Where a new text item sits (centre, as a fraction of the frame). */
export const TEXT_DEFAULT_X = 0.5;
export const TEXT_DEFAULT_Y = 0.25;
/** Speed changes in steps of this much (0.25×, 0.3×, … 4×). */
export const SPEED_STEP = 0.05;

/** The values a text style may take for font, weight and align (the T1 Text Setting card). */
export const TEXT_FONTS: readonly TextFont[] = ["Nunito", "Cairo", "Inter"];
export const TEXT_WEIGHTS: readonly TextStyle["weight"][] = [400, 600, 700, 800, 900];
export const TEXT_ALIGNS: readonly TextAlign[] = ["left", "center", "right", "justify"];
/** Legal ranges of the numeric text style fields: [min, max]. */
export const STYLE_LIMITS = {
  size: [8, 400],
  letterSpacing: [-20, 100],
  lineHeight: [0.6, 3],
  opacity: [0, 1],
} as const;

const HEX_COLOR = /^#[0-9A-F]{6}$/i;
/** Slack for frame limits computed from seconds (float error never costs a frame). */
const FRAME_EPS = 1e-3;
const KIND_ORDER: Record<TrackKind, number> = { media: 0, audio: 1, text: 2, fx: 3 };

/** An item's place on its track. */
interface Span {
  start: number;
  dur: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const byStart = (a: Span, b: Span) => a.start - b.start;

/** VOD seconds rounded to the microsecond, so repeated edits do not pile up float noise. */
export function roundSec(s: number): number {
  return Math.round(s * 1e6) / 1e6;
}

/** The source seconds `dur` frames show at `speed` (a media item's srcLen after a trim, split or paste). */
export function srcLenOf(dur: number, fps: number, speed: number): number {
  return roundSec((dur / fps) * speed);
}

/**
 * A media item's length in frames for its source length at `speed` (docs/05 §7.2):
 * round(srcLen × fps / speed), at least MIN_ITEM_FRAMES, at most what is left of the source window
 * after srcIn. Below MIN_ITEM_FRAMES only when the window cannot hold the minimum item. With a speed
 * ramp (docs/05 §9.1): round(fps × ∫ du / v(u)) over the source length (timeMap.ts).
 */
export function mediaDur(
  src: Pick<SourceInfo, "max">,
  fps: number,
  srcIn: number,
  srcLen: number,
  speed: number,
  ramp?: readonly RampPoint[],
): number {
  const t: Timed = { speed, ramp };
  if (!hasRamp(t)) {
    const maxDur = Math.floor(((src.max - srcIn) * fps) / speed + FRAME_EPS);
    return Math.min(Math.max(MIN_ITEM_FRAMES, Math.round((srcLen * fps) / speed)), maxDur);
  }
  const want = Math.round(framesOver(t, srcIn, srcIn + srcLen, fps));
  return Math.min(Math.max(MIN_ITEM_FRAMES, want), maxFramesTo(t, srcIn, src.max, fps));
}

/** Clip speed for the model: rounded to SPEED_STEP, then kept within SPEED_MIN … SPEED_MAX. */
export function clampSpeed(speed: number): number {
  const perUnit = Math.round(1 / SPEED_STEP);
  return clamp(Math.round(speed * perUnit) / perUnit, SPEED_MIN, SPEED_MAX);
}

/** Text as an item may hold it: at most TEXT_MAX_CHARS characters (never splits a character). */
export function clipText(text: string): string {
  const chars = Array.from(text);
  return chars.length > TEXT_MAX_CHARS ? chars.slice(0, TEXT_MAX_CHARS).join("") : text;
}

/**
 * `base` with the legal fields of `input` merged in: numbers clamped to STYLE_LIMITS, colours
 * "#RRGGBB" upper-cased, weight / font / align only from their lists. Anything else is ignored.
 * Returns `base` itself when nothing changes.
 */
export function mergeStyle(base: TextStyle, input: unknown): TextStyle {
  if (!isRecord(input)) return base;
  const out: TextStyle = { ...base };
  if (TEXT_FONTS.includes(input.font as TextFont)) out.font = input.font as TextFont;
  if (isNum(input.size)) out.size = clamp(input.size, ...STYLE_LIMITS.size);
  if (TEXT_WEIGHTS.includes(input.weight as TextStyle["weight"])) out.weight = input.weight as TextStyle["weight"];
  if (input.lineHeight === null) out.lineHeight = null;
  else if (isNum(input.lineHeight)) out.lineHeight = clamp(input.lineHeight, ...STYLE_LIMITS.lineHeight);
  if (isNum(input.letterSpacing)) out.letterSpacing = clamp(input.letterSpacing, ...STYLE_LIMITS.letterSpacing);
  if (TEXT_ALIGNS.includes(input.align as TextAlign)) out.align = input.align as TextAlign;
  if (typeof input.italic === "boolean") out.italic = input.italic;
  if (typeof input.underline === "boolean") out.underline = input.underline;
  if (typeof input.color === "string" && HEX_COLOR.test(input.color)) out.color = input.color.toUpperCase();
  if (isNum(input.colorOpacity)) out.colorOpacity = clamp(input.colorOpacity, ...STYLE_LIMITS.opacity);
  if (typeof input.border === "string" && HEX_COLOR.test(input.border)) out.border = input.border.toUpperCase();
  if (isNum(input.borderOpacity)) out.borderOpacity = clamp(input.borderOpacity, ...STYLE_LIMITS.opacity);
  const keys = Object.keys(out) as (keyof TextStyle)[];
  return keys.every((k) => out[k] === base[k]) ? base : out;
}

/** The scanned clip behind `clipId` (own keys only, so "constructor" is not a clip). */
export function sourceOf(ctx: Ctx, clipId: string): SourceInfo | undefined {
  return Object.hasOwn(ctx.sources, clipId) ? ctx.sources[clipId] : undefined;
}

/**
 * Fits a clip span into its source window at `speed`: srcIn inside [min, max − one minimum item],
 * dur between MIN_ITEM_FRAMES and what is left of the window. Null when the window cannot hold
 * even the minimum item.
 */
export function fitSource(
  src: SourceInfo,
  fps: number,
  speed: number,
  srcIn: number,
  dur: number,
  ramp?: readonly RampPoint[],
): { srcIn: number; dur: number } | null {
  const t: Timed = { speed, ramp };
  if (hasRamp(t)) {
    if (framesOver(t, src.min, src.max, fps) < MIN_ITEM_FRAMES - FRAME_EPS) return null;
    const m = speedMap(t, fps);
    // The latest start that still leaves MIN_ITEM_FRAMES before the window's end.
    const last = m.inv(m.F(src.max) - MIN_ITEM_FRAMES / fps);
    const s = roundSec(clamp(srcIn, src.min, Math.max(src.min, last)));
    const maxDur = Math.max(MIN_ITEM_FRAMES, maxFramesTo(t, s, src.max, fps));
    return { srcIn: s, dur: clamp(Math.round(dur), MIN_ITEM_FRAMES, maxDur) };
  }
  const minLen = (MIN_ITEM_FRAMES / fps) * speed;
  if (src.max - src.min < minLen - 1e-9) return null;
  const s = roundSec(clamp(srcIn, src.min, src.max - minLen));
  const maxDur = Math.max(MIN_ITEM_FRAMES, Math.floor(((src.max - s) * fps) / speed + FRAME_EPS));
  return { srcIn: s, dur: clamp(Math.round(dur), MIN_ITEM_FRAMES, maxDur) };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** The item with this id. */
export function itemById(p: Project, id: string): Item | undefined {
  return p.items.find((it) => it.id === id);
}

/** The track with this id. */
export function trackById(p: Project, id: string): Track | undefined {
  return p.tracks.find((t) => t.id === id);
}

/** The magnetic track (MEDIA 1). */
export function mainTrack(p: Project): Track | undefined {
  return p.tracks.find((t) => t.main);
}

/** First frame after the item. */
export function itemEnd(it: Span): number {
  return it.start + it.dur;
}

/** The items on a track, earliest first. */
export function itemsOnTrack(p: Project, trackId: string): Item[] {
  return onTrack(p.items, trackId);
}

/** Length of the project in frames: the latest item end, 0 when empty. */
export function projectFrames(p: Project): number {
  return p.items.reduce((m, it) => Math.max(m, itemEnd(it)), 0);
}

/** Every cut on visible tracks (item starts and ends) plus frame 0, sorted, no repeats. */
export function cutFrames(p: Project): number[] {
  const visible = new Set(p.tracks.filter((t) => !t.hidden).map((t) => t.id));
  const cuts = new Set<number>([0]);
  for (const it of p.items) {
    if (!visible.has(it.trackId)) continue;
    cuts.add(it.start);
    cuts.add(itemEnd(it));
  }
  return [...cuts].sort((a, b) => a - b);
}

/** The last cut before `frame` (↑ key), or null at frame 0. */
export function prevCut(p: Project, frame: number): number | null {
  const before = cutFrames(p).filter((c) => c < frame);
  return before.length ? before[before.length - 1] : null;
}

/** The first cut after `frame` (↓ key), or null past the last one. */
export function nextCut(p: Project, frame: number): number | null {
  return cutFrames(p).find((c) => c > frame) ?? null;
}

/** Whether an item of `kind` may be put on `track` (the track kind hosts it, types.ts HOSTS; not locked). */
export function canHost(track: Track, kind: ItemKind): boolean {
  return hosts(track.kind, kind) && !track.locked;
}

/**
 * Whether the app may pick `track` on its own for a new item of `kind` (Detach sound, T, a sound
 * tile's "+"): it can host it and is not hidden, so the new item is seen or heard.
 */
export function canPlace(track: Track, kind: ItemKind): boolean {
  return canHost(track, kind) && !track.hidden;
}

/** Display order of tracks: media, audio, text; each by its number. */
export function compareTracks(a: Track, b: Track): number {
  return KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.n - b.n;
}

// ---------------------------------------------------------------------------
// Internal building blocks
// ---------------------------------------------------------------------------

function onTrack(items: Item[], trackId: string): Item[] {
  return items.filter((it) => it.trackId === trackId).sort(byStart);
}

/** Copy of `it` with `changes`, or `it` itself when nothing differs. */
function patch<T extends Item>(it: T, changes: Partial<T>): T {
  const keys = Object.keys(changes) as (keyof T)[];
  return keys.some((k) => changes[k] !== it[k]) ? ({ ...it, ...changes } as T) : it;
}

/** `items` with the item of the same id swapped for `next`. */
function replace(items: Item[], next: Item): Item[] {
  return items.map((it) => (it.id === next.id ? next : it));
}

/** `p` with `items`, or `p` itself when every item is the same object in the same order. */
function commit(p: Project, items: Item[]): Project {
  const same = items.length === p.items.length && items.every((it, i) => it === p.items[i]);
  return same ? p : { ...p, items };
}

/** The items behind `ids` (unknown and repeated ids dropped), in `ids` order. */
function pick(p: Project, ids: readonly string[]): Item[] {
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const id of ids) {
    const it = seen.has(id) ? undefined : itemById(p, id);
    seen.add(id);
    if (it) out.push(it);
  }
  return out;
}

function unlockedIds(p: Project): Set<string> {
  return new Set(p.tracks.filter((t) => !t.locked).map((t) => t.id));
}

/** Lays the main track out from frame 0 in `order` (item ids); other items are untouched. */
function packMain(items: Item[], order: readonly string[]): Item[] {
  const at = new Map<string, number>();
  const dur = new Map(items.map((it) => [it.id, it.dur]));
  let t = 0;
  for (const id of order) {
    at.set(id, t);
    t += dur.get(id) ?? 0;
  }
  return items.map((it) => {
    const start = at.get(it.id);
    return start === undefined ? it : patch(it, { start });
  });
}

/** Ids of the items on a track, earliest first. */
function orderOn(items: Item[], trackId: string): string[] {
  return onTrack(items, trackId).map((it) => it.id);
}

/** Index in the packed `order` whose boundary (0, end of 1st, end of 2nd, …) is nearest `at`; ties go right. */
function nearestIndex(items: Item[], order: readonly string[], at: number): number {
  const dur = new Map(items.map((it) => [it.id, it.dur]));
  let best = 0;
  let bestDist = Infinity;
  let t = 0;
  for (let k = 0; k <= order.length; k++) {
    const d = Math.abs(t - at);
    if (d <= bestDist) {
      best = k;
      bestDist = d;
    }
    if (k < order.length) t += dur.get(order[k]) ?? 0;
  }
  return best;
}

/**
 * The shift nearest `want` that puts every moving span on a free place: no overlap with the fixed
 * spans of its own group (track), no start below 0. Ties go right.
 */
function nearestShift(groups: { moving: Span[]; fixed: Span[] }[], want: number): number {
  let lo = -Infinity;
  const bad: [number, number][] = [];
  for (const g of groups) {
    for (const m of g.moving) {
      lo = Math.max(lo, -m.start);
      for (const f of g.fixed) bad.push([f.start - itemEnd(m), itemEnd(f) - m.start]);
    }
  }
  if (lo === -Infinity) return want;
  // Forbidden shifts are open intervals (touching is fine); merge them into disjoint runs.
  bad.sort((x, y) => x[0] - y[0]);
  const runs: [number, number][] = [];
  for (const [a, b] of bad) {
    const last = runs[runs.length - 1];
    if (last && a < last[1]) last[1] = Math.max(last[1], b);
    else runs.push([a, b]);
  }
  const x = Math.max(want, lo);
  const hit = runs.find(([a, b]) => a < x && x < b);
  if (!hit) return x;
  const [a, b] = hit;
  return a >= lo && x - a < b - x ? a : b;
}

/** Nearest start to `start` where [start, start + dur) overlaps none of `fixed` (≥ 0, ties right). */
function freeSlot(fixed: Span[], start: number, dur: number): number {
  return start + nearestShift([{ moving: [{ start, dur }], fixed }], 0);
}

/** First start at or after `from` where [start, start + dur) overlaps none of `fixed`. */
function slotAtOrAfter(fixed: Span[], from: number, dur: number): number {
  let s = from;
  for (const f of [...fixed].sort(byStart)) {
    if (itemEnd(f) <= s) continue;
    if (f.start >= s + dur) break;
    s = itemEnd(f);
  }
  return s;
}

/** Whether [start, start + dur) is free on a track. */
function isFree(items: Item[], trackId: string, start: number, dur: number): boolean {
  return items.every((it) => it.trackId !== trackId || itemEnd(it) <= start || it.start >= start + dur);
}

/** The source window an item may use: its clip's proxy span, or (clip unknown) only what it shows now. */
function windowOf(it: MediaItem | AudioItem, ctx: Ctx, fps: number): { min: number; max: number } {
  const src = sourceOf(ctx, it.clipId);
  return src ? src : { min: it.srcIn, max: srcTimeAt(it, it.dur, fps) };
}

/** Whether an item has a source window (media / audio: trims and splits move its srcIn). */
function isClip(it: Item): it is MediaItem | AudioItem {
  return it.kind === "media" || it.kind === "audio";
}

/** Kill-badge steps after a start trim by `d` (the content moved d frames earlier); the step in force at 0 stays. */
function shiftCounts(counts: StickerCount[] | undefined, d: number): StickerCount[] | undefined {
  if (!counts || d === 0) return counts;
  return normCounts(counts.map((c) => ({ at: c.at - d, n: c.n })));
}

/**
 * Kill-badge steps made legal: whole `at` and n ≥ 0, sorted, one per `at` (the last wins), steps
 * before 0 folded into one at 0 (the latest of them), at most COUNTS_MAX (the latest go). Undefined
 * when none is left.
 */
export function normCounts(raw: unknown): StickerCount[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byAt = new Map<number, number>();
  for (const c of raw) {
    if (!isRecord(c) || !isNum(c.at) || !isNum(c.n)) continue;
    byAt.set(Math.round(c.at), Math.max(0, Math.round(c.n)));
  }
  const sorted = [...byAt].sort((a, b) => a[0] - b[0]);
  const before = sorted.filter(([at]) => at < 0);
  const rest = sorted.filter(([at]) => at >= 0);
  if (before.length && !rest.some(([at]) => at === 0)) rest.unshift([0, before[before.length - 1][1]]);
  const out = rest.slice(0, COUNTS_MAX).map(([at, n]) => ({ at, n }));
  if (!out.length) return undefined;
  const same = out.length === raw.length && out.every((c, i) => isRecord(raw[i]) && raw[i].at === c.at && raw[i].n === c.n && Object.keys(raw[i]).length === 2);
  return same ? (raw as StickerCount[]) : out;
}

/** The step a kill badge shows `local` frames from its start (null before the first step). */
export function countAt(counts: readonly StickerCount[] | undefined, local: number): number | null {
  let n: number | null = null;
  for (const c of counts ?? []) if (c.at <= local) n = c.n;
  return n;
}

/** An item with its keys (and kill-badge steps) moved for a start trim of `d` frames. */
function shiftContent<T extends Item>(it: T, d: number): T {
  // An audio item's volume line is tied to its content like keys (v4).
  if (it.kind === "audio") return (it.vol ? withField(it, "vol", shiftVol(it.vol, d)) : it) as T;
  let next: Item = it;
  const kf = shiftKf(it.kf, d);
  if (kf !== it.kf) next = withKf(next, kf);
  if (next.kind === "sticker" && next.counts) {
    const counts = shiftCounts(next.counts, d);
    if (counts !== next.counts) next = withField(next, "counts", counts);
  }
  return next as T;
}

/** `it` with `kf` (absent when undefined). */
export function withKf<T extends Item>(it: T, kf: Keyframes | undefined): T {
  if (it.kind === "audio") return it;
  return withField(it, "kf", kf);
}

/** `it` with an optional field set, or removed when the value is undefined. */
export function withField<T extends Item, K extends string>(it: T, key: K, value: unknown): T {
  const rec = it as unknown as Record<string, unknown>;
  if (value === undefined) {
    if (!(key in rec)) return it;
    const out = { ...rec };
    delete out[key];
    return out as unknown as T;
  }
  return rec[key] === value ? it : ({ ...rec, [key]: value } as unknown as T);
}

/** Re-lays the main track by start (closes gaps, ripples). */
export function repackMain(p: Project): Project {
  const main = mainTrack(p);
  return main ? commit(p, packMain(p.items, orderOn(p.items, main.id))) : p;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * Adds a scanned clip at its full final span: a media item on a media track, or its game sound
 * (audio item, speed 1) on an audio track. On the main track it is inserted at the boundary
 * nearest `at` ("end" = after the last item); on a free track it takes the nearest free slot.
 * Unknown clip, missing / locked / text track → no change.
 */
export function insertClip(
  p: Project,
  ctx: Ctx,
  clipId: string,
  trackId: string,
  at: number | "end",
): { project: Project; id: string | null } {
  const none = { project: p, id: null };
  const src = sourceOf(ctx, clipId);
  const track = trackById(p, trackId);
  if (!src || !track || track.locked || (track.kind !== "media" && track.kind !== "audio")) return none;
  if (at !== "end" && !Number.isFinite(at)) return none;
  const span = fitSource(src, srcRate(p), 1, src.inS, secToFrames(src.outS - src.inS, srcRate(p)));
  if (!span) return none;
  const id = `i${p.nextId}`;
  const base = { id, trackId, start: 0, dur: span.dur, clipId, srcIn: span.srcIn, speed: 1, volume: 1, muted: false };
  const item: Item =
    track.kind === "media" ? { ...base, kind: "media", srcLen: srcLenOf(span.dur, srcRate(p), 1) } : { ...base, kind: "audio" };
  let items: Item[];
  if (track.main) {
    const order = orderOn(p.items, track.id);
    order.splice(at === "end" ? order.length : nearestIndex(p.items, order, at), 0, id);
    items = packMain([...p.items, item], order);
  } else {
    const fixed = onTrack(p.items, track.id);
    const want = at === "end" ? fixed.reduce((m, it) => Math.max(m, itemEnd(it)), 0) : Math.max(0, Math.round(at));
    items = [...p.items, { ...item, start: freeSlot(fixed, want, item.dur) }];
  }
  return { project: { ...p, items, nextId: p.nextId + 1 }, id };
}

/** One item onto another track (compatible kind, unlocked): main = insert, off main = close the gap. */
function moveToTrack(p: Project, it: Item, delta: number, targetId: string): Project {
  const target = trackById(p, targetId);
  if (!target || !canHost(target, it.kind)) return p;
  const want = it.start + delta;
  const rest = p.items.filter((x) => x.id !== it.id);
  let items: Item[];
  if (target.main) {
    const order = orderOn(rest, target.id);
    order.splice(nearestIndex(rest, order, want), 0, it.id);
    items = packMain([...rest, { ...it, trackId: target.id }], order);
  } else {
    items = [...rest, { ...it, trackId: target.id, start: freeSlot(onTrack(rest, target.id), Math.max(0, want), it.dur) }];
  }
  return repackMain({ ...p, items });
}

/**
 * Moves items by `deltaFrames`. One item may change track (`targetTrackId`: compatible kind,
 * unlocked). Several items move together on their own tracks (`targetTrackId` ignored): the
 * free-track ones by one shared shift (the nearest that fits, ties right, start ≥ 0), the main-track
 * ones as one block re-inserted at the boundary nearest the block's new start. Any item on a
 * locked track → no change.
 */
export function moveItems(
  p: Project,
  _ctx: Ctx,
  ids: readonly string[],
  deltaFrames: number,
  targetTrackId?: string,
): Project {
  const moving = pick(p, ids);
  if (!moving.length || !Number.isFinite(deltaFrames)) return p;
  const unlocked = unlockedIds(p);
  if (moving.some((it) => !unlocked.has(it.trackId))) return p;
  const delta = Math.round(deltaFrames);
  if (moving.length === 1 && targetTrackId !== undefined && targetTrackId !== moving[0].trackId) {
    return moveToTrack(p, moving[0], delta, targetTrackId);
  }
  if (delta === 0) return p;
  const mainId = mainTrack(p)?.id;
  const movingIds = new Set(moving.map((it) => it.id));
  let items = p.items;

  const free = moving.filter((it) => it.trackId !== mainId);
  if (free.length) {
    const tracks = [...new Set(free.map((it) => it.trackId))];
    const groups = tracks.map((tid) => ({
      moving: free.filter((it) => it.trackId === tid),
      fixed: p.items.filter((it) => it.trackId === tid && !movingIds.has(it.id)),
    }));
    const shift = nearestShift(groups, delta);
    items = items.map((it) => (movingIds.has(it.id) && it.trackId !== mainId ? patch(it, { start: it.start + shift }) : it));
  }

  const block = moving.filter((it) => it.trackId === mainId).sort(byStart);
  if (mainId !== undefined && block.length) {
    const full = orderOn(items, mainId);
    const order = full.filter((id) => !movingIds.has(id));
    const at = nearestIndex(items, order, block[0].start + delta);
    // A drop that does not reach another place among the other items keeps the order as it is
    // (a selection with a clip between its items is not regrouped by a small nudge).
    const before = full.slice(0, full.indexOf(block[0].id)).filter((id) => !movingIds.has(id)).length;
    if (at !== before) {
      order.splice(at, 0, ...block.map((it) => it.id));
      items = packMain(items, order);
    }
  }
  return commit(p, items);
}

/**
 * The legal trim range (frames) for one edge of an item: `min` ≤ delta ≤ `max`, where a positive
 * delta moves the edge right. Keeps the minimum length, the source window (at the item's speed),
 * frame 0 and the neighbours on a free track. On the main track the item stays packed: a start
 * trim changes srcIn and dur, an end trim changes dur, and later items ripple. Locked or unknown
 * item → {0, 0}. Text, still, sticker and effect items have no source window (an open end is Infinity).
 */
export function trimLimits(p: Project, ctx: Ctx, id: string, edge: "start" | "end"): { min: number; max: number } {
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  if (!it || !track || track.locked) return { min: 0, max: 0 };
  const others = track.main ? [] : onTrack(p.items, track.id).filter((x) => x.id !== it.id);
  let min: number;
  let max: number;
  if (edge === "start") {
    max = it.dur - MIN_ITEM_FRAMES;
    min = -Infinity;
    if (!track.main) {
      const prevEnd = others.filter((x) => x.start < it.start).reduce((m, x) => Math.max(m, itemEnd(x)), 0);
      min = prevEnd - it.start;
    }
    if (isClip(it)) {
      const win = windowOf(it, ctx, srcRate(p));
      min = Math.max(min, Math.ceil(framesOver(it, it.srcIn, win.min, srcRate(p)) - FRAME_EPS));
    }
  } else {
    min = MIN_ITEM_FRAMES - it.dur;
    max = Infinity;
    if (!track.main) {
      const next = others.find((x) => x.start >= itemEnd(it));
      if (next) max = next.start - itemEnd(it);
    }
    if (isClip(it)) {
      const win = windowOf(it, ctx, srcRate(p));
      max = Math.min(max, Math.floor(framesOver(it, it.srcIn, win.max, srcRate(p)) - it.dur + FRAME_EPS));
    }
  }
  // "+ 0" turns a -0 from Math.ceil into 0.
  return { min: Math.min(min, 0) + 0, max: Math.max(max, 0) + 0 };
}

/** Trims one edge by `delta` frames, clamped to trimLimits. Main track: later items ripple. */
export function trimItem(p: Project, ctx: Ctx, id: string, edge: "start" | "end", delta: number): Project {
  if (!Number.isFinite(delta)) return p;
  const lim = trimLimits(p, ctx, id, edge);
  const d = clamp(Math.round(delta), lim.min, lim.max);
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  if (d === 0 || !it || !track) return p;
  let next: Item;
  if (edge === "end") next = patch(it, { dur: it.dur + d });
  else {
    const start = track.main ? it.start : it.start + d;
    if (it.kind === "text") {
      // Word by word keeps each word where it was on the timeline (docs/05 §8.2): wordAt − d, at least 0.
      next = patch(it, { start, dur: it.dur - d, wordAt: shiftWords(it.wordAt, d) });
    } else if (isClip(it)) {
      next = patch<MediaItem | AudioItem>(it, { start, dur: it.dur - d, srcIn: roundSec(srcTimeAt(it, d, srcRate(p))) });
    } else next = patch(it, { start, dur: it.dur - d });
    next = shiftContent(next, d);
  }
  // An audio item's fades keep fitting (fadeIn + fadeOut ≤ dur).
  if (next.kind === "audio") next = settleAudio(next);
  // A trim sets the source length the user chose from what the item now shows.
  if (next.kind === "media") next = patch(next, { srcLen: srcLenAt(next, next.srcIn, next.dur, srcRate(p)) });
  const q = { ...p, items: replace(p.items, next) };
  return track.main ? repackMain(q) : q;
}

/** Word-by-word frames moved `d` frames earlier (a start trim, the right part of a split), at least 0. */
function shiftWords(wordAt: number[] | null, d: number): number[] | null {
  return wordAt === null ? null : wordAt.map((v) => Math.max(0, v - d));
}

/**
 * Splits items at `frame`. `ids` null = every item under the frame on unlocked tracks. Each side
 * needs MIN_ITEM_FRAMES; the left part keeps the id, the right part gets a new one (same props,
 * srcIn advanced by the left part's source length). New ids follow the order the items are split in.
 * A MEDIA 1 item's transition moves to the right part (the part whose end is its cut). A text's left
 * part keeps its In and loses its Out, the right part the other way round; word by word (a reveal,
 * not an entry) stays on both, its frames clamped into the left part and moved for the right one.
 * An audio item's left part keeps its fade in, the right part its fade out; its volume line splits
 * with a boundary point (audio.ts splitAudioFields).
 */
export function splitItems(
  p: Project,
  ids: readonly string[] | null,
  frame: number,
): { project: Project; newIds: string[] } {
  const none = { project: p, newIds: [] };
  if (!Number.isFinite(frame)) return none;
  const f = Math.round(frame);
  const unlocked = unlockedIds(p);
  const targets = (ids === null ? p.items : pick(p, ids)).filter(
    (it) => unlocked.has(it.trackId) && f - it.start >= MIN_ITEM_FRAMES && itemEnd(it) - f >= MIN_ITEM_FRAMES,
  );
  if (!targets.length) return none;
  let nextId = p.nextId;
  const newIds: string[] = [];
  let items = p.items;
  const moved = new Map<string, string>();
  const mainId = mainTrack(p)?.id;
  for (const it of targets) {
    const id = `i${nextId++}`;
    const cut = f - it.start;
    if (it.trackId === mainId) moved.set(it.id, id);
    let right: Item;
    if (it.kind === "text") {
      right = {
        ...it,
        id,
        start: f,
        dur: it.dur - cut,
        animIn: it.animIn?.kind === "kinetic" ? it.animIn : null,
        wordAt: shiftWords(it.wordAt, cut),
      };
    } else if (isClip(it)) {
      right = { ...it, id, start: f, dur: it.dur - cut, srcIn: roundSec(srcTimeAt(it, cut, srcRate(p))) };
    } else right = { ...it, id, start: f, dur: it.dur - cut };
    let left: Item =
      it.kind === "text"
        ? patch(it, { dur: cut, animOut: null, wordAt: it.wordAt === null ? null : it.wordAt.map((v) => Math.min(v, cut - 1)) })
        : patch(it, { dur: cut });
    // Each part's source length is what it shows.
    if (left.kind === "media") left = patch(left, { srcLen: srcLenAt(left, left.srcIn, cut, srcRate(p)) });
    if (right.kind === "media") right = { ...right, srcLen: srcLenAt(right, right.srcIn, right.dur, srcRate(p)) };
    // Audio (v4): the left part keeps the fade in, the right part the fade out; the volume line splits.
    if (it.kind === "audio" && left.kind === "audio" && right.kind === "audio") ({ left, right } = splitAudioFields(it, left, right, cut));
    // Keys: each part keeps its own plus a boundary key with the value at the cut (docs/05 §9.1).
    if (it.kind !== "audio" && it.kf) {
      const k = splitKf(it.kf, cut, (prop) => baseProp(it, prop), cut, it.dur - cut, (prop) => propLimits(it.kind, prop));
      left = withKf(left, k.left);
      right = withKf(right, k.right);
    }
    // A kill badge's right part starts with the step in force at the cut.
    if (it.kind === "sticker" && it.counts && right.kind === "sticker" && left.kind === "sticker") {
      const n = countAt(it.counts, cut);
      left = withField(left, "counts", normCounts(it.counts.filter((c) => c.at < cut)));
      right = withField(right, "counts", normCounts([...(n === null ? [] : [{ at: 0, n }]), ...it.counts.filter((c) => c.at > cut).map((c) => ({ at: c.at - cut, n: c.n }))]));
    }
    items = [...replace(items, left), right];
    newIds.push(id);
  }
  const transitions = moved.size ? p.transitions.map((t) => (moved.has(t.a) ? { ...t, a: moved.get(t.a) as string } : t)) : p.transitions;
  return { project: { ...p, items, nextId, transitions }, newIds };
}

/**
 * Deletes items (those on locked tracks stay). The main track always ripples; `closeGap` also
 * shifts later items on the same free track left by the deleted length (Shift+Delete).
 */
export function deleteItems(p: Project, ids: readonly string[], closeGap = false): Project {
  const unlocked = unlockedIds(p);
  const gone = pick(p, ids).filter((it) => unlocked.has(it.trackId));
  if (!gone.length) return p;
  const goneIds = new Set(gone.map((it) => it.id));
  const mainId = mainTrack(p)?.id;
  let items = p.items.filter((it) => !goneIds.has(it.id));
  if (closeGap) {
    items = items.map((it) => {
      if (it.trackId === mainId) return it;
      const shift = gone.filter((g) => g.trackId === it.trackId && g.start < it.start).reduce((s, g) => s + g.dur, 0);
      return patch(it, { start: it.start - shift });
    });
  }
  return repackMain({ ...p, items });
}

/**
 * Copies items right after themselves: on the main track inserted after the original (later
 * items ripple), on a free track in the first free slot at or after the original's end. Items on
 * locked tracks are skipped. New ids are given in time order of the originals.
 */
export function duplicateItems(p: Project, _ctx: Ctx, ids: readonly string[]): { project: Project; newIds: string[] } {
  const unlocked = unlockedIds(p);
  const originals = pick(p, ids)
    .filter((it) => unlocked.has(it.trackId))
    .sort(byStart);
  if (!originals.length) return { project: p, newIds: [] };
  const mainId = mainTrack(p)?.id;
  const order = mainId === undefined ? [] : orderOn(p.items, mainId);
  let items = [...p.items];
  let nextId = p.nextId;
  const newIds: string[] = [];
  // A MEDIA 1 copy lands right after its original, so the original's transition (on its end cut)
  // moves to the copy: a→b becomes copy→b (docs/05 §8.2).
  const moved = new Map<string, string>();
  for (const it of originals) {
    const id = `i${nextId++}`;
    newIds.push(id);
    if (it.trackId === mainId) {
      order.splice(order.indexOf(it.id) + 1, 0, id);
      items.push({ ...it, id });
      moved.set(it.id, id);
    } else {
      items.push({ ...it, id, start: slotAtOrAfter(onTrack(items, it.trackId), itemEnd(it), it.dur) });
    }
  }
  if (mainId !== undefined) items = packMain(items, order);
  const transitions = moved.size ? p.transitions.map((t) => (moved.has(t.a) ? { ...t, a: moved.get(t.a) as string } : t)) : p.transitions;
  return { project: { ...p, items, nextId, transitions }, newIds };
}

/**
 * Pastes copied items with their relative offsets kept, the earliest at `frame`. Each goes to its
 * own track if it still exists, is unlocked and fits its kind, else to `preferTrackId` if that
 * fits, else to the first unlocked track of its kind (none → skipped). Clip items whose clip is
 * not in this scan are skipped; spans are fitted into the source window. Free-track items share
 * the nearest shift that fits; main-track items go in as one block at the nearest boundary.
 * `fromFps` is the exact source rate (time.ts srcRate) the items were copied at: copied in a 60 fps
 * scan and pasted in a 30 fps one, lengths and offsets keep their seconds (media items their source length).
 */
export function pasteItems(
  p: Project,
  ctx: Ctx,
  clipboard: readonly Item[],
  frame: number,
  preferTrackId?: string,
  fromFps: number = srcRate(p),
): { project: Project; newIds: string[] } {
  const none = { project: p, newIds: [] };
  if (!Number.isFinite(frame)) return none;
  const usable = clipboard.filter((it) => !(isClip(it) || it.kind === "still") || sourceOf(ctx, it.clipId));
  if (!usable.length) return none;
  const ratio = isNum(fromFps) && fromFps > 0 ? srcRate(p) / fromFps : 1;
  const frames = (f: number) => Math.round(f * ratio);
  const earliest = Math.min(...usable.map((it) => it.start));
  const at = Math.max(0, Math.round(frame));
  const prefer = preferTrackId === undefined ? undefined : trackById(p, preferTrackId);
  const choose = (it: Item): Track | undefined => {
    const own = trackById(p, it.trackId);
    if (own && canHost(own, it.kind)) return own;
    if (prefer && canHost(prefer, it.kind)) return prefer;
    return [...p.tracks].sort(compareTracks).find((t) => canHost(t, it.kind));
  };

  let nextId = p.nextId;
  const pasted: Item[] = [];
  for (const it of usable) {
    const track = choose(it);
    if (!track) continue;
    const start = at + frames(it.start - earliest);
    const id = `i${nextId++}`;
    if (!isClip(it)) {
      // Keys keep their seconds across rates, like the item's length.
      let copy: Item = { ...it, id, trackId: track.id, start, dur: Math.max(MIN_ITEM_FRAMES, frames(it.dur)) };
      if (ratio !== 1 && copy.kf) copy = withKf(copy, remapKf(copy.kf, (a) => a * ratio));
      if (copy.kind === "sticker" && copy.counts && ratio !== 1) copy = withField(copy, "counts", normCounts(copy.counts.map((c) => ({ at: Math.round(c.at * ratio), n: c.n }))));
      if (copy.kind === "still") {
        const src = sourceOf(ctx, copy.clipId);
        if (!src) continue;
        copy = { ...copy, srcAt: roundSec(clamp(copy.srcAt, src.min, src.max)) };
      }
      pasted.push(copy);
      continue;
    }
    const src = sourceOf(ctx, it.clipId);
    if (!src) continue;
    if (it.kind === "audio") {
      const span = fitSource(src, srcRate(p), 1, it.srcIn, frames(it.dur));
      if (span) pasted.push(settleAudio(rescaleAudio({ ...it, id, trackId: track.id, start, speed: 1, srcIn: span.srcIn, dur: span.dur }, ratio)));
      continue;
    }
    const speed = clampSpeed(it.speed);
    const timed: Timed = { speed, ramp: it.ramp };
    const srcLen = isNum(it.srcLen) && it.srcLen > 0 ? it.srcLen : srcLenAt({ speed: it.speed, ramp: it.ramp }, it.srcIn, it.dur, fromFps);
    const want = Math.max(MIN_ITEM_FRAMES, hasRamp(timed) ? Math.round(framesOver(timed, it.srcIn, it.srcIn + srcLen, srcRate(p))) : Math.round((srcLen * srcRate(p)) / speed));
    const span = fitSource(src, srcRate(p), speed, it.srcIn, want, it.ramp);
    if (!span) continue;
    // The chosen source length stays when the item fits as it was; else it is what the item now shows.
    const kept = span.dur === want && span.srcIn === roundSec(it.srcIn);
    const len = kept ? roundSec(srcLen) : srcLenAt(timed, span.srcIn, span.dur, srcRate(p));
    let copy: MediaItem = { ...it, id, trackId: track.id, start, speed, srcIn: span.srcIn, dur: span.dur, srcLen: len };
    if (ratio !== 1 && copy.kf) copy = withKf(copy, remapKf(copy.kf, (a) => a * ratio));
    pasted.push(copy);
  }
  if (!pasted.length) return none;

  const mainId = mainTrack(p)?.id;
  let items = [...p.items];
  const free = pasted.filter((it) => it.trackId !== mainId).sort(byStart);
  if (free.length) {
    const tracks = [...new Set(free.map((it) => it.trackId))];
    const shift = nearestShift(
      tracks.map((tid) => ({ moving: free.filter((it) => it.trackId === tid), fixed: onTrack(p.items, tid) })),
      0,
    );
    for (const it of free) items.push({ ...it, start: freeSlot(onTrack(items, it.trackId), it.start + shift, it.dur) });
  }
  const block = pasted.filter((it) => it.trackId === mainId).sort(byStart);
  if (mainId !== undefined && block.length) {
    const order = orderOn(items, mainId);
    order.splice(nearestIndex(items, order, block[0].start), 0, ...block.map((it) => it.id));
    items = packMain([...items, ...block], order);
  }
  return { project: { ...p, items, nextId }, newIds: pasted.map((it) => it.id) };
}

/**
 * Constant speed for a media item: rounded to SPEED_STEP, within SPEED_MIN … SPEED_MAX. srcIn and
 * the source length stay; dur = round(srcLen × fps / speed) (≥ MIN_ITEM_FRAMES, inside the source
 * window). Main track: later items ripple. Free track: later items on it are pushed right just
 * enough to avoid an overlap.
 */
export function setSpeed(p: Project, ctx: Ctx, id: string, speed: number): Project {
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  if (!it || it.kind !== "media" || !track || track.locked || !Number.isFinite(speed)) return p;
  const src = sourceOf(ctx, it.clipId);
  const s = clampSpeed(speed);
  // A constant speed replaces a ramp (even the same number then changes the item).
  if (!src || (s === it.speed && !it.ramp)) return p;
  // From the stored source length, never from the rounded dur: 1× → 3× → 1× gives back the same dur.
  const srcLen = isNum(it.srcLen) && it.srcLen > 0 ? it.srcLen : srcLenAt(it, it.srcIn, it.dur, srcRate(p));
  const dur = mediaDur(src, srcRate(p), it.srcIn, srcLen, s);
  if (dur < MIN_ITEM_FRAMES) return p;
  return retime(p, it, track, { ...withField(it, "ramp", undefined), speed: s, dur, srcLen });
}

/**
 * Puts a re-timed media item (new speed or ramp, same srcIn and srcLen) in place: its keys move with
 * the content (each key's source second keeps its key, docs/05 §9.1); main track: later items ripple;
 * free track: later items on it are pushed right just enough to avoid an overlap.
 */
export function retime(p: Project, it: MediaItem, track: Track, next: MediaItem): Project {
  const rate = srcRate(p);
  let moved: MediaItem = next;
  if (it.kf) {
    const oldMap = speedMap(it, rate);
    const newMap = speedMap(next, rate);
    const o0 = oldMap.F(it.srcIn);
    const n0 = newMap.F(next.srcIn);
    moved = withKf(moved, remapKf(it.kf, (a) => (newMap.F(oldMap.inv(o0 + a / rate)) - n0) * rate));
  }
  const dur = moved.dur;
  const items = replace(p.items, moved);
  if (track.main) return repackMain({ ...p, items });
  const pushed = new Map<string, number>();
  let cursor = it.start + dur;
  for (const later of onTrack(items, track.id).filter((x) => x.start > it.start)) {
    const start = Math.max(later.start, cursor);
    pushed.set(later.id, start);
    cursor = start + later.dur;
  }
  return { ...p, items: items.map((x) => patch(x, { start: pushed.get(x.id) ?? x.start })) };
}

/** What setItemProps may change. Keys that do not fit the item's kind are ignored. */
export interface ItemPatch {
  /** Media / audio: 0 … VOLUME_MAX. */
  volume?: number;
  /** Media / audio. */
  muted?: boolean;
  /** Text: at most TEXT_MAX_CHARS characters. */
  text?: string;
  /** Text: merged into the item's style (see mergeStyle). */
  style?: Partial<TextStyle>;
  /** Text: centre of the box, 0 … 1. */
  x?: number;
  y?: number;
}

/** Sets item properties (clamped; unknown keys and wrong types ignored). Locked track → no change. */
export function setItemProps(p: Project, id: string, props: ItemPatch): Project {
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  if (!it || !track || track.locked || !isRecord(props)) return p;
  if (it.kind === "text") {
    const ch: Partial<TextItem> = {};
    if (typeof props.text === "string") ch.text = clipText(props.text);
    if (props.style !== undefined) ch.style = mergeStyle(it.style, props.style);
    if (isNum(props.x)) ch.x = clamp(props.x, 0, 1);
    if (isNum(props.y)) ch.y = clamp(props.y, 0, 1);
    return commit(p, replace(p.items, patch(it, ch)));
  }
  if (!isClip(it)) return p;
  const ch: Partial<MediaItem | AudioItem> = {};
  if (isNum(props.volume)) ch.volume = clamp(props.volume, 0, VOLUME_MAX);
  if (typeof props.muted === "boolean") ch.muted = props.muted;
  return commit(p, replace(p.items, patch<MediaItem | AudioItem>(it, ch)));
}

/**
 * "Detach sound": mutes a media item and puts its game sound (speed 1, same start / dur / srcIn /
 * volume) on the first unlocked, visible audio track where that span is free, or on a new audio
 * track (a hidden track is not heard). The sound's length is cut to the source window if a slowed
 * clip runs past it. A muted item has no sound to detach (it was detached or muted already): no change.
 */
export function detachSound(p: Project, ctx: Ctx, id: string): { project: Project; newId: string | null } {
  const none = { project: p, newId: null };
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  if (!it || it.kind !== "media" || it.muted || !track || track.locked) return none;
  const src = sourceOf(ctx, it.clipId);
  if (!src) return none;
  const dur = Math.min(it.dur, Math.floor((src.max - it.srcIn) * srcRate(p) + FRAME_EPS));
  if (dur < MIN_ITEM_FRAMES) return none;
  const muted: Project = { ...p, items: replace(p.items, patch(it, { muted: true })) };
  const free = [...p.tracks].sort(compareTracks).find((t) => canPlace(t, "audio") && isFree(p.items, t.id, it.start, dur));
  const { project: q, id: trackId } = free ? { project: muted, id: free.id } : addTrack(muted, "audio");
  const newId = `i${q.nextId}`;
  const sound: AudioItem = {
    id: newId,
    kind: "audio",
    trackId,
    start: it.start,
    dur,
    clipId: it.clipId,
    ...(it.origin ? { origin: it.origin } : {}),
    srcIn: it.srcIn,
    speed: 1,
    volume: it.volume,
    muted: false,
  };
  return { project: { ...q, items: [...q.items, sound], nextId: q.nextId + 1 }, newId };
}

/**
 * Adds a text item (TEXT_DEFAULT_S long, centre at TEXT_DEFAULT_X / _Y) at `frame` on the first
 * unlocked, visible text track where it fits, else on a new text track (a hidden track is not drawn).
 */
export function addText(
  p: Project,
  frame: number,
  text: string,
  style: TextStyle = DEFAULT_TEXT_STYLE,
): { project: Project; id: string } {
  const start = Number.isFinite(frame) ? Math.max(0, Math.round(frame)) : 0;
  const dur = Math.max(MIN_ITEM_FRAMES, secToFrames(TEXT_DEFAULT_S, srcRate(p)));
  const free = [...p.tracks].sort(compareTracks).find((t) => canPlace(t, "text") && isFree(p.items, t.id, start, dur));
  const { project: q, id: trackId } = free ? { project: p, id: free.id } : addTrack(p, "text");
  const id = `i${q.nextId}`;
  const item: TextItem = {
    id,
    kind: "text",
    trackId,
    start,
    dur,
    text: clipText(String(text)),
    style: { ...mergeStyle(DEFAULT_TEXT_STYLE, style) },
    x: TEXT_DEFAULT_X,
    y: TEXT_DEFAULT_Y,
    animIn: null,
    animOut: null,
    wordAt: null,
    at916: null,
  };
  return { project: { ...q, items: [...q.items, item], nextId: q.nextId + 1 }, id };
}

/** Adds an empty track of `kind`, numbered after the highest of its kind, at the end of its group. */
export function addTrack(p: Project, kind: TrackKind): { project: Project; id: string } {
  const n = p.tracks.filter((t) => t.kind === kind).reduce((m, t) => Math.max(m, t.n), 0) + 1;
  const id = `t${p.nextId}`;
  const track: Track = { id, kind, n, main: false, hidden: false, locked: false };
  return { project: { ...p, tracks: [...p.tracks, track].sort(compareTracks), nextId: p.nextId + 1 }, id };
}

/** Removes a track that is empty, not the main track, not locked and not the last of its kind (an fx track may be the last). */
export function removeTrack(p: Project, trackId: string): Project {
  const t = trackById(p, trackId);
  if (!t || t.main || t.locked || p.items.some((it) => it.trackId === trackId)) return p;
  // The fx track may go when empty; media, audio and text keep at least one track each.
  if (t.kind !== "fx" && p.tracks.filter((x) => x.kind === t.kind).length < 2) return p;
  return { ...p, tracks: p.tracks.filter((x) => x.id !== trackId) };
}

/** Hides / shows or locks / unlocks a track. */
export function setTrackFlag(p: Project, trackId: string, flag: "hidden" | "locked", value: boolean): Project {
  const t = trackById(p, trackId);
  if (!t || t[flag] === value) return p;
  const next: Track = flag === "hidden" ? { ...t, hidden: value } : { ...t, locked: value };
  return { ...p, tracks: p.tracks.map((x) => (x.id === trackId ? next : x)) };
}

/** Switches the frame between 16:9 and 9:16. */
export function setAspect(p: Project, aspect: Aspect): Project {
  return aspect === p.aspect || (aspect !== "16x9" && aspect !== "9x16") ? p : { ...p, aspect };
}
