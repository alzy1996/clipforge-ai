/**
 * Building a project from a scan (docs/05 §7.3) and checking one loaded from disk (§7.4; project v2:
 * §8.2). Pure: no engine calls; the caller passes clips.list rows and the VOD duration.
 */
import type { ClipRow, VodRow } from "../../engine/types";
import { clipIn, clipOut, isKept } from "../../review/why";
import {
  TEXT_DEFAULT_X,
  TEXT_DEFAULT_Y,
  clampSpeed,
  clipText,
  compareTracks,
  fitSource,
  mediaDur,
  mergeStyle,
  repackMain,
  roundSec,
  sourceOf,
  srcLenOf,
} from "./ops";
import { srcLenAt } from "./timeMap";
import { animAllowed, transitionKind } from "./catalog";
import { effectKind, stickerDef } from "./catalogT4";
import { settleKf } from "./keys";
import { normColor, normCrop, normParams, normRamp, normTf, RADIUS_MAX } from "./visual";
import { normCounts, withField } from "./ops";
import { fpsOf, secToFrames } from "./time";
import { settle } from "./transitions";
import { upgradeProject } from "./upgrade";
import { settleAudio } from "./audio";
import {
  DEFAULT_TEXT_STYLE,
  MIN_ITEM_FRAMES,
  TF_LIMITS,
  hosts,
  type ItemKind,
  PROJECT_VERSION,
  SOURCE_PAD_S,
  VOLUME_MAX,
  type ClipKind,
  type Ctx,
  type MontageInfo,
  type Item,
  type MediaItem,
  type AudioItem,
  type VolPoint,
  type Placement,
  type Project,
  type Rate,
  type SourceInfo,
  type TextAnim,
  type Track,
  type TrackKind,
  type VodInfo,
  type Transition,
} from "./types";

const KINDS: readonly TrackKind[] = ["media", "audio", "text", "fx"];
const HEX_COLOR = /^#[0-9A-F]{6}$/i;
const ID_NUMBER = /^[itx](\d+)$/;
/** Highest id number (and track number) a project from disk may use; nextId stays at most this. */
const ID_MAX = 1_000_000_000;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A clip's file-like name, as in the reference: "Funny_01", "Skill_02", "Mark_03" ("Funny" without a rank). */
export function sourceName(kind: ClipKind, rank: number | null): string {
  const word = kind.charAt(0).toUpperCase() + kind.slice(1);
  return rank === null ? word : `${word}_${String(rank).padStart(2, "0")}`;
}

/**
 * The recording behind a scan as the model reads it (Ctx.vod): picture size, exact rate, length.
 * Missing size or rate fall back to 1920×1080 at 30/1; null when vod.list does not have it.
 */
export function vodInfoOf(vod: VodRow | null | undefined): VodInfo | undefined {
  if (!vod) return undefined;
  return {
    w: vod.width ?? 1920,
    h: vod.height ?? 1080,
    rateNum: vod.fps_num ?? 30,
    rateDen: vod.fps_den ?? 1,
    duration: vod.duration_s,
    isVfr: vod.is_vfr === 1,
    hasMic: vod.mic_track !== null && vod.mic_track !== undefined,
  };
}

/**
 * What the model knows about every scanned clip: its final span (user trims first) and the
 * window its proxy holds, [in − SOURCE_PAD_S, out + SOURCE_PAD_S] within [0, vod duration].
 */
export function buildSources(clips: readonly ClipRow[], vodDurationS: number): Record<string, SourceInfo> {
  const end = isNum(vodDurationS) && vodDurationS > 0 ? vodDurationS : Infinity;
  const out: Record<string, SourceInfo> = {};
  for (const c of clips) {
    const inS = clipIn(c);
    const outS = clipOut(c);
    out[c.id] = {
      clipId: c.id,
      name: sourceName(c.kind, c.rank),
      kind: "clip",
      clipKind: c.kind,
      rank: c.rank,
      inS,
      outS,
      min: Math.max(0, inS - SOURCE_PAD_S),
      max: Math.min(end, outS + SOURCE_PAD_S),
    };
  }
  return out;
}

/** Rank order: rank 1 first, unranked last, then by time in the VOD, then by id. */
function byRank(a: ClipRow, b: ClipRow): number {
  const ra = a.rank ?? Infinity;
  const rb = b.rank ?? Infinity;
  if (ra !== rb) return ra < rb ? -1 : 1;
  return clipIn(a) - clipIn(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Input of buildProject. */
export interface BuildInput {
  jobId: string;
  vodId: string;
  /** Timeline rate (fpsOf the recording). */
  fps: number;
  /** The recording's exact rate (time.ts rateOf); {fps, 1} when missing or not rounding to fps. */
  rate?: Rate;
  /** clips.list rows of the scan. */
  clips: readonly ClipRow[];
  sources: Record<string, SourceInfo>;
}

/**
 * The first-open project (docs/05 §7.3): MEDIA 1 (main), AUDIO 1, TEXT 1; the kept / exported
 * clips in rank order packed on MEDIA 1 at their full final span, speed 1, volume 1.
 */
export function buildProject({ jobId, vodId, fps, rate: wanted, clips, sources }: BuildInput): Project {
  const rate = rateFor(wanted, fps);
  const r = rate.num / rate.den;
  const tracks: Track[] = [
    { id: "t1", kind: "media", n: 1, main: true, hidden: false, locked: false },
    { id: "t2", kind: "audio", n: 1, main: false, hidden: false, locked: false },
    { id: "t3", kind: "text", n: 1, main: false, hidden: false, locked: false },
  ];
  const ctx: Ctx = { sources };
  let nextId = tracks.length + 1;
  let start = 0;
  const items: Item[] = [];
  for (const c of clips.filter(isKept).sort(byRank)) {
    const src = sourceOf(ctx, c.id);
    const span = src && fitSource(src, r, 1, src.inS, secToFrames(src.outS - src.inS, r));
    if (!span) continue;
    const item: MediaItem = {
      id: `i${nextId++}`,
      kind: "media",
      trackId: "t1",
      start,
      dur: span.dur,
      clipId: c.id,
      srcIn: span.srcIn,
      srcLen: srcLenOf(span.dur, r, 1),
      speed: 1,
      volume: 1,
      muted: false,
    };
    items.push(item);
    start += span.dur;
  }
  return { v: PROJECT_VERSION, jobId, vodId, fps, rate, aspect: "16x9", tracks, items, transitions: [], fadeIn: null, fadeOut: null, nextId };
}

/** `rate` when it is whole positive numbers that round to `fps`, else {fps, 1}. */
function rateFor(rate: unknown, fps: number): Rate {
  if (isRecord(rate)) {
    const { num, den } = rate;
    if (typeof num === "number" && typeof den === "number" && Number.isSafeInteger(num) && Number.isSafeInteger(den) && num > 0 && den > 0 && Math.round(num / den) === fps) {
      return { num, den };
    }
  }
  return { num: fps, den: 1 };
}

/**
 * Whether an id from disk can stay: "i<n>" / "t<n>" ids need n below ID_MAX (the app counts up by
 * one per change, so a bigger n is damage, and n + 1 must stay an exact integer). Other ids are kept.
 */
function idOk(id: string): boolean {
  const m = ID_NUMBER.exec(id);
  return !m || Number(m[1]) < ID_MAX;
}

/** One track from disk, or null when any field is missing or wrong. */
function readTrack(raw: unknown): Track | null {
  if (!isRecord(raw)) return null;
  const { id, kind, n, main, hidden, locked } = raw;
  if (typeof id !== "string" || !id || !idOk(id) || !KINDS.includes(kind as TrackKind)) return null;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n >= ID_MAX) return null;
  if (typeof main !== "boolean" || typeof hidden !== "boolean" || typeof locked !== "boolean") return null;
  // An unknown role is dropped (the track stays a plain one).
  return { id, kind: kind as TrackKind, n, main, hidden, locked, ...(raw.role === "captions" && kind === "text" ? { role: "captions" as const } : {}) };
}

/**
 * One item from disk, clamped into legal ranges, or null when it cannot be kept (bad shape, kind
 * not matching its track, unknown track or clip, a position that is not a number).
 */
function readItem(raw: unknown, tracks: Map<string, Track>, ctx: Ctx, fps: number): Item | null {
  // `fps` here is the exact source rate (frames ↔ source seconds).
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || !idOk(raw.id) || typeof raw.trackId !== "string") return null;
  const track = tracks.get(raw.trackId);
  if (!track || typeof raw.kind !== "string" || !hosts(track.kind, raw.kind as ItemKind) || !isNum(raw.start) || !isNum(raw.dur)) return null;
  const base = {
    id: raw.id,
    trackId: track.id,
    start: Math.max(0, Math.round(raw.start)),
    dur: Math.max(MIN_ITEM_FRAMES, Math.round(raw.dur)),
  };
  const v3 = (it: Item): Item => readV3(it, raw);
  if (raw.kind === "sticker") {
    const def = stickerDef(raw.shape);
    if (!def) return null;
    const color = typeof raw.color === "string" && HEX_COLOR.test(raw.color) ? raw.color.toUpperCase() : def.color;
    return v3({ ...base, kind: "sticker", shape: def.id, color });
  }
  if (raw.kind === "effect") {
    const def = effectKind(raw.fx);
    if (!def) return null;
    const amount = isNum(raw.amount) ? clamp(raw.amount, 0, 1) : def.default_amount;
    return v3({ ...base, kind: "effect", fx: def.id, amount, params: { ...normParams(def.id, raw.params) } });
  }
  const origin = readOrigin(raw.origin, raw.kind);
  if (raw.kind === "still") {
    if (typeof raw.clipId !== "string" || !isNum(raw.srcAt)) return null;
    const src = sourceOf(ctx, raw.clipId);
    // A missing imported file is kept as it was (docs/05 §9.2: a red block, never dropped).
    if (!src && origin) return v3({ ...base, kind: "still", clipId: raw.clipId, srcAt: roundSec(Math.max(0, raw.srcAt)), origin: "file" });
    if (!src) return null;
    return v3({ ...base, kind: "still", clipId: raw.clipId, srcAt: roundSec(clamp(raw.srcAt, src.min, src.max)), ...(origin ? { origin: "file" as const } : {}) });
  }
  if (raw.kind === "text") {
    if (typeof raw.text !== "string") return null;
    return v3({
      ...base,
      kind: "text",
      text: clipText(raw.text),
      style: { ...mergeStyle(DEFAULT_TEXT_STYLE, raw.style) },
      x: isNum(raw.x) ? clamp(raw.x, 0, 1) : TEXT_DEFAULT_X,
      y: isNum(raw.y) ? clamp(raw.y, 0, 1) : TEXT_DEFAULT_Y,
      animIn: readAnim(raw.animIn, "in"),
      animOut: readAnim(raw.animOut, "out"),
      wordAt: Array.isArray(raw.wordAt) && raw.wordAt.every(isNum) ? (raw.wordAt as number[]).map((v) => Math.round(v)) : null,
      at916: readPlacement(raw.at916),
    });
  }
  if (typeof raw.clipId !== "string" || !isNum(raw.srcIn)) return null;
  const src = sourceOf(ctx, raw.clipId);
  const speed = raw.kind === "media" && isNum(raw.speed) ? clampSpeed(raw.speed) : 1;
  // A broken ramp is dropped (the item plays at its constant speed).
  const ramp = raw.kind === "media" ? normRamp(raw.ramp) : undefined;
  // A missing imported file or SFX keeps the span it had (its window is unknown); a clip must fit its window.
  const span = src ? fitSource(src, fps, speed, raw.srcIn, base.dur, ramp) : origin ? { srcIn: roundSec(Math.max(0, raw.srcIn)), dur: base.dur } : null;
  if (!span) return null;
  const clip = {
    ...base,
    dur: span.dur,
    clipId: raw.clipId,
    srcIn: span.srcIn,
    speed,
    volume: isNum(raw.volume) ? clamp(raw.volume, 0, VOLUME_MAX) : 1,
    muted: raw.muted === true,
  };
  if (raw.kind !== "media") {
    const audio: AudioItem = {
      ...clip,
      kind: "audio",
      ...(origin ? { origin } : {}),
      ...(isNum(raw.fadeIn) ? { fadeIn: raw.fadeIn } : {}),
      ...(isNum(raw.fadeOut) ? { fadeOut: raw.fadeOut } : {}),
      ...(Array.isArray(raw.vol) ? { vol: raw.vol as VolPoint[] } : {}),
      ...(raw.duck === true ? { duck: true } : {}),
    };
    // Fades fitted, the volume line normalised (a broken one dropped), duck only when true.
    const settled = settleAudio(audio);
    return settled.vol ? { ...settled, vol: settled.vol.map((v) => ({ at: v.at, gainDb: v.gainDb })) } : settled;
  }
  if (!src) {
    // A missing imported video: its source length is what it shows.
    const saved = isNum(raw.srcLen) && raw.srcLen > 0 ? roundSec(raw.srcLen) : srcLenAt({ speed, ramp }, span.srcIn, span.dur, fps);
    return v3({ ...clip, kind: "media", origin: "file", srcLen: saved, ...(ramp ? { ramp } : {}) });
  }
  // The saved source length stays when it still gives this dur; else (missing in a project saved
  // before it existed, or out of step) it is what the item shows.
  const saved = isNum(raw.srcLen) && raw.srcLen > 0 ? roundSec(raw.srcLen) : null;
  const timed = { speed, ramp };
  const srcLen = saved !== null && mediaDur(src, fps, span.srcIn, saved, speed, ramp) === span.dur ? saved : srcLenAt(timed, span.srcIn, span.dur, fps);
  // dur follows the source length exactly (a ramp's integral may round one frame off what was saved).
  const dur = ramp ? mediaDur(src, fps, span.srcIn, srcLen, speed, ramp) : span.dur;
  const media: MediaItem = { ...clip, dur, kind: "media", srcLen, ...(ramp ? { ramp } : {}), ...(origin ? { origin: "file" as const } : {}) };
  return v3(media);
}

/**
 * The v3 fields of an item from disk (docs/05 §9.1), each made legal or left out: tf (media, still,
 * sticker), crop / colour / corner radius (media, still), keys (props of the kind), text scale /
 * rotation / opacity, kill-badge counts. A broken field is dropped alone; the item stays.
 */
function readV3(it: Item, raw: Record<string, unknown>): Item {
  let out: Item = it;
  const set = (key: string, value: unknown) => {
    if (value !== undefined) out = withField(out, key, value);
  };
  if (it.kind === "media" || it.kind === "still" || it.kind === "sticker") set("tf", normTf(raw.tf) && { ...normTf(raw.tf) });
  if (it.kind === "media" || it.kind === "still") {
    const crop = normCrop(raw.crop);
    set("crop", crop && { ...crop });
    const color = normColor(raw.color);
    set("color", color && { ...color });
    if (isNum(raw.radius) && raw.radius > 0) set("radius", clamp(raw.radius, 0, RADIUS_MAX));
  }
  if (it.kind === "text") {
    for (const k of ["scale", "rotation", "opacity"] as const) if (isNum(raw[k])) set(k, clamp(raw[k] as number, ...TF_LIMITS[k]));
  }
  if (it.kind === "sticker" && it.shape === "killBadge") {
    const counts = normCounts(raw.counts);
    set("counts", counts && counts.map((c) => ({ ...c })));
  }
  if (it.kind !== "audio") {
    const kf = settleKf(raw.kf, it.kind, it.dur);
    set("kf", kf && JSON.parse(JSON.stringify(kf)));
  }
  return out;
}

/** A saved item's origin (v4): "file" (media, still, audio) or "sfx" (audio only); anything else = a scanned clip. */
function readOrigin(raw: unknown, kind: unknown): "file" | "sfx" | undefined {
  if (raw === "file" && (kind === "media" || kind === "still" || kind === "audio")) return "file";
  if (raw === "sfx" && kind === "audio") return "sfx";
  return undefined;
}

/** A saved text animation, or null (missing, an unknown kind or one not allowed on that side: only that field resets). */
function readAnim(raw: unknown, side: "in" | "out"): TextAnim | null {
  if (!isRecord(raw) || !animAllowed(raw.kind, side) || !isNum(raw.dur)) return null;
  return { kind: raw.kind as string, dur: Math.max(1, Math.round(raw.dur)) };
}

/** A saved 9:16 placement, clamped, or null. */
function readPlacement(raw: unknown): Placement | null {
  if (!isRecord(raw) || !isNum(raw.x) || !isNum(raw.y) || !isNum(raw.size)) return null;
  return { x: clamp(raw.x, 0, 1), y: clamp(raw.y, 0, 1), size: { ...mergeStyle(DEFAULT_TEXT_STYLE, { size: raw.size }) }.size };
}

/** A saved transition (owner kept as written; settle drops one whose owner is not a MEDIA 1 cut), or null. */
function readTransition(raw: unknown): Transition | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !/^x\d+$/.test(raw.id) || !idOk(raw.id)) return null;
  if (typeof raw.a !== "string" || !transitionKind(raw.kind) || !isNum(raw.dur)) return null;
  return { id: raw.id, a: raw.a, kind: raw.kind as string, dur: Math.round(raw.dur), ...(raw.manual === true ? { manual: true as const } : {}) };
}

/** A saved edge fade: a number of frames or null. */
function readFade(raw: unknown): number | null {
  return isNum(raw) ? Math.round(raw) : null;
}

/** Pushes items on each free track right until none overlaps the one before it. */
function separate(items: Item[], tracks: Track[]): Item[] {
  const starts = new Map<string, number>();
  for (const t of tracks) {
    if (t.main) continue;
    let cursor = 0;
    for (const it of items.filter((x) => x.trackId === t.id).sort((a, b) => a.start - b.start)) {
      const start = Math.max(it.start, cursor);
      starts.set(it.id, start);
      cursor = start + it.dur;
    }
  }
  return items.map((it) => {
    const start = starts.get(it.id);
    return start === undefined || start === it.start ? it : { ...it, start };
  });
}

/** A saved v5 `montage` record, or undefined when absent or broken (only that field is dropped). */
function readMontage(raw: unknown): MontageInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const { pace, length, music, songEnd } = raw;
  if ((pace !== "calm" && pace !== "fast") || (length !== "all" && length !== "fit")) return undefined;
  if (music !== null && (typeof music !== "string" || !music)) return undefined;
  if (songEnd !== null && !(isNum(songEnd) && Number.isInteger(songEnd) && songEnd >= 0)) return undefined;
  return { pace, length, music, songEnd };
}

function validate(x: unknown, ctx: Ctx): Project | null {
  if (!isRecord(x) || x.v !== PROJECT_VERSION) return null;
  const { jobId, vodId, fps: rawFps, aspect } = x;
  if (typeof jobId !== "string" || !jobId || typeof vodId !== "string") return null;
  if (!isNum(rawFps) || rawFps <= 0 || (aspect !== "16x9" && aspect !== "9x16")) return null;
  if (!Array.isArray(x.tracks) || !Array.isArray(x.items)) return null;

  const tracks: Track[] = [];
  for (const raw of x.tracks) {
    const t = readTrack(raw);
    if (!t) return null;
    tracks.push(t);
  }
  const ids = new Set(tracks.map((t) => t.id));
  const names = new Set(tracks.map((t) => `${t.kind}:${t.n}`));
  const mains = tracks.filter((t) => t.main);
  if (ids.size !== tracks.length || names.size !== tracks.length) return null;
  if (mains.length !== 1 || mains[0].kind !== "media") return null;
  tracks.sort(compareTracks);

  const fps = fpsOf(rawFps, 1);
  const rate = rateFor(x.rate, fps);
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  let items: Item[] = [];
  for (const raw of x.items) {
    const it = readItem(raw, byId, ctx, rate.num / rate.den);
    if (!it || seen.has(it.id) || ids.has(it.id)) continue;
    seen.add(it.id);
    items.push(it);
  }
  items = separate(items, tracks);

  // Transitions: unknown kinds and bad shapes are dropped here; settle drops one whose owner is not a
  // MEDIA 1 cut (or whose cut is taken) and clamps the rest.
  const transitions: Transition[] = [];
  for (const raw of Array.isArray(x.transitions) ? x.transitions : []) {
    const t = readTransition(raw);
    if (!t || seen.has(t.id) || ids.has(t.id)) continue;
    seen.add(t.id);
    transitions.push(t);
  }

  const used = [...ids, ...seen].map((id) => Number(ID_NUMBER.exec(id)?.[1] ?? 0));
  // A saved nextId past ID_MAX is damage: the ids in use (all below ID_MAX) decide instead.
  const savedNext = isNum(x.nextId) && x.nextId <= ID_MAX ? Math.floor(x.nextId) : 1;
  const nextId = Math.max(1, savedNext, ...used.map((n) => n + 1));
  const project = repackMain({
    v: PROJECT_VERSION,
    jobId,
    vodId,
    fps,
    rate,
    aspect,
    tracks,
    items,
    transitions,
    fadeIn: readFade(x.fadeIn),
    fadeOut: readFade(x.fadeOut),
    nextId,
    ...(x.fit9x16 === "crop" || x.fit9x16 === "blurFit" ? { fit9x16: x.fit9x16 } : {}),
  });
  const montage = readMontage(x.montage);
  return settle(montage ? { ...project, montage } : project, ctx).project;
}

/**
 * Checks a project loaded from disk and makes it legal, or returns null when its shape is wrong. It is
 * first brought to the current version (upgrade.ts; a newer version → null). Then null for: no jobId,
 * fps ≤ 0, unknown aspect, tracks with a bad field, a repeated id or
 * number, or not exactly one main media track. Items that cannot be kept (bad shape, wrong kind
 * for their track, unknown track or clip, an "i<n>" id with n of ID_MAX or more) are dropped;
 * numbers are clamped into legal ranges (source window, speed, volume, style, x / y); a media item's
 * srcLen is kept when it still gives its dur, else set from it (projects saved before srcLen
 * existed); overlaps on free tracks are pushed apart; the main track is repacked; nextId is moved
 * past every id in use and stays at most ID_MAX. A track with an id or number of ID_MAX or more
 * makes the shape wrong. Project v2: `rate` kept when it rounds to fps (else {fps, 1}); a text's
 * animation of an unknown kind, a broken wordAt or 9:16 placement resets only that field; a
 * transition with a bad shape or unknown kind is dropped; then transitions.ts `settle` (re-homes,
 * clamps, drops what no longer fits) runs. Never throws.
 */
export function validateProject(x: unknown, ctx: Ctx): Project | null {
  try {
    const up = upgradeProject(x, ctx);
    return up === null ? null : validate(up, ctx);
  } catch {
    return null;
  }
}
