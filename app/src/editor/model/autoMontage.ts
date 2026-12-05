/**
 * Auto Montage (docs/05 §9.3, project v5): a pure `autoMontage(input, opts) → Project` that builds a
 * whole timeline from the scan's kept clips in milliseconds; the store applies it as ONE undo step
 * (state.ts applyAutoMontage, which asks first when the project has edits).
 *
 * The steps, in order (catalog.json `montage` holds every number):
 * 1. Order: kept clips by s_final high → low, ties by rank (catalog `order`: score | rank | interleave).
 * 2. Spans: Calm keeps each clip's full kept span; Fast cuts it to [anchor − 2.5 s, anchor + 1.5 s]
 *    inside the kept span.
 * 3. Length: All clips, or Fit to the song: clips in that order while they fit in the song; a clip
 *    that does not fit is left out whole (never cut mid-moment). The first clip always goes in.
 * 4. Beat snap (with a song and beats): each cut moves to the nearest beat within ±0.5 s by extending
 *    the clip into its tail handle or shortening it; a clip never drops under 3 s or ends before
 *    anchor + 1 s, and an extension keeps the cut's crossfade room. No beat in reach: the cut stays.
 * 5. Transitions: Crossfade 0.5 s on every 3rd cut, the others clean; fade in 0.5 s, fade out 1.0 s.
 * 6. Title on TEXT 1, 0–3 s, the text given (typed from strings.json, never AI), y 0.33 in 16:9 and
 *    at916.y 0.40 in 9:16, Pop in, Fade out.
 * 7. Music on AUDIO 2 from frame 0 at the relative default level (audio.ts defaultMusicVolume), ducked
 *    per §9.2 (only with a mic track), 2 s fade-out, no loop. A song shorter than the montage fades
 *    out before its own end and `montage.songEnd` gives the note's frame.
 * 8. Captions: word-by-word captions (captions.ts) for the clips that have words in ctx.words.
 * 9. Never: no effect items, keyframes, transforms, ramps or speed changes (speed 1, volume 1).
 */
import type { ClipRow } from "../../engine/types";
import { hasKey, translate, type Lang } from "../../i18n/i18n";
import { clipIn, isKept } from "../../review/why";
import { defaultMusicVolume, duckDefault, fitFades } from "./audio";
import { captionsToText, hasArabic } from "./captions";
import { animDefaultFrames, CATALOG, K916 } from "./catalog";
import { fitSource, compareTracks, sourceOf, srcLenOf } from "./ops";
import { settle } from "./transitions";
import {
  DEFAULT_TEXT_STYLE,
  MIN_ITEM_FRAMES,
  PROJECT_VERSION,
  type Aspect,
  type AudioItem,
  type Ctx,
  type Fit916,
  type Item,
  type MediaItem,
  type MontageLength,
  type MontagePace,
  type Project,
  type Rate,
  type SourceInfo,
  type TextItem,
  type Track,
  type Transition,
} from "./types";

// ------------------------------------------------------------------------------------------ catalog

export type MontageOrder = "score" | "rank" | "interleave";

interface MontageCatalog {
  order: MontageOrder;
  default_pace: MontagePace;
  default_length: MontageLength;
  paces: Record<
    MontagePace,
    { window: { before_s: number; after_s: number } | null }
  >;
  beat_snap: {
    reach_s: number;
    min_clip_s: number;
    min_after_anchor_s: number;
  };
  transition: { kind: string; every: number; dur_s: number };
  fade_in_s: number;
  fade_out_s: number;
  title: {
    track_n: number;
    start_s: number;
    dur_s: number;
    y_169: number;
    at916_y: number;
    in: string;
    out: string;
    key: string;
  };
  music: { track_n: number; fade_out_s: number; loop: boolean };
  captions: boolean;
}

/** catalog.json `montage` (docs/05 §9.3). */
export const MONTAGE: MontageCatalog = (
  CATALOG as unknown as { montage: MontageCatalog }
).montage;

// ---------------------------------------------------------------------------------------- contract

/** What Auto Montage builds from. */
export interface MontageInput {
  jobId: string;
  vodId: string;
  /** Timeline rate rounded (Project.fps). */
  fps: number;
  /** The recording's exact rate. */
  rate: Rate;
  /** Kept from the project being replaced (default 16:9 / crop). */
  aspect?: Aspect;
  fit9x16?: Fit916;
  /** clips.list rows; only kept / exported ones with a source in ctx are used. */
  clips: readonly ClipRow[];
  /** Sources (clips + assets), vod (hasMic), loudness, words, caption preset. */
  ctx: Ctx;
  /** The title text, typed from strings.json (montageTitle); "" = no title. */
  title: string;
  /** The song's beats, seconds into the file (the asset row's `beats`); absent / empty = no snap. */
  beats?: readonly number[];
}

/** The options sheet. */
export interface MontageOpts {
  /** The song (asset id of an imported audio file) or null (None). */
  music: string | null;
  pace: MontagePace;
  length: MontageLength;
  /** Default: catalog `order` ("score"). */
  order?: MontageOrder;
}

/** The sheet's defaults: no song, Calm, All clips. */
export const DEFAULT_MONTAGE_OPTS: MontageOpts = {
  music: null,
  pace: MONTAGE.default_pace,
  length: MONTAGE.default_length,
};

/** The title, "{game} highlights" / "أبرز لقطات {game}", from strings.json; {game} = the profile's game name. */
export function montageTitle(
  lang: Lang,
  gameId: string | null | undefined,
): string {
  const gameKey =
    gameId && hasKey(`game.${gameId}`) ? `game.${gameId}` : "game.generic";
  // Without the bidi isolates the UI wraps params in: the title is stored text (drawn and exported).
  return translate(lang, MONTAGE.title.key, { game: translate(lang, gameKey) }).replace(/[\u2066-\u2069]/g, "");
}

// ------------------------------------------------------------------------------------------- steps

const clamp = (x: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x);

/** Score order: s_final high → low, then rank (1 first, none last), then time in the VOD, then id. */
function byScore(a: ClipRow, b: ClipRow): number {
  return b.s_final - a.s_final || byRank(a, b);
}
function byRank(a: ClipRow, b: ClipRow): number {
  const ra = a.rank ?? Infinity;
  const rb = b.rank ?? Infinity;
  if (ra !== rb) return ra < rb ? -1 : 1;
  return clipIn(a) - clipIn(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Step 1: the kept clips in montage order. Interleave: each kind by score, taken in turn (best kind first). */
export function montageOrder(
  clips: readonly ClipRow[],
  order: MontageOrder = MONTAGE.order,
): ClipRow[] {
  const kept = clips.filter(isKept);
  if (order === "rank") return [...kept].sort(byRank);
  const scored = [...kept].sort(byScore);
  if (order !== "interleave") return scored;
  const groups = new Map<string, ClipRow[]>();
  for (const c of scored)
    groups.set(c.kind, [...(groups.get(c.kind) ?? []), c]);
  const lists = [...groups.values()];
  const out: ClipRow[] = [];
  for (let k = 0; out.length < scored.length; k++)
    for (const l of lists) if (k < l.length) out.push(l[k]);
  return out;
}

/** A clip placed on MEDIA 1 before ids: its source, span (srcIn, dur) and moment. */
interface Piece {
  clip: ClipRow;
  src: SourceInfo;
  srcIn: number;
  dur: number;
  anchor: number;
}

/** Step 2: a clip's span at the pace, fitted into its proxy window; null when it has none. */
function pieceOf(
  c: ClipRow,
  ctx: Ctx,
  pace: MontagePace,
  r: number,
): Piece | null {
  const src = sourceOf(ctx, c.id);
  if (!src || src.kind !== "clip" || !(src.outS > src.inS)) return null;
  const anchor = clamp(
    isNum(c.anchor_s) ? c.anchor_s : (src.inS + src.outS) / 2,
    src.inS,
    src.outS,
  );
  const w = MONTAGE.paces[pace]?.window ?? null;
  const s0 = w ? Math.max(src.inS, anchor - w.before_s) : src.inS;
  const s1 = w ? Math.min(src.outS, anchor + w.after_s) : src.outS;
  const fit = fitSource(src, r, 1, s0, Math.round((s1 - s0) * r));
  return fit ? { clip: c, src, srcIn: fit.srcIn, dur: fit.dur, anchor } : null;
}

/** Step 3: Fit to the song keeps clips in order while they fit; the first always stays. */
function fitToSong(pieces: Piece[], songFrames: number): Piece[] {
  const out: Piece[] = [];
  let total = 0;
  for (const x of pieces) {
    if (out.length && total + x.dur > songFrames) continue;
    out.push(x);
    total += x.dur;
  }
  return out;
}

/** Whether cut k (after piece k, 0-based) carries the montage crossfade. */
export const isCrossfadeCut = (k: number) =>
  (k + 1) % Math.max(1, MONTAGE.transition.every) === 0;

/**
 * Step 4: moves each cut to the nearest beat (timeline frames) within reach that keeps the clip's
 * limits: shortening never under min_clip_s nor ending before anchor + min_after_anchor_s; extending
 * only into the tail handle the proxy holds, less the cut's crossfade room (its post frames).
 */
export function snapCuts(
  pieces: Piece[],
  beatFrames: readonly number[],
  r: number,
  transFrames: number,
): Piece[] {
  if (!beatFrames.length || pieces.length < 2) return pieces;
  const bs = beatFrames;
  const reach = Math.round(MONTAGE.beat_snap.reach_s * r);
  const minClip = Math.max(
    MIN_ITEM_FRAMES,
    Math.round(MONTAGE.beat_snap.min_clip_s * r),
  );
  const out = pieces.map((x) => ({ ...x }));
  let pos = 0;
  for (let k = 0; k + 1 < out.length; k++) {
    const x = out[k];
    const cut = pos + x.dur;
    const post = isCrossfadeCut(k)
      ? transFrames - Math.floor(transFrames / 2)
      : 0;
    const maxDur = Math.floor((x.src.max - x.srcIn) * r + 1e-6) - post;
    const minEnd = Math.ceil(
      (x.anchor + MONTAGE.beat_snap.min_after_anchor_s - x.srcIn) * r - 1e-6,
    );
    const near = bs
      .filter((b) => Math.abs(b - cut) <= reach)
      .sort((a, b) => Math.abs(a - cut) - Math.abs(b - cut) || b - a);
    for (const b of near) {
      const d = b - cut;
      const nd = x.dur + d;
      if (d < 0 && (nd < minClip || nd < minEnd)) continue;
      if (d > 0 && nd > maxDur) continue;
      x.dur = nd;
      break;
    }
    pos += x.dur;
  }
  return out;
}

/** The song: an imported audio file in ctx, not missing, at least one item long. */
function songOf(
  ctx: Ctx,
  id: string | null,
  r: number,
): { src: SourceInfo; frames: number } | null {
  if (!id) return null;
  const src = sourceOf(ctx, id);
  if (!src || src.kind !== "file" || src.media !== "audio" || src.missing)
    return null;
  const frames = Math.floor(src.max * r + 1e-6);
  return frames >= MIN_ITEM_FRAMES ? { src, frames } : null;
}

/**
 * Builds the montage (see the file comment). Pure: the same input gives the same project; settled
 * (transitions.ts) so it is legal as returned.
 */
export function autoMontage(input: MontageInput, opts: MontageOpts): Project {
  const { ctx } = input;
  const rate = input.rate;
  const r = rate.num / rate.den;
  const F = (s: number) => Math.round(s * r);
  const song = songOf(ctx, opts.music, r);

  // 1–3. Order, spans, length.
  let pieces = montageOrder(input.clips, opts.order).flatMap(
    (c) => pieceOf(c, ctx, opts.pace, r) ?? [],
  );
  if (song && opts.length === "fit") pieces = fitToSong(pieces, song.frames);

  // 4. Beat snap (the song starts at frame 0 with srcIn 0: beat second b is frame round(b × rate)).
  const transFrames = F(MONTAGE.transition.dur_s);
  if (song && input.beats?.length) {
    const frames = [
      ...new Set(
        input.beats
          .filter((b) => isNum(b) && b > 0 && b <= song.src.max)
          .map(F),
      ),
    ].sort((a, b) => a - b);
    pieces = snapCuts(pieces, frames, r, transFrames);
  }

  // Tracks: MEDIA 1, AUDIO 1 (game sound, as on first open), AUDIO 2 (music), TEXT 1 (title).
  const tracks = (
    [
      {
        id: "t1",
        kind: "media",
        n: 1,
        main: true,
        hidden: false,
        locked: false,
      },
      {
        id: "t2",
        kind: "audio",
        n: 1,
        main: false,
        hidden: false,
        locked: false,
      },
      {
        id: "t3",
        kind: "audio",
        n: MONTAGE.music.track_n,
        main: false,
        hidden: false,
        locked: false,
      },
      {
        id: "t4",
        kind: "text",
        n: MONTAGE.title.track_n,
        main: false,
        hidden: false,
        locked: false,
      },
    ] as Track[]
  ).sort(compareTracks);
  let nextId = 5;
  const items: Item[] = [];
  let start = 0;
  const media: MediaItem[] = [];
  for (const x of pieces) {
    const it: MediaItem = {
      id: `i${nextId++}`,
      kind: "media",
      trackId: "t1",
      start,
      dur: x.dur,
      clipId: x.clip.id,
      srcIn: x.srcIn,
      srcLen: srcLenOf(x.dur, r, 1),
      speed: 1,
      volume: 1,
      muted: false,
    };
    media.push(it);
    items.push(it);
    start += x.dur;
  }
  const total = start;

  // 5. Crossfade on every 3rd cut; edge fades.
  const transitions: Transition[] = [];
  for (let k = 0; k + 1 < media.length; k++) {
    if (isCrossfadeCut(k))
      transitions.push({
        id: `x${nextId++}`,
        a: media[k].id,
        kind: MONTAGE.transition.kind,
        dur: transFrames,
      });
  }

  // 6. Title.
  const title = input.title.trim();
  if (title && total >= MIN_ITEM_FRAMES) {
    const T = MONTAGE.title;
    const tStart = Math.min(F(T.start_s), total - MIN_ITEM_FRAMES);
    const dur = clamp(F(T.dur_s), MIN_ITEM_FRAMES, total - tStart);
    const style = {
      ...DEFAULT_TEXT_STYLE,
      ...(hasArabic(title) ? { font: "Cairo" as const, letterSpacing: 0 } : {}),
    };
    const it: TextItem = {
      id: `i${nextId++}`,
      kind: "text",
      trackId: "t4",
      start: tStart,
      dur,
      text: title,
      style,
      x: 0.5,
      y: T.y_169,
      animIn: { kind: T.in, dur: animDefaultFrames(T.in, r) ?? F(0.4) },
      animOut: { kind: T.out, dur: animDefaultFrames(T.out, r) ?? F(0.4) },
      wordAt: null,
      at916: { x: 0.5, y: T.at916_y, size: Math.round(style.size * K916) },
    };
    items.push(it);
  }

  // 7. Music on AUDIO 2.
  let songEnd: number | null = null;
  if (song && total >= MIN_ITEM_FRAMES) {
    const dur = Math.max(MIN_ITEM_FRAMES, Math.min(song.frames, total));
    if (song.frames < total) songEnd = song.frames;
    const fades = fitFades(0, F(MONTAGE.music.fade_out_s), dur);
    const it: AudioItem = {
      id: `i${nextId++}`,
      kind: "audio",
      trackId: "t3",
      start: 0,
      dur,
      clipId: song.src.clipId,
      origin: "file",
      srcIn: 0,
      speed: 1,
      volume: defaultMusicVolume(ctx.loudness, song.src.lufs),
      muted: false,
      ...(fades.fadeOut > 0 ? { fadeOut: fades.fadeOut } : {}),
      ...(duckDefault(ctx) ? { duck: true } : {}),
    };
    items.push(it);
  }

  let p: Project = {
    v: PROJECT_VERSION,
    jobId: input.jobId,
    vodId: input.vodId,
    fps: input.fps,
    rate: { num: rate.num, den: rate.den },
    aspect: input.aspect ?? "16x9",
    tracks,
    items,
    transitions,
    fadeIn: media.length ? F(MONTAGE.fade_in_s) : null,
    fadeOut: media.length ? F(MONTAGE.fade_out_s) : null,
    nextId,
    ...(input.fit9x16 ? { fit9x16: input.fit9x16 } : {}),
    montage: {
      pace: opts.pace,
      length: opts.length,
      music: song ? song.src.clipId : null,
      songEnd,
    },
  };

  // 8. Word-by-word captions for the clips that have words.
  if (MONTAGE.captions && ctx.words) {
    const withWords = media
      .filter((m) => (ctx.words?.[m.clipId]?.length ?? 0) > 0)
      .map((m) => m.id);
    if (withWords.length) p = captionsToText(p, ctx, withWords).project;
  }
  return settle(p, ctx).project;
}

/** Whether `p` was built by Auto Montage with these options and not changed since (no confirm needed). */
export function isUntouchedMontage(p: Project, input: MontageInput): boolean {
  if (!p.montage) return false;
  const again = autoMontage(input, {
    music: p.montage.music,
    pace: p.montage.pace,
    length: p.montage.length,
  });
  return JSON.stringify(again) === JSON.stringify(p);
}
