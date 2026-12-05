/**
 * Builders and an invariant checker for the model's unit tests (*.test.ts). Not used by the app.
 */
import fixtureJson from "../../engine/fixtures/vod1_samples.json";
import type { ClipRow, VodRow } from "../../engine/types";
import { buildProject, buildSources } from "./build";
import { itemEnd, mediaDur, srcLenOf } from "./ops";
import { fpsOf } from "./time";
import {
  DEFAULT_TEXT_STYLE,
  MIN_ITEM_FRAMES,
  type AudioItem,
  type Ctx,
  type Item,
  type MediaItem,
  type Project,
  type SourceInfo,
  type TextItem,
  type Track,
  type TrackKind,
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

/** The first-open project of VOD #1 and its context. */
export function vod1Project(): { project: Project; ctx: Ctx; clips: ClipRow[] } {
  const { vod, jobId, clips } = vod1();
  const sources = buildSources(clips, vod.duration_s);
  const project = buildProject({ jobId, vodId: vod.id, fps: fpsOf(vod.fps_num, vod.fps_den), clips, sources });
  return { project, ctx: { sources }, clips };
}

/** A source with its window padded like the engine's (no VOD end unless `max` is given). */
export function src(clipId: string, inS: number, outS: number, window?: { min?: number; max?: number }): SourceInfo {
  return {
    clipId,
    name: clipId,
    kind: "skill",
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
  return { id, kind: "text", trackId, start, dur, text: "Hi", style: { ...DEFAULT_TEXT_STYLE }, x: 0.5, y: 0.25, ...more };
}

/** A 30 fps project; nextId 100 unless given. */
export function proj(items: Item[], tracks: Track[] = stdTracks(), nextId = 100): Project {
  return { v: 1, jobId: "j1", vodId: "v1", fps: 30, aspect: "16x9", tracks, items, nextId };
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

/** Every rule of docs/05 §7.2 the project breaks ([] = none). */
export function problems(p: Project, ctx: Ctx): string[] {
  const out: string[] = [];
  const tracks = new Map(p.tracks.map((t) => [t.id, t]));
  if (p.tracks.filter((t) => t.main).length !== 1) out.push("main track count");
  if (!Number.isSafeInteger(p.nextId)) out.push(`nextId ${p.nextId} not a safe integer`);
  const ids = new Set<string>();
  for (const it of p.items) {
    if (ids.has(it.id)) out.push(`${it.id}: repeated id`);
    ids.add(it.id);
    const n = Number(/^i(\d+)$/.exec(it.id)?.[1] ?? 0);
    if (n >= p.nextId) out.push(`${it.id}: id not below nextId ${p.nextId}`);
    const t = tracks.get(it.trackId);
    if (!t) out.push(`${it.id}: no track`);
    else if (t.kind !== it.kind) out.push(`${it.id}: ${it.kind} on ${t.kind}`);
    if (!Number.isInteger(it.start) || it.start < 0) out.push(`${it.id}: start ${it.start}`);
    if (!Number.isInteger(it.dur) || it.dur < MIN_ITEM_FRAMES) out.push(`${it.id}: dur ${it.dur}`);
    if (it.kind !== "text") {
      const s = ctx.sources[it.clipId];
      const end = it.srcIn + (it.dur / p.fps) * it.speed;
      if (!s) out.push(`${it.id}: unknown clip`);
      else if (it.srcIn < s.min - 1e-6 || end > s.max + 1e-6) out.push(`${it.id}: source ${it.srcIn}…${end} outside ${s.min}…${s.max}`);
      if (it.kind === "audio" && it.speed !== 1) out.push(`${it.id}: audio speed ${it.speed}`);
      if (it.kind === "media") {
        if (!(typeof it.srcLen === "number" && it.srcLen > 0)) out.push(`${it.id}: srcLen ${it.srcLen}`);
        else if (s && it.dur !== mediaDur(s, p.fps, it.srcIn, it.srcLen, it.speed)) {
          out.push(`${it.id}: dur ${it.dur} not from srcLen ${it.srcLen} at ${it.speed}x`);
        }
      }
    }
  }
  for (const t of p.tracks) {
    const onTrack = p.items.filter((it) => it.trackId === t.id).sort((a, b) => a.start - b.start);
    let cursor = 0;
    for (const it of onTrack) {
      if (t.main && it.start !== cursor) out.push(`${it.id}: main not packed (${it.start} ≠ ${cursor})`);
      if (!t.main && it.start < cursor) out.push(`${it.id}: overlaps on ${t.id}`);
      cursor = itemEnd(it);
    }
  }
  return out;
}
