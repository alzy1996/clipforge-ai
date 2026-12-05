/**
 * Builders and an invariant checker for the model's unit tests (*.test.ts). Not used by the app.
 */
import fixtureJson from "../../engine/fixtures/vod1_samples.json";
import type { ClipRow, VodRow } from "../../engine/types";
import { buildProject, buildSources, vodInfoOf } from "./build";
import { wordCount } from "./captions";
import { ANIM_MIN_FRAMES, animAllowed, transMaxFrames, transMinFrames, transitionKind } from "./catalog";
import { effectKind } from "./catalogT4";
import { itemEnd, mediaDur, srcLenOf } from "./ops";
import { srcEndOf } from "./timeMap";
import { normRamp, settleItem } from "./visual";
import { assetSources, catalogSfx, settleAudio } from "./audio";
import { fpsOf, rateOf, srcRate } from "./time";
import { edgeFades, headRoom, mainOrder, post, pre, tailRoom } from "./transitions";
import {
  DEFAULT_TEXT_STYLE,
  MIN_ITEM_FRAMES,
  PROJECT_VERSION,
  VOL_DB_MAX,
  VOL_DB_MIN,
  VOL_POINTS_MAX,
  hosts,
  type AssetInfo,
  type AudioItem,
  type Ctx,
  type Item,
  type MediaItem,
  type Project,
  type SourceInfo,
  type TextItem,
  type Track,
  type TrackKind,
  type Transition,
  type VodInfo,
} from "./types";

interface Fixture {
  vods: VodRow[];
  job: { id: string; vod_id: string };
  clips: ClipRow[];
}

const fixture = fixtureJson as unknown as Fixture;

/** A fresh copy of the real VOD #1 rows (10 kept clips, 30 fps, 2233 s). */
export function vod1(): { vod: VodRow; jobId: string; clips: ClipRow[] } {
  const copy = JSON.parse(JSON.stringify(fixture)) as Fixture;
  return { vod: copy.vods[0], jobId: copy.job.id, clips: copy.clips };
}

/** The recording facts of a vod row, as the editor's ctx holds them. */
export function vodInfo(vod: VodRow): VodInfo {
  return vodInfoOf(vod) as VodInfo;
}

/** The first-open project of VOD #1 and its context. */
export function vod1Project(): { project: Project; ctx: Ctx; clips: ClipRow[] } {
  const { vod, jobId, clips } = vod1();
  const sources = buildSources(clips, vod.duration_s);
  const fps = fpsOf(vod.fps_num, vod.fps_den);
  const rate = rateOf(vod.fps_num, vod.fps_den, vod.is_vfr === 1, fps);
  const project = buildProject({ jobId, vodId: vod.id, fps, rate, clips, sources });
  return { project, ctx: { sources, vod: vodInfo(vod) }, clips };
}

/** A source with its window padded like the engine's (no VOD end unless `max` is given). */
export function src(clipId: string, inS: number, outS: number, window?: { min?: number; max?: number }): SourceInfo {
  return {
    clipId,
    name: clipId,
    kind: "clip",
    clipKind: "skill",
    rank: 1,
    inS,
    outS,
    min: window?.min ?? Math.max(0, inS - 10),
    max: window?.max ?? outS + 10,
  };
}

/**
 * Test clips at 30 fps: "a" 10 s at 100 s (window 90 … 120), "b" 5 s at 200 s (190 … 215),
 * "c" 3 s at 5 s (window clamped at 0: 0 … 18), "e" 3 s near the VOD end (285 … 300).
 */
export function testCtx(): Ctx {
  return {
    sources: {
      a: src("a", 100, 110),
      b: src("b", 200, 205),
      c: src("c", 5, 8),
      e: src("e", 295, 298, { max: 300 }),
    },
  };
}

/**
 * Test assets (v4): "song" (file audio, 120 s, −14 LUFS), "vid" (file video, 20 s), "img" (file image),
 * "gone" (file audio, 30 s, missing on disk) and the catalog's SFX ("whoosh_1" …).
 */
export function testAssets(): AssetInfo[] {
  return [
    { id: "song", kind: "file", media: "audio", name: "song.mp3", duration: 120, lufs: -14, missing: false },
    { id: "vid", kind: "file", media: "video", name: "clip.mp4", duration: 20, lufs: -20, missing: false, hasAudio: true },
    { id: "img", kind: "file", media: "image", name: "logo.png", duration: 0, lufs: null, missing: false },
    { id: "gone", kind: "file", media: "audio", name: "old.wav", duration: 30, lufs: -16, missing: true },
    ...catalogSfx(),
  ];
}

/** `ctx` with the test assets merged in (sources and the asset rows). */
export function withAssets(ctx: Ctx, assets: AssetInfo[] = testAssets()): Ctx {
  return { ...ctx, sources: { ...assetSources(assets), ...ctx.sources }, assets: Object.fromEntries(assets.map((a) => [a.id, a])) };
}

export function track(id: string, kind: TrackKind, n: number, flags: Partial<Pick<Track, "main" | "hidden" | "locked">> = {}): Track {
  return { id, kind, n, main: false, hidden: false, locked: false, ...flags };
}

/** MEDIA 1 (main, t1), MEDIA 2 (t2), AUDIO 1 (t3), AUDIO 2 (t4), TEXT 1 (t5), TEXT 2 (t6). */
export function stdTracks(): Track[] {
  return [
    track("t1", "media", 1, { main: true }),
    track("t2", "media", 2),
    track("t3", "audio", 1),
    track("t4", "audio", 2),
    track("t5", "text", 1),
    track("t6", "text", 2),
  ];
}

/** A media item at 30 fps; its srcLen is what it shows (dur / 30 × speed) unless `more` gives one. */
export function media(id: string, trackId: string, start: number, dur: number, clipId = "a", srcIn = 100, more: Partial<MediaItem> = {}): MediaItem {
  const speed = more.speed ?? 1;
  return { id, kind: "media", trackId, start, dur, clipId, srcIn, srcLen: srcLenOf(dur, 30, speed), speed, volume: 1, muted: false, ...more };
}

export function audio(id: string, trackId: string, start: number, dur: number, clipId = "a", srcIn = 100, more: Partial<AudioItem> = {}): AudioItem {
  return { id, kind: "audio", trackId, start, dur, clipId, srcIn, speed: 1, volume: 1, muted: false, ...more };
}

export function text(id: string, trackId: string, start: number, dur: number, more: Partial<TextItem> = {}): TextItem {
  return {
    id,
    kind: "text",
    trackId,
    start,
    dur,
    text: "Hi",
    style: { ...DEFAULT_TEXT_STYLE },
    x: 0.5,
    y: 0.25,
    animIn: null,
    animOut: null,
    wordAt: null,
    at916: null,
    ...more,
  };
}

/** A 30 fps (30/1) project with no transitions or edge fades; nextId 100 unless given. */
export function proj(items: Item[], tracks: Track[] = stdTracks(), nextId = 100, more: Partial<Project> = {}): Project {
  return {
    v: PROJECT_VERSION,
    jobId: "j1",
    vodId: "v1",
    fps: 30,
    rate: { num: 30, den: 1 },
    aspect: "16x9",
    tracks,
    items,
    transitions: [],
    fadeIn: null,
    fadeOut: null,
    nextId,
    ...more,
  };
}

/** A transition (30 fps tests). */
export function trans(id: string, a: string, dur = 15, kind = "fade", manual = false): Transition {
  return { id, a, kind, dur, ...(manual ? { manual: true as const } : {}) };
}

/** [start, dur] of the items on a track, earliest first, with their ids. */
export function lane(p: Project, trackId: string): [string, number, number][] {
  return p.items
    .filter((it) => it.trackId === trackId)
    .sort((a, b) => a.start - b.start)
    .map((it) => [it.id, it.start, it.dur]);
}

export function get(p: Project, id: string): Item {
  const it = p.items.find((x) => x.id === id);
  if (!it) throw new Error(`no item ${id}`);
  return it;
}

/** Every rule of docs/05 §7.2 and §8.2 (invariants 1–6) the project breaks ([] = none). */
export function problems(p: Project, ctx: Ctx): string[] {
  const out: string[] = [];
  const rate = srcRate(p);
  const tracks = new Map(p.tracks.map((t) => [t.id, t]));
  if (p.tracks.filter((t) => t.main).length !== 1) out.push("main track count");
  if (!Number.isSafeInteger(p.nextId)) out.push(`nextId ${p.nextId} not a safe integer`);
  const ids = new Set<string>();
  for (const it of p.items) {
    if (ids.has(it.id)) out.push(`${it.id}: repeated id`);
    ids.add(it.id);
    if (!/^i\d+$/.test(it.id)) out.push(`${it.id}: id not i<n>`);
    const n = Number(/^i(\d+)$/.exec(it.id)?.[1] ?? 0);
    if (n >= p.nextId) out.push(`${it.id}: id not below nextId ${p.nextId}`);
    const t = tracks.get(it.trackId);
    if (!t) out.push(`${it.id}: no track`);
    else if (!hosts(t.kind, it.kind)) out.push(`${it.id}: ${it.kind} on ${t.kind}`);
    if (!Number.isInteger(it.start) || it.start < 0) out.push(`${it.id}: start ${it.start}`);
    if (!Number.isInteger(it.dur) || it.dur < MIN_ITEM_FRAMES) out.push(`${it.id}: dur ${it.dur}`);
    // v4: an imported file / SFX that is missing is kept as it was (no window to check).
    const missing = (it.kind === "still" || it.kind === "media" || it.kind === "audio") && it.origin !== undefined && !ctx.sources[it.clipId];
    if (it.kind === "still" && !missing) {
      const s = ctx.sources[it.clipId];
      if (!s) out.push(`${it.id}: unknown clip`);
      else if (it.srcAt < s.min - 1e-6 || it.srcAt > s.max + 1e-6) out.push(`${it.id}: still at ${it.srcAt} outside ${s.min}…${s.max}`);
    }
    if ((it.kind === "media" || it.kind === "audio") && !missing) {
      const s = ctx.sources[it.clipId];
      const end = srcEndOf(it, rate);
      if (!s) out.push(`${it.id}: unknown clip`);
      else if (it.srcIn < s.min - 1e-6 || end > s.max + 1e-6) out.push(`${it.id}: source ${it.srcIn}…${end} outside ${s.min}…${s.max}`);
      if (it.kind === "audio" && it.speed !== 1) out.push(`${it.id}: audio speed ${it.speed}`);
      if (it.kind === "media") {
        if (!(typeof it.srcLen === "number" && it.srcLen > 0)) out.push(`${it.id}: srcLen ${it.srcLen}`);
        else if (s && it.dur !== mediaDur(s, rate, it.srcIn, it.srcLen, it.speed, it.ramp)) {
          out.push(`${it.id}: dur ${it.dur} not from srcLen ${it.srcLen} at ${it.ramp ? "a ramp" : `${it.speed}x`}`);
        }
        if (it.ramp !== undefined && normRamp(it.ramp) !== it.ramp) out.push(`${it.id}: ramp ${JSON.stringify(it.ramp)}`);
      }
    }
  }
  for (const t of p.tracks) {
    if (!/^t\d+$/.test(t.id) || Number(t.id.slice(1)) >= p.nextId) out.push(`${t.id}: track id`);
    const onTrack = p.items.filter((it) => it.trackId === t.id).sort((a, b) => a.start - b.start);
    let cursor = 0;
    for (const it of onTrack) {
      if (t.main && it.start !== cursor) out.push(`${it.id}: main not packed (${it.start} ≠ ${cursor})`);
      if (!t.main && it.start < cursor) out.push(`${it.id}: overlaps on ${t.id}`);
      cursor = itemEnd(it);
    }
  }
  out.push(...v2Problems(p, ctx));
  out.push(...v3Problems(p));
  out.push(...v4Problems(p, ctx));
  return out;
}

/** Project v4 rules (docs/05 §9.2): audio fields legal and settled, origins that match the source kind. */
function v4Problems(p: Project, ctx: Ctx): string[] {
  const out: string[] = [];
  for (const it of p.items) {
    if (it.kind === "audio") {
      if (settleAudio(it) !== it) out.push(`${it.id}: audio fields not settled ${JSON.stringify(it)}`);
      const fi = it.fadeIn ?? 0;
      const fo = it.fadeOut ?? 0;
      if (!Number.isInteger(fi) || !Number.isInteger(fo) || fi < 0 || fo < 0 || fi + fo > it.dur) out.push(`${it.id}: fades ${fi} + ${fo} > ${it.dur}`);
      if (it.vol) {
        if (!it.vol.length || it.vol.length > VOL_POINTS_MAX) out.push(`${it.id}: ${it.vol.length} volume points`);
        it.vol.forEach((v, i) => {
          if (!Number.isInteger(v.at) || (i > 0 && v.at <= it.vol![i - 1].at)) out.push(`${it.id}: volume point ${i} at ${v.at}`);
          if (!(v.gainDb >= VOL_DB_MIN && v.gainDb <= VOL_DB_MAX)) out.push(`${it.id}: volume point ${i} ${v.gainDb} dB`);
        });
      }
    }
    if (it.kind === "media" || it.kind === "still" || it.kind === "audio") {
      const s = ctx.sources[it.clipId];
      const want = s ? (s.kind === "clip" ? undefined : s.kind) : it.origin;
      if (it.origin !== want) out.push(`${it.id}: origin ${it.origin} for a ${s?.kind ?? "missing"} source`);
    }
  }
  return out;
}

/** Project v3 rules (docs/05 §9.1): every item's v3 fields already legal (settle changes nothing), known effects, fx tracks last. */
function v3Problems(p: Project): string[] {
  const out: string[] = [];
  for (const it of p.items) {
    if (settleItem(it) !== it) out.push(`${it.id}: v3 fields not settled ${JSON.stringify(it)}`);
    if (it.kind === "effect" && !effectKind(it.fx)) out.push(`${it.id}: effect ${it.fx}`);
    if (it.kind !== "audio" && it.kf) {
      for (const [prop, keys] of Object.entries(it.kf)) {
        if (!keys || !keys.length || keys.length > 64) out.push(`${it.id}: ${prop} has ${keys?.length} keys`);
        keys?.forEach((k, i) => {
          if (!Number.isInteger(k.at) || (i > 0 && k.at <= keys[i - 1].at)) out.push(`${it.id}: ${prop} key ${i} at ${k.at}`);
        });
      }
    }
  }
  const kinds = p.tracks.map((t) => t.kind);
  const firstFx = kinds.indexOf("fx");
  if (firstFx >= 0 && kinds.slice(firstFx).some((k) => k !== "fx")) out.push("fx tracks not last");
  return out;
}

/** Invariants 1–6 of docs/05 §8.2 (transitions, edge fades, text animations, word by word, ids). */
function v2Problems(p: Project, ctx: Ctx): string[] {
  const out: string[] = [];
  const rate = srcRate(p);
  const min = transMinFrames(rate);
  if (p.v !== PROJECT_VERSION) out.push(`v ${p.v}`);
  if (!(p.rate.num > 0 && p.rate.den > 0 && Math.round(p.rate.num / p.rate.den) === p.fps)) out.push(`rate ${p.rate.num}/${p.rate.den}`);
  for (const [side, v] of [["in", p.fadeIn], ["out", p.fadeOut]] as const) {
    if (v !== null && (!Number.isInteger(v) || v < min || v > transMaxFrames("fade", rate))) out.push(`fade ${side} ${v}`);
  }
  const order = mainOrder(p);
  const index = new Map(order.map((it, i) => [it.id, i]));
  const fades = edgeFades(p, order);
  const owners = new Set<string>();
  const ids = new Set(p.items.map((it) => it.id));
  const used = new Map<string, number>(); // frames of each item transitions (and edge fades) take
  if (order.length) {
    used.set(order[0].id, fades.in);
    used.set(order[order.length - 1].id, (used.get(order[order.length - 1].id) ?? 0) + fades.out);
  }
  let lastIndex = -1;
  for (const t of p.transitions) {
    if (!/^x\d+$/.test(t.id) || Number(t.id.slice(1)) >= p.nextId) out.push(`${t.id}: transition id`);
    if (ids.has(t.id)) out.push(`${t.id}: id also an item`);
    const i = index.get(t.a);
    if (i === undefined || i === order.length - 1) {
      out.push(`${t.id}: a ${t.a} is not a MEDIA 1 item before a cut`); // 1
      continue;
    }
    if (i < lastIndex) out.push(`${t.id}: not in cut order`);
    lastIndex = i;
    if (owners.has(t.a)) out.push(`${t.id}: second transition on a cut`); // 2
    owners.add(t.a);
    if (!transitionKind(t.kind)) out.push(`${t.id}: kind ${t.kind}`);
    if (!Number.isInteger(t.dur) || t.dur < min || t.dur > transMaxFrames(t.kind, rate)) out.push(`${t.id}: dur ${t.dur}`); // 3
    const a = order[i];
    const b = order[i + 1];
    if (transitionKind(t.kind)?.handles !== false) {
      if (post(t.dur) > tailRoom(a, ctx, rate)) out.push(`${t.id}: a's tail handle too short`); // 4
      if (pre(t.dur) > headRoom(b, ctx, rate)) out.push(`${t.id}: b's head handle too short`);
    }
    used.set(a.id, (used.get(a.id) ?? 0) + pre(t.dur));
    used.set(b.id, (used.get(b.id) ?? 0) + post(t.dur));
  }
  for (const it of order) if ((used.get(it.id) ?? 0) > it.dur) out.push(`${it.id}: transitions / fades overlap inside it (${used.get(it.id)} > ${it.dur})`);
  for (const it of p.items) {
    if (it.kind !== "text") continue;
    const a = it.animIn;
    const o = it.animOut;
    if (a && (!animAllowed(a.kind, "in") || !Number.isInteger(a.dur) || a.dur < ANIM_MIN_FRAMES)) out.push(`${it.id}: animIn ${JSON.stringify(a)}`); // 5
    if (o && (!animAllowed(o.kind, "out") || !Number.isInteger(o.dur) || o.dur < ANIM_MIN_FRAMES)) out.push(`${it.id}: animOut ${JSON.stringify(o)}`);
    if ((a?.dur ?? 0) + (o?.dur ?? 0) > it.dur) out.push(`${it.id}: animations longer than the item`);
    if (it.wordAt !== null) {
      if (it.wordAt.length !== wordCount(it.text)) out.push(`${it.id}: wordAt count ${it.wordAt.length} ≠ ${wordCount(it.text)} words`);
      it.wordAt.forEach((v, k) => {
        if (!Number.isInteger(v) || v < 0 || v > it.dur - 1 || (k > 0 && v < it.wordAt![k - 1])) out.push(`${it.id}: wordAt[${k}] ${v}`);
      });
    }
    if (it.at916 && !(it.at916.x >= 0 && it.at916.x <= 1 && it.at916.y >= 0 && it.at916.y <= 1 && it.at916.size > 0)) out.push(`${it.id}: at916`);
  }
  return out;
}
