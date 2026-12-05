/**
 * T5 audio model (docs/05 §9.2): the pure gain of every sound, the duck envelope, audio-item fields
 * (fades, volume line, duck) and the operations that add and edit sounds. No React, no engine calls.
 *
 * `gainAt(p, ctx, item, f)` = volume × volume line × fades × duck × transition crossfade, at timeline
 * frame f (fractional while playing). Every renderer copies it: the preview's GainNodes (per rAF) and
 * the export mixer (per sample, ±0.05 dB). Pieces:
 * - volume: the item's linear `volume` (0 … VOLUME_MAX);
 * - volume line: `vol` points (dB, linear in dB between them, held before the first and after the last);
 * - fades: the item's own `fadeIn` / `fadeOut` (audio items), equal power like the plan's transition
 *   fades: sin(q·π/2) in, cos(q·π/2) out;
 * - duck: when `duck` is on, `duckEnvelope` (−12 dB under speech, attack 0.15 s, release 0.4 s, catalog
 *   `duck`), linear in dB between its breakpoints;
 * - transition crossfade: a MEDIA 1 item's sound under a transition (not Flash) or an edge fade, as
 *   plan.ts audioSpans does it (a fades out over the window, b fades in; the sound runs on into the
 *   window past its own cut).
 * Muted items and items on hidden tracks have gain 0; outside the item's audible range, 0.
 */
import { CATALOG, secFrames, transitionKind } from "./catalog";
import { addTrack, compareTracks, insertClip, itemById, itemEnd, mainTrack, sourceOf, trackById } from "./ops";
import { srcRate } from "./time";
import { isVarispeed } from "./timeMap";
import { edgeWindows, mainOrder, transitionWindow } from "./transitions";
import {
  MIN_ITEM_FRAMES,
  VOLUME_MAX,
  VOL_DB_MAX,
  VOL_DB_MIN,
  VOL_POINTS_MAX,
  type AssetInfo,
  type AudioItem,
  type Ctx,
  type Item,
  type Project,
  type SourceInfo,
  type StillItem,
  type VolPoint,
} from "./types";

// ---------------------------------------------------------------------------------------- catalog

interface AudioCatalog {
  import: { image_default_s: number };
  music: { bedLu: number; gain_min_db: number; gain_max_db: number };
  duck: { db: number; attack_s: number; release_s: number };
  volume_line: { points_max: number; db_min: number; db_max: number };
  sfx: { relLu: number; rate: number; peak_dbfs: number; variants: number; kinds: { id: string; dur_s: number }[] };
}
const CAT = CATALOG as unknown as AudioCatalog;

/** Default music level (catalog `music`): bedLu LU under the game sound, clamped. */
export const MUSIC = CAT.music;
/** Duck depth (dB, negative) and times (s). */
export const DUCK = CAT.duck;
/** The SFX kinds (catalog `sfx.kinds`), 3 variants each. */
export const SFX_KINDS: readonly { id: string; dur_s: number }[] = CAT.sfx.kinds;
export const SFX_VARIANTS = CAT.sfx.variants;
/** An imported image's still length, seconds. */
export const IMAGE_DEFAULT_S = CAT.import.image_default_s;

/** The SFX id of a kind and variant: "whoosh_1" … "boom_3". */
export const sfxId = (kind: string, variant: number) => `${kind}_${variant}`;

/**
 * Every SFX the catalog defines, as AssetInfo rows (lufs unknown until sfx.list answers): the model can
 * place SFX before the engine's list arrives; sfx.list rows replace these by id.
 */
export function catalogSfx(): AssetInfo[] {
  const out: AssetInfo[] = [];
  for (const k of SFX_KINDS) {
    for (let v = 1; v <= SFX_VARIANTS; v++) {
      out.push({ id: sfxId(k.id, v), kind: "sfx", media: "audio", name: sfxId(k.id, v), duration: k.dur_s, lufs: null, missing: false, sfxKind: k.id, variant: v });
    }
  }
  return out;
}

/** The SourceInfo of an imported file or SFX: its whole length is its window. */
export function assetSource(a: AssetInfo): SourceInfo {
  const len = a.media === "image" || !(a.duration > 0) ? 0 : a.duration;
  return {
    clipId: a.id,
    name: a.name,
    kind: a.kind,
    rank: null,
    inS: 0,
    outS: len,
    min: 0,
    max: len,
    media: a.media,
    lufs: a.lufs,
    ...(a.missing ? { missing: true } : {}),
  };
}

/** Sources for assets by id (asset.list + sfx.list rows). */
export function assetSources(assets: readonly AssetInfo[]): Record<string, SourceInfo> {
  const out: Record<string, SourceInfo> = {};
  for (const a of assets) out[a.id] = assetSource(a);
  return out;
}

// ------------------------------------------------------------------------------------------ dB

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** dB → linear gain. */
export const dbToGain = (db: number) => Math.pow(10, db / 20);
/** Linear gain → dB (−Infinity for 0). */
export const gainToDb = (g: number) => 20 * Math.log10(g);

/**
 * The default level of an imported song relative to the game (docs/05 §9.2), dB:
 * clamp((L_game + bedLu) − L_music, −30, +6), with bedLu = −12. 0 when either loudness is unknown.
 */
export function defaultMusicDb(lGame: number | null | undefined, lMusic: number | null | undefined): number {
  if (!isNum(lGame) || !isNum(lMusic)) return 0;
  return clamp(lGame + MUSIC.bedLu - lMusic, MUSIC.gain_min_db, MUSIC.gain_max_db);
}

/** That level as an item volume (linear, ≤ VOLUME_MAX). */
export function defaultMusicVolume(lGame: number | null | undefined, lMusic: number | null | undefined): number {
  return clamp(r6(dbToGain(defaultMusicDb(lGame, lMusic))), 0, VOLUME_MAX);
}

/**
 * The default level of an added SFX relative to the game (catalog sfx.relLu, 0: at the game's level),
 * dB: clamp((L_game + relLu) − L_sfx, −30, +6). 0 (volume 1) when either loudness is unknown.
 */
export function defaultSfxDb(lGame: number | null | undefined, lSfx: number | null | undefined): number {
  if (!isNum(lGame) || !isNum(lSfx)) return 0;
  return clamp(lGame + CAT.sfx.relLu - lSfx, MUSIC.gain_min_db, MUSIC.gain_max_db);
}

/** That level as an item volume (linear, ≤ VOLUME_MAX). */
export function defaultSfxVolume(lGame: number | null | undefined, lSfx: number | null | undefined): number {
  return clamp(r6(dbToGain(defaultSfxDb(lGame, lSfx))), 0, VOLUME_MAX);
}

/** Whether a new sound is ducked by default: only when the recording has a separate mic track. */
export function duckDefault(ctx: Ctx): boolean {
  return ctx.vod?.hasMic === true;
}

// ------------------------------------------------------------------------------- item fields

/**
 * A volume line made legal: whole `at`, gain clamped to VOL_DB_MIN … VOL_DB_MAX, sorted, one point
 * per `at` (the last wins), at most VOL_POINTS_MAX (the latest go). Undefined when none is left (or
 * not a list). The same array when it was legal already.
 */
export function normVol(raw: unknown): VolPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byAt = new Map<number, number>();
  for (const v of raw) {
    if (!isRecord(v) || !isNum(v.at) || !isNum(v.gainDb)) continue;
    byAt.set(Math.round(v.at), clamp(v.gainDb, VOL_DB_MIN, VOL_DB_MAX));
  }
  const out = [...byAt]
    .sort((a, b) => a[0] - b[0])
    .slice(0, VOL_POINTS_MAX)
    .map(([at, gainDb]) => ({ at, gainDb }));
  if (!out.length) return undefined;
  const same = out.length === raw.length && out.every((c, i) => isRecord(raw[i]) && raw[i].at === c.at && raw[i].gainDb === c.gainDb && Object.keys(raw[i]).length === 2);
  return same ? (raw as VolPoint[]) : out;
}

/** The volume line's dB `local` frames from the item's start (0 when there is no line). */
export function volDbAt(vol: readonly VolPoint[] | undefined, local: number): number {
  if (!vol || !vol.length) return 0;
  if (local <= vol[0].at) return vol[0].gainDb;
  const last = vol[vol.length - 1];
  if (local >= last.at) return last.gainDb;
  let i = 1;
  while (vol[i].at < local) i++;
  const a = vol[i - 1];
  const b = vol[i];
  return a.gainDb + ((b.gainDb - a.gainDb) * (local - a.at)) / (b.at - a.at);
}

/** Whole fades that fit: each ≥ 0, fadeIn + fadeOut ≤ dur (shared in proportion when they do not). */
export function fitFades(fadeIn: number, fadeOut: number, dur: number): { fadeIn: number; fadeOut: number } {
  let fi = isNum(fadeIn) ? Math.max(0, Math.round(fadeIn)) : 0;
  let fo = isNum(fadeOut) ? Math.max(0, Math.round(fadeOut)) : 0;
  if (fi + fo > dur) {
    const k = dur / (fi + fo);
    fi = Math.floor(fi * k);
    fo = Math.min(Math.floor(fo * k + 1e-9), dur - fi);
  }
  return { fadeIn: fi, fadeOut: fo };
}

/** `it` with an optional field set, or removed when undefined (same object when nothing changes). */
function withOpt<T extends object>(it: T, key: string, value: unknown): T {
  const rec = it as unknown as Record<string, unknown>;
  if (value === undefined) {
    if (!(key in rec)) return it;
    const out = { ...rec };
    delete out[key];
    return out as unknown as T;
  }
  return rec[key] === value ? it : ({ ...rec, [key]: value } as unknown as T);
}

/**
 * An audio item's v4 fields made legal (transitions.ts `settle`, through visual.ts settleItem): fades
 * whole and fitting (0 = absent), the volume line normalised (empty = absent), duck only when true,
 * origin "file" | "sfx" or absent, speed 1. The same object when it was legal.
 */
export function settleAudio(it: AudioItem): AudioItem {
  let out = it;
  if (out.speed !== 1) out = { ...out, speed: 1 };
  if ("origin" in out && out.origin !== "file" && out.origin !== "sfx") out = withOpt(out, "origin", undefined);
  if ("fadeIn" in out || "fadeOut" in out) {
    const f = fitFades(out.fadeIn ?? 0, out.fadeOut ?? 0, out.dur);
    out = withOpt(out, "fadeIn", f.fadeIn > 0 ? f.fadeIn : undefined);
    out = withOpt(out, "fadeOut", f.fadeOut > 0 ? f.fadeOut : undefined);
  }
  if ("vol" in out) out = withOpt(out, "vol", normVol(out.vol));
  if ("duck" in out && out.duck !== true) out = withOpt(out, "duck", undefined);
  return out;
}

/** Volume-line points moved for a start trim of `d` frames (the content moved d earlier); points before 0 are kept. */
export function shiftVol(vol: VolPoint[] | undefined, d: number): VolPoint[] | undefined {
  if (!vol || d === 0) return vol;
  return normVol(vol.map((v) => ({ at: v.at - d, gainDb: v.gainDb })));
}

/**
 * A volume line split at local frame `cut`: each part keeps its own points plus a boundary point with
 * the line's value at the cut (only when the other side had points, so a flat part stays flat).
 */
export function splitVol(vol: VolPoint[] | undefined, cut: number): { left: VolPoint[] | undefined; right: VolPoint[] | undefined } {
  if (!vol || !vol.length) return { left: vol, right: vol };
  const at = volDbAt(vol, cut);
  const before = vol.filter((v) => v.at < cut);
  const after = vol.filter((v) => v.at > cut);
  const on = vol.find((v) => v.at === cut);
  const left = [...before, ...(on || after.length ? [{ at: cut, gainDb: on?.gainDb ?? at }] : [])];
  const right = [...(on || before.length ? [{ at: 0, gainDb: on?.gainDb ?? at }] : []), ...after.map((v) => ({ at: v.at - cut, gainDb: v.gainDb }))];
  return { left: normVol(left), right: normVol(right) };
}

/** The two parts of an audio item split at local frame `cut` (fades: left keeps In, right keeps Out; the line splits). */
export function splitAudioFields(it: AudioItem, left: AudioItem, right: AudioItem, cut: number): { left: AudioItem; right: AudioItem } {
  const v = splitVol(it.vol, cut);
  let l = withOpt(withOpt(left, "fadeOut", undefined), "vol", v.left);
  let r = withOpt(withOpt(right, "fadeIn", undefined), "vol", v.right);
  l = settleAudio(l);
  r = settleAudio(r);
  return { left: l, right: r };
}

/** Audio fields re-timed from one frame rate to another (paste across scans): fades and line points keep their seconds. */
export function rescaleAudio(it: AudioItem, ratio: number): AudioItem {
  if (ratio === 1) return it;
  let out = it;
  if (out.fadeIn) out = { ...out, fadeIn: Math.round(out.fadeIn * ratio) };
  if (out.fadeOut) out = { ...out, fadeOut: Math.round(out.fadeOut * ratio) };
  if (out.vol) out = withOpt(out, "vol", normVol(out.vol.map((v) => ({ at: Math.round(v.at * ratio), gainDb: v.gainDb }))));
  return settleAudio(out);
}

// ------------------------------------------------------------------------------- missing sources

/** Whether an item shows or plays a source of its own (media, still, audio). */
const hasSource = (it: Item): it is Extract<Item, { clipId: string }> => it.kind === "media" || it.kind === "still" || it.kind === "audio";

/**
 * Whether an item's imported file or SFX is missing (drawn as a red block, silent and black in the
 * preview and export): it is not in ctx.sources, or the file is no longer on disk. Clips: false.
 */
export function isMissing(ctx: Ctx, it: Item): boolean {
  if (!hasSource(it) || !it.origin) return false;
  const s = sourceOf(ctx, it.clipId);
  return !s || s.missing === true;
}

/** Ids of every item whose source is missing (the timeline's red blocks). */
export function missingIds(p: Project, ctx: Ctx): string[] {
  return p.items.filter((it) => isMissing(ctx, it)).map((it) => it.id);
}

// ------------------------------------------------------------------------------- duck envelope

/** A breakpoint of an envelope: timeline frame (fractional), dB. Linear in dB between breakpoints. */
export interface DbPoint {
  f: number;
  db: number;
}

/** Whether an item's sound carries the voice (a scanned clip's mixed sound at speed 1, heard). */
function isVoice(p: Project, it: Item): boolean {
  if ((it.kind !== "media" && it.kind !== "audio") || it.origin) return false;
  if (it.muted || !(it.volume > 0)) return false;
  if (trackById(p, it.trackId)?.hidden) return false;
  // Off speed 1 the voice is muted (docs/05 §9 one sound rule).
  return it.kind === "audio" ? it.speed === 1 : !isVarispeed(it);
}

/**
 * Where the voice speaks on the timeline: ctx.speech (VOD seconds) seen through every heard clip
 * sound at speed 1, as merged [f0, f1) frame intervals (fractional), sorted.
 */
export function speechFrames(p: Project, ctx: Ctx): [number, number][] {
  const speech = ctx.speech ?? [];
  if (!speech.length) return [];
  const rate = srcRate(p);
  const raw: [number, number][] = [];
  for (const it of p.items) {
    if (!isVoice(p, it) || (it.kind !== "media" && it.kind !== "audio")) continue;
    const s0 = it.srcIn;
    const s1 = it.srcIn + it.dur / rate;
    for (const sp of speech) {
      const a = Math.max(s0, sp.t0);
      const b = Math.min(s1, sp.t1);
      if (b > a) raw.push([r6(it.start + (a - s0) * rate), r6(it.start + (b - s0) * rate)]);
    }
  }
  raw.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: [number, number][] = [];
  for (const [a, b] of raw) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * The duck envelope (docs/05 §9.2) from speech intervals [f0, f1) in frames: an attack / release
 * follower a(f) that rises at 1 / attack while the voice speaks (capped at 1) and falls at 1 / release
 * when it stops (floored at 0); dB = DUCK.db × a, linear between breakpoints. Starts and ends at 0 dB.
 */
export function duckFromSpeech(spans: readonly [number, number][], rate: number, duck = DUCK): DbPoint[] {
  const A = Math.max(1e-9, duck.attack_s * rate);
  const R = Math.max(1e-9, duck.release_s * rate);
  const pts: { f: number; a: number }[] = [];
  const push = (f: number, a: number) => {
    const last = pts[pts.length - 1];
    const fa = { f: r6(f), a: Math.min(1, Math.max(0, a)) };
    if (last && last.f === fa.f) last.a = fa.a;
    else pts.push(fa);
  };
  let t = -Infinity;
  let a = 0;
  for (const [s, e] of spans) {
    if (!(e > s)) continue;
    let as = 0;
    if (a > 0) {
      const tz = t + a * R;
      if (tz <= s) push(tz, 0);
      else as = a - (s - t) / R;
    }
    push(s, as);
    const top = s + (1 - as) * A;
    if (top < e) {
      push(top, 1);
      push(e, 1);
      a = 1;
    } else {
      a = as + (e - s) / A;
      push(e, a);
    }
    t = e;
  }
  if (a > 0) push(t + a * R, 0);
  return pts.map((q) => ({ f: q.f, db: q.a === 0 ? 0 : r6(duck.db * q.a) }));
}

const envCache = new WeakMap<Project, { ctx: Ctx; env: DbPoint[] }>();

/** The project's duck envelope (timeline frames, dB), from ctx.speech through the heard clip sounds. Cached per (project, ctx). */
export function duckEnvelope(p: Project, ctx: Ctx): DbPoint[] {
  const hit = envCache.get(p);
  if (hit && hit.ctx === ctx) return hit.env;
  const env = duckFromSpeech(speechFrames(p, ctx), srcRate(p));
  envCache.set(p, { ctx, env });
  return env;
}

/** An envelope's dB at frame f (0 outside it). */
export function envDbAt(env: readonly DbPoint[], f: number): number {
  if (!env.length) return 0;
  if (f <= env[0].f) return env[0].db;
  if (f >= env[env.length - 1].f) return env[env.length - 1].db;
  let lo = 0;
  let hi = env.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (env[mid].f <= f) lo = mid;
    else hi = mid;
  }
  const a = env[lo];
  const b = env[hi];
  return b.f === a.f ? b.db : a.db + ((b.db - a.db) * (f - a.f)) / (b.f - a.f);
}

// --------------------------------------------------------------------------------- gain at f

const qIn = (q: number) => Math.sin((clamp(q, 0, 1) * Math.PI) / 2);
const qOut = (q: number) => Math.cos((clamp(q, 0, 1) * Math.PI) / 2);

/** A MEDIA 1 item's crossfade windows, as plan.ts audioSpans makes them (Flash: none). */
function crossWindows(p: Project, it: Item): { f0: number; f1: number; inWin: [number, number] | null; outWin: [number, number] | null } {
  let f0 = it.start;
  let f1 = itemEnd(it);
  let inWin: [number, number] | null = null;
  let outWin: [number, number] | null = null;
  const main = mainTrack(p);
  if (it.kind !== "media" || !main || it.trackId !== main.id || main.hidden) return { f0, f1, inWin, outWin };
  const order = mainOrder(p);
  const i = order.findIndex((x) => x.id === it.id);
  for (const t of p.transitions) {
    const k = transitionKind(t.kind);
    if (!k || k.export === "flash") continue;
    const w = transitionWindow(p, t);
    if (!w || w.w1 <= w.w0) continue;
    const ai = order.findIndex((x) => x.id === t.a);
    if (ai === i) {
      f1 = w.w1;
      outWin = [w.w0, w.w1];
    } else if (ai === i - 1 && ai >= 0) {
      f0 = w.w0;
      inWin = [w.w0, w.w1];
    }
  }
  const e = edgeWindows(p);
  if (e.in && i === 0) inWin = [e.in.f0, e.in.f1];
  if (e.out && i === order.length - 1 && i >= 0) outWin = [e.out.f0, e.out.f1];
  return { f0, f1, inWin, outWin };
}

/** The frames an item is heard over: [f0, f1) (a MEDIA 1 item runs on into its transitions' windows). */
export function audibleRange(p: Project, it: Item): { f0: number; f1: number } {
  const w = crossWindows(p, it);
  return { f0: w.f0, f1: w.f1 };
}

/**
 * The linear gain of an item's sound at timeline frame f (docs/05 §9.2): volume × volume line × fades
 * × duck × transition crossfade. 0 for an item with no sound (text, still, sticker, effect), a muted
 * one, one on a hidden track, a missing source, or f outside its audible range. `env` = the project's
 * duck envelope when the caller has it (else computed, cached).
 */
export function gainAt(p: Project, ctx: Ctx, it: Item, f: number, env?: readonly DbPoint[]): number {
  if (it.kind !== "media" && it.kind !== "audio") return 0;
  if (it.muted || !(it.volume > 0) || trackById(p, it.trackId)?.hidden || isMissing(ctx, it)) return 0;
  const w = crossWindows(p, it);
  if (!(f >= w.f0 && f < w.f1)) return 0;
  let g = it.volume;
  if (w.inWin && f < w.inWin[1]) g *= qIn((f - w.inWin[0]) / (w.inWin[1] - w.inWin[0]));
  if (w.outWin && f >= w.outWin[0]) g *= qOut((f - w.outWin[0]) / (w.outWin[1] - w.outWin[0]));
  if (it.kind === "audio") {
    const local = f - it.start;
    let db = volDbAt(it.vol, local);
    if (it.duck) db += envDbAt(env ?? duckEnvelope(p, ctx), f);
    g *= dbToGain(db);
    const fi = it.fadeIn ?? 0;
    const fo = it.fadeOut ?? 0;
    if (fi > 0 && local < fi) g *= qIn(local / fi);
    if (fo > 0 && local >= it.dur - fo) g *= qOut((local - (it.dur - fo)) / fo);
  }
  return g;
}

/**
 * An audio item's volume line + duck as one envelope over its frames (docs/05 §9.2 "each ASpan
 * carries envelope breakpoints"): timeline frames, dB, linear in dB between points (exact: both
 * parts are linear in dB between their own breakpoints). Volume, fades and crossfades stay separate
 * (the span's gain and its qsin fades). Empty = 0 dB throughout. Media items: [].
 */
export function gainEnvelope(p: Project, ctx: Ctx, it: Item, env?: readonly DbPoint[]): DbPoint[] {
  if (it.kind !== "audio") return [];
  const f0 = it.start;
  const f1 = itemEnd(it);
  const duck = it.duck ? (env ?? duckEnvelope(p, ctx)) : [];
  if (!it.vol?.length && !duck.some((q) => q.db !== 0 && q.f > f0 - 1 && q.f < f1 + 1)) return [];
  const fs = new Set<number>([f0, f1]);
  for (const v of it.vol ?? []) if (f0 + v.at > f0 && f0 + v.at < f1) fs.add(f0 + v.at);
  for (const q of duck) if (q.f > f0 && q.f < f1) fs.add(q.f);
  return [...fs]
    .sort((a, b) => a - b)
    .map((f) => ({ f, db: r6(volDbAt(it.vol, f - f0) + (it.duck ? envDbAt(duck, f) : 0)) }));
}

// -------------------------------------------------------------------------------- operations

/** The audio item if it can be edited (exists, is audio, its track is not locked). */
function editableAudio(p: Project, id: string): AudioItem | undefined {
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  return it && it.kind === "audio" && track && !track.locked ? it : undefined;
}

function put(p: Project, next: AudioItem): Project {
  const it = itemById(p, next.id);
  if (!it || it === next) return p;
  return { ...p, items: p.items.map((x) => (x.id === next.id ? next : x)) };
}

/** Whether [start, start + dur) is free on a track. */
function free(p: Project, trackId: string, start: number, dur: number): boolean {
  return p.items.every((it) => it.trackId !== trackId || itemEnd(it) <= start || it.start >= start + dur);
}

/**
 * Puts an imported file or an SFX on the timeline at frame `at` (docs/05 §9.2): a video → a media item
 * (like a clip: MEDIA 1 inserts at the nearest boundary, another media track takes the nearest free
 * slot), an image → a still (IMAGE_DEFAULT_S long, the same placement), music / audio / SFX → an audio
 * item at speed 1 at exactly `at` on `trackId` or the first unlocked, visible audio track where it fits
 * (else a new audio track). A song (file audio) comes in at the default music level, ducked when the
 * recording has a mic track; an SFX at the game's level (defaultSfxVolume: catalog sfx.relLu, volume 1
 * when a loudness is unknown), not ducked. Unknown or missing source, a track of the
 * wrong kind or locked → no change.
 */
export function addAsset(p: Project, ctx: Ctx, assetId: string, at: number | "end", trackId?: string): { project: Project; id: string | null } {
  const none = { project: p, id: null };
  const src = sourceOf(ctx, assetId);
  if (!src || src.kind === "clip" || src.missing || !src.media) return none;
  const rate = srcRate(p);
  const end = p.items.reduce((m, it) => Math.max(m, itemEnd(it)), 0);
  const frame = at === "end" ? end : isNum(at) ? Math.max(0, Math.round(at)) : NaN;
  if (!Number.isFinite(frame)) return none;
  const origin = src.kind;
  if (src.media === "video") {
    if (origin !== "file") return none;
    const target = trackId ?? mainTrack(p)?.id;
    const t = target === undefined ? undefined : trackById(p, target);
    if (!t || t.kind !== "media") return none;
    const r = insertClip(p, ctx, assetId, t.id, at);
    if (!r.id) return none;
    return { project: { ...r.project, items: r.project.items.map((it) => (it.id === r.id && it.kind === "media" ? { ...it, origin: "file" as const } : it)) }, id: r.id };
  }
  if (src.media === "image") {
    if (origin !== "file") return none;
    const t = trackById(p, trackId ?? mainTrack(p)?.id ?? "");
    if (!t || t.kind !== "media" || t.locked) return none;
    const id = `i${p.nextId}`;
    const dur = Math.max(MIN_ITEM_FRAMES, secFrames(IMAGE_DEFAULT_S, rate));
    const still: StillItem = { id, kind: "still", trackId: t.id, start: frame, dur, clipId: assetId, srcAt: 0, origin: "file" };
    let items: Item[];
    if (t.main) {
      // Inserted at the MEDIA 1 boundary nearest `at`, later items ripple.
      const order = p.items.filter((x) => x.trackId === t.id).sort((a, b) => a.start - b.start);
      let k = order.length;
      if (at !== "end") {
        let best = Infinity;
        let cursor = 0;
        for (let i = 0; i <= order.length; i++) {
          const d = Math.abs(cursor - frame);
          if (d < best) {
            best = d;
            k = i;
          }
          if (i < order.length) cursor += order[i].dur;
        }
      }
      const ids = order.map((x) => x.id);
      ids.splice(k, 0, id);
      const durs = new Map<string, number>([...order.map((x) => [x.id, x.dur] as [string, number]), [id, dur]]);
      const starts = new Map<string, number>();
      let c = 0;
      for (const oid of ids) {
        starts.set(oid, c);
        c += durs.get(oid) ?? 0;
      }
      items = [...p.items, still].map((x) => {
        const st = starts.get(x.id);
        return st === undefined || st === x.start ? x : { ...x, start: st };
      });
    } else {
      // The nearest free slot at or after `at`.
      let s = frame;
      for (const x of p.items.filter((y) => y.trackId === t.id).sort((a, b) => a.start - b.start)) {
        if (itemEnd(x) <= s) continue;
        if (x.start >= s + dur) break;
        s = itemEnd(x);
      }
      items = [...p.items, { ...still, start: s }];
    }
    return { project: { ...p, items, nextId: p.nextId + 1 }, id };
  }
  // Audio: a song, an audio file or an SFX.
  const dur = Math.floor(src.max * rate + 1e-6);
  if (dur < MIN_ITEM_FRAMES) return none;
  let q = p;
  let tid: string;
  if (trackId !== undefined) {
    const t = trackById(p, trackId);
    if (!t || t.kind !== "audio" || t.locked || !free(p, t.id, frame, dur)) return none;
    tid = t.id;
  } else {
    const t = [...p.tracks].sort(compareTracks).find((x) => x.kind === "audio" && !x.locked && !x.hidden && free(p, x.id, frame, dur));
    if (t) tid = t.id;
    else {
      const r = addTrack(p, "audio");
      q = r.project;
      tid = r.id;
    }
  }
  const id = `i${q.nextId}`;
  const music = origin === "file";
  const item: AudioItem = {
    id,
    kind: "audio",
    trackId: tid,
    start: frame,
    dur,
    clipId: assetId,
    origin,
    srcIn: 0,
    speed: 1,
    volume: music ? defaultMusicVolume(ctx.loudness, src.lufs) : defaultSfxVolume(ctx.loudness, src.lufs),
    muted: false,
    ...(music && duckDefault(ctx) ? { duck: true } : {}),
  };
  return { project: { ...q, items: [...q.items, item], nextId: q.nextId + 1 }, id };
}

/** What setAudio may change on an audio item. */
export interface AudioPatch {
  /** Frames (clamped so fadeIn + fadeOut ≤ dur: the other side stays). */
  fadeIn?: number;
  fadeOut?: number;
  duck?: boolean;
  /** Linear 0 … VOLUME_MAX. */
  volume?: number;
  muted?: boolean;
}

/** Sets an audio item's fades, duck, volume or mute (clamped). Not audio / locked → no change. */
export function setAudio(p: Project, id: string, patch: AudioPatch): Project {
  const it = editableAudio(p, id);
  if (!it || !isRecord(patch)) return p;
  let next = it;
  if (isNum(patch.fadeIn)) {
    const fi = clamp(Math.round(patch.fadeIn), 0, it.dur - (next.fadeOut ?? 0));
    next = withOpt(next, "fadeIn", fi > 0 ? fi : undefined);
  }
  if (isNum(patch.fadeOut)) {
    const fo = clamp(Math.round(patch.fadeOut), 0, it.dur - (next.fadeIn ?? 0));
    next = withOpt(next, "fadeOut", fo > 0 ? fo : undefined);
  }
  if (typeof patch.duck === "boolean") next = withOpt(next, "duck", patch.duck ? true : undefined);
  if (isNum(patch.volume)) next = withOpt(next, "volume", clamp(patch.volume, 0, VOLUME_MAX));
  if (typeof patch.muted === "boolean") next = withOpt(next, "muted", patch.muted);
  return put(p, next);
}

/**
 * Sets (adds or replaces) the volume-line point at local frame `at` (whole, 0 … dur) to `gainDb`
 * (clamped −60 … +6). A full line (VOL_POINTS_MAX) takes no new point.
 */
export function setVolPoint(p: Project, id: string, at: number, gainDb: number): Project {
  const it = editableAudio(p, id);
  if (!it || !isNum(at) || !isNum(gainDb)) return p;
  const a = clamp(Math.round(at), 0, it.dur);
  const vol = it.vol ?? [];
  if (!vol.some((v) => v.at === a) && vol.length >= VOL_POINTS_MAX) return p;
  const next = normVol([...vol.filter((v) => v.at !== a), { at: a, gainDb: clamp(gainDb, VOL_DB_MIN, VOL_DB_MAX) }]);
  return put(p, withOpt(it, "vol", next));
}

/** Removes the volume-line point at `at` (the last one gone = no line). */
export function removeVolPoint(p: Project, id: string, at: number): Project {
  const it = editableAudio(p, id);
  if (!it || !it.vol?.some((v) => v.at === at)) return p;
  return put(p, withOpt(it, "vol", normVol(it.vol.filter((v) => v.at !== at))));
}

/** Moves the point at `from` to `to` (whole, 0 … dur; never onto another point) and optionally sets its dB. */
export function moveVolPoint(p: Project, id: string, from: number, to: number, gainDb?: number): Project {
  const it = editableAudio(p, id);
  const pt = it?.vol?.find((v) => v.at === from);
  if (!it || !pt || !isNum(to)) return p;
  const a = clamp(Math.round(to), 0, it.dur);
  if (a !== from && it.vol!.some((v) => v.at === a)) return p;
  const db = isNum(gainDb) ? clamp(gainDb, VOL_DB_MIN, VOL_DB_MAX) : pt.gainDb;
  return put(p, withOpt(it, "vol", normVol(it.vol!.map((v) => (v === pt ? { at: a, gainDb: db } : v)))));
}

/** Volume line on (a flat line at 0 dB: one point at 0) or off (all points gone). */
export function setVolLine(p: Project, id: string, on: boolean): Project {
  const it = editableAudio(p, id);
  if (!it || (on ? !!it.vol?.length : !it.vol)) return p;
  return put(p, withOpt(it, "vol", on ? [{ at: 0, gainDb: 0 }] : undefined));
}
