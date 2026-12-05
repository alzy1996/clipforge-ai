/**
 * Live preview playback on the real engine (docs/05 §7.5): two video elements (A / B) for the
 * picture and a small pool of audio elements for the sounds that are not the picture's own.
 * The store's play clock is the master; `sync` runs on every store change and media event:
 *
 * - The picture (frame.ts resolveFrame) plays on the element that already holds its clip nearest
 *   the wanted time; the other element preloads the next picture (nextPictureAt), paused on the
 *   frame it will first show (a clip coming back from under an overlay resumes mid-clip), so a cut
 *   switches elements with no black frame. A clip that continues on the same element (a split, the
 *   same clip next) is not preloaded.
 * - The playhead's picture is asked for first; the next picture only once that proxy is ready (or
 *   failed), since the engine makes one proxy at a time and the first request takes its slot.
 * - An element is shown only once it has a frame for the wanted time; until then the element
 *   shown before stays up (no black flash) while it holds the same clip, or while playing runs on
 *   across a cut. After a jump (a click, a seek) an element holding another clip goes down at once,
 *   and while the picture's proxy is still being made none is up: another clip never stands in for
 *   the picture; the clip's own picture shows instead, dimmed under the spinner (REAL-8).
 * - Playing: an element more than SYNC_S away from the clock is seeked (one about to start, like the
 *   preloaded next clip at a cut, too: it starts where it sits when that is close enough). While any element the
 *   frame needs (picture or sound) is loading or seeking, all of them pause, `setBuffering(true)`
 *   holds the clock and the view says loading (the spinner); they start together when every one
 *   is ready. Paused: elements sit in the middle of the source frame the export takes
 *   (plan.ts srcFrameOf: floor(srcTime · rate + 1e-6), seekTimeOf = that frame + half), so the
 *   still preview shows the exported frame (a seek to a frame's exact start can land on the frame
 *   before it after rounding), within STILL_S and 0.4 frame.
 * - playbackRate = the item's speed; volume = master × item volume (an element cannot go above
 *   1); muted unless the frame's sounds include the item (speed ≠ 1, muted items and hidden
 *   tracks are silent: frame.ts).
 *
 * T3 (docs/05 §8.4): the deck takes two or more video elements (LivePicture uses three). Inside a
 * transition window the frame draws two layers (frame.ts `layers`): the picture's element is chosen
 * as above, the other layer goes on another element (never the same one), plays in step with it and
 * holds the clock like the picture; the next preload takes a third element when there is one. Near
 * a window the incoming clip is the next one to preload (nextLayersAt), so both proxies are asked
 * for before the window starts. A layer's sound plays on its own element at master × item volume ×
 * the plan's fade (equal-power under a transition); `layerSlots` tells the compositor which element
 * holds which layer.
 *
 * T5 (docs/05 §9.2): the pool plays up to AUDIO_POOL (6) sounds: the clips' sounds the frame lists and
 * every audio item from an imported file or SFX (`origin`) under the playhead, from its own proxy
 * (`source(assetId)`, t0 0). With a `ctx` in the input, an audio item's level is model/audio.ts
 * `gainAt` (volume × volume line × own fades × duck) × master, set through `deps.soundLevel`
 * (preview/audioGraph.ts: a WebAudio gain, so it may go above 1); a missing file is never asked for
 * and stays silent. The one sound rule holds on the pool too: only speed-1 sounds play there besides
 * the game-only varispeed sound, and an audio item off speed 1 is never played.
 *
 * No DOM types: an element is anything MediaEl describes, so the unit tests drive the deck with
 * fake elements. Proxy URLs come from `source` (preview/media.ts in the app).
 */
import { itemSpeedAt, itemTimeAt, nextLayersAt, nextPictureAt, resolveFrame, type NextPicture, type Sound } from "../model/frame";
import { duckEnvelope, gainAt, isMissing, type DbPoint } from "../model/audio";
import { itemEnd } from "../model/ops";
import { rateOfProject, seekTimeOf, srcFrameOf } from "../model/plan";
import { srcRate } from "../model/time";
import type { AudioItem, Ctx, Item, MediaItem, PictureItem, Project } from "../model/types";

/** The parts of an HTMLMediaElement the deck uses. */
export interface MediaEl {
  src: string;
  currentTime: number;
  playbackRate: number;
  volume: number;
  muted: boolean;
  readonly paused: boolean;
  readonly seeking: boolean;
  readonly readyState: number;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  /** HTMLMediaElement.preservesPitch (false for the game-only varispeed sound: pitch follows speed). */
  preservesPitch?: boolean;
}

/** A clip's proxy: its URL and the VOD second its time 0 shows. */
export interface DeckSource {
  url: string;
  t0: number;
  /**
   * T4: the clip's game-only sound proxy (proxy_game.m4a, made when INGEST found a separate mic
   * track; same t0), played varispeed under speed ≠ 1. Absent: those frames are silent.
   */
  gameUrl?: string;
}

/**
 * Where a clip's proxy stands. T6: "image" = an imported image (its PNG / JPEG copy at `url`): no
 * video element can show it, so it is never loaded on one; the compositor draws it as a texture.
 */
export type SourceState =
  | { state: "ready"; source: DeckSource }
  | { state: "loading" }
  | { state: "error"; code: string }
  | { state: "image"; url: string };

/** What the deck plays: the store's project, clock and the preview's master volume. */
export interface DeckInput {
  project: Project;
  /** Frames; fractional while playing. */
  playhead: number;
  playing: boolean;
  /** Master volume 0 … 1. */
  volume: number;
  muted: boolean;
  /**
   * T5: sources, speech and assets (the store's ctx). With it, audio items play at `gainAt` and
   * imported / SFX audio items play from their own proxies; without it, as T4 (volume × plan fade).
   */
  ctx?: Ctx;
}

/** What the preview draws. */
export interface DeckView {
  /**
   * Index of the video element to show, or null (a gap, or the picture's proxy is not ready yet:
   * the clip's picture shows).
   */
  shown: number | null;
  /** The picture's proxy is being made, loaded or seeked, or a sound holds the play clock. */
  loading: boolean;
  /** The picture's clip cannot be played. */
  error: { clipId: string; code: string } | null;
  /** T6: the picture is an imported image: its URL (drawn by the compositor, or as an <img>). */
  image?: string;
}

/** A layer drawn at the last sync and the video element holding it (for the compositor). */
export interface LayerSlot {
  itemId: string;
  clipId: string;
  /** Index into `videos`, or null (its proxy is not ready, or it failed). */
  slot: number | null;
  /** The element has the wanted frame and is not seeking. */
  ready: boolean;
  /** VOD second the layer shows (the element's time is this minus the proxy's t0). */
  srcTime: number;
  /** T6: an imported image's URL (no element: the compositor uploads it as a texture). */
  image?: string;
}

/** What the deck drives and asks: the media elements, proxy sources and the store's clock hold. */
export interface DeckDeps {
  /** Two or more picture elements (two: T2; three: T3, a transition's second layer and the preload). */
  videos: readonly MediaEl[];
  /** The sound pool; sounds beyond its size are not played. */
  audios: readonly MediaEl[];
  /** A clip's proxy; asks for it when it is not known yet. */
  source(clipId: string): SourceState;
  /** Holds the store's play clock while media loads. */
  setBuffering(on: boolean): void;
  /**
   * T5: sets a pool element's level, `gain` linear (may be above 1; preview/audioGraph.ts). Absent:
   * element.volume clamped to 1.
   */
  soundLevel?(el: MediaEl, gain: number, muted: boolean): void;
}

/** A sound the pool plays at a frame: the item, the second of its proxy's source, and its linear gain. */
export interface PoolSound {
  item: MediaItem | AudioItem;
  srcTime: number;
  gain: number;
}

/**
 * The sounds the audio pool plays at `frame` (docs/05 §9.2), in order: the frame's clip sounds that
 * are not a drawn layer's own (`skip`), then imported / SFX audio items under the playhead. Gains:
 * an audio item with `ctx` = gainAt(…) × master; otherwise item volume × the plan's fade × master.
 * Never a sound off speed 1 (the varispeed game-only sound has its own pass), never a missing file.
 */
export function poolSounds(
  p: Project,
  frame: number,
  sounds: readonly Sound[],
  skip: ReadonlySet<string>,
  master: number,
  ctx?: Ctx,
): PoolSound[] {
  let env: DbPoint[] | undefined;
  const envOf = (c: Ctx) => (env ??= duckEnvelope(p, c));
  const out: PoolSound[] = [];
  const seen = new Set<string>();
  for (const s of sounds) {
    if (skip.has(s.item.id) || s.speed !== 1) continue;
    if (s.item.kind === "audio" && s.item.speed !== 1) continue;
    if (ctx && isMissing(ctx, s.item)) continue;
    seen.add(s.item.id);
    const g = ctx && s.item.kind === "audio" ? gainAt(p, ctx, s.item, frame, envOf(ctx)) : volumeOfItem(s.item) * s.fade;
    out.push({ item: s.item, srcTime: s.srcTime, gain: master * g });
  }
  if (!ctx) return out;
  // Imported files and SFX (the preview plan has no sources, so it leaves them out): straight from
  // the project, heard over [start, end) at speed 1.
  const rate = srcRate(p);
  const hidden = new Set(p.tracks.filter((t) => t.hidden).map((t) => t.id));
  for (const it of p.items) {
    if (it.kind !== "audio" || !it.origin || seen.has(it.id) || skip.has(it.id)) continue;
    if (it.speed !== 1 || it.muted || hidden.has(it.trackId) || isMissing(ctx, it)) continue;
    if (!(frame >= it.start && frame < itemEnd(it))) continue;
    out.push({ item: it, srcTime: itemSrcAt(it, frame, rate), gain: master * gainAt(p, ctx, it, frame, envOf(ctx)) });
  }
  return out;
}

/** An audio item's source second at a timeline frame (speed 1). */
const itemSrcAt = (it: AudioItem, frame: number, rate: number) => it.srcIn + (frame - it.start) / rate;
/** An item's own volume (sounds only). */
const volumeOfItem = (it: Item) => (it.kind === "media" || it.kind === "audio" ? it.volume : 0);

/** Playing: a shown element further than this from the clock is seeked (seconds). */
export const SYNC_S = 0.12;
/** Paused: an element closer than this to the wanted time already shows that frame (seconds). */
export const STILL_S = 0.02;
/** HTMLMediaElement.readyState: a frame at the current time / enough to play on. */
const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
/** The code shown when an element cannot play its proxy (as review/Player.tsx). */
export const PLAY_FAILED = "FFMPEG_FAILED";

interface Slot {
  el: MediaEl;
  /** The proxy URL loaded (our own copy: el.src is resolved by the browser). */
  url: string | null;
  /** The element reported an error for this URL. */
  failed: boolean;
  /** Audio pool: the item this element plays. */
  owner: string | null;
}

/** An element the frame needs now, and where it must be. */
interface Need {
  slot: Slot;
  want: number;
  /** Paused: where the element sits (half a frame into the source frame the export picks). */
  still: number;
  /** A still (freeze frame): the element stays paused on `still` even while playing. */
  hold?: boolean;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Whether `b` carries on from `a` on the same proxy with no jump (a split, or the clip's next part). */
function continues(p: Project, a: PictureItem, b: PictureItem): boolean {
  if (a.kind !== "media" || b.kind !== "media") return false;
  return b.clipId === a.clipId && b.start === itemEnd(a) && Math.abs(b.srcIn - itemTimeAt(p, a, itemEnd(a))) < 1 / srcRate(p);
}

/** An element's playbackRate for a speed (browsers take 0.0625 … 16; a still keeps 1 and never plays). */
const rateFor = (speed: number) => (speed > 0 ? Math.min(16, Math.max(0.0625, speed)) : 1);
/** A picture item's own sound volume (a still has none). */
const volumeOf = (it: PictureItem) => (it.kind === "media" ? it.volume : 0);

const quiet = () => undefined;

/** Plays the frame at the store's clock on two video elements and an audio pool (see the file comment). */
export class PreviewDeck {
  private readonly video: Slot[];
  private readonly audio: Slot[];
  private shown: number | null = null;
  private last: DeckInput | null = null;
  private buffering = false;
  private nextMemo: { project: Project; current: string | null; next: NextPicture | null } | null = null;
  private slotsNow: LayerSlot[] = [];

  constructor(private readonly deps: DeckDeps) {
    const slot = (el: MediaEl): Slot => ({ el, url: null, failed: false, owner: null });
    this.video = deps.videos.map(slot);
    this.audio = deps.audios.map(slot);
  }

  /** Brings the elements in line with `input` (default: the last input, after a media event). */
  sync(input?: DeckInput): DeckView {
    const inp = input ?? this.last;
    if (!inp || this.video.length < 2) return { shown: null, loading: false, error: null };
    const prev = this.last;
    this.last = inp;
    const { project: p, playing } = inp;
    const frame = Math.max(0, inp.playhead);
    // Playing on from the last pass (not a jump): at a cut the outgoing clip may stay up a moment.
    const runOn = playing && prev !== null && prev.playing && prev.project === p && frame >= prev.playhead && frame - prev.playhead <= srcRate(p) / 2;
    // Paused elements aim half a frame in, and count as there within 0.4 frame (and STILL_S).
    const half = 0.5 / srcRate(p);
    const still = Math.min(STILL_S, 0.4 / srcRate(p));
    // A picture's paused time: half a frame into srcFrame = floor(t × num / den + 1e−6), the frame the
    // export picks (plan.ts, docs/05 §8.3). VOD second + half a frame rounded instead, one frame
    // ahead whenever t is past mid-frame: a srcIn off the frame grid, speeds 0.5 / 1.5 (join gate).
    const rate = rateOfProject(p);
    const pausedAt = (t: number, t0: number) => seekTimeOf(srcFrameOf(t, rate), rate) - t0;
    const view = resolveFrame(p, frame);
    // The plan's source frame per layer (a ramp's frame-pick list, a still's frame): paused seeks use it.
    const frameOf = new Map(view.layers.map((l) => [l.item.id, l.srcFrame] as const));
    const pausedFor = (id: string, t: number, t0: number) => {
      const sf = frameOf.get(id);
      return sf === undefined ? pausedAt(t, t0) : seekTimeOf(sf, rate) - t0;
    };
    const pic = view.picture;
    const audible = new Set(view.sounds.map((s) => s.item.id));
    const fadeOf = new Map(view.sounds.map((s) => [s.item.id, s.fade] as const));
    const layerIds = new Set(view.layers.map((l) => l.item.id));
    const slotsNow: LayerSlot[] = [];
    const needs: Need[] = [];
    const used = new Set<Slot>();
    // The picture's proxy is not known yet / a sound's proxy is not known yet (both hold the clock).
    let loading = false;
    let soundWait = false;
    let error: DeckView["error"] = null;

    // The picture's proxy is asked for first; the next picture's only once that one is ready (or
    // failed): the engine makes one proxy at a time, and the first request takes its slot.
    const picSt = pic ? this.deps.source(pic.item.clipId) : null;
    // The next picture: preloaded unless it carries on from this one on the same element.
    let after = this.nextOf(p, frame, pic?.item ?? null);
    // Inside a transition window the next picture is often the other layer, already on an element:
    // then the next clip to come is preloaded instead (nextLayersAt).
    if (after && layerIds.has(after.item.id)) {
      const nl = nextLayersAt(p, frame);
      const f = nl?.fresh.find((l) => !layerIds.has(l.item.id));
      after = nl && f ? { item: f.item, frame: nl.frame, srcTime: f.srcTime } : null;
    }
    const next = after && !(pic && after.frame === itemEnd(pic.item) && continues(p, pic.item, after.item)) ? after : null;
    const nextSt = next && picSt?.state !== "loading" ? this.deps.source(next.item.clipId) : null;

    // The picture.
    let target: number | null = null;
    let picImage: string | undefined;
    if (pic && picSt) {
      if (picSt.state === "image") picImage = picSt.url;
      else if (picSt.state === "loading") loading = true;
      else if (picSt.state === "error") error = { clipId: pic.item.clipId, code: picSt.code };
      else {
        const still = pic.item.kind === "still";
        const at = pausedFor(pic.item.id, pic.srcTime, picSt.source.t0);
        const want = still ? at : pic.srcTime - picSt.source.t0;
        const speed = itemSpeedAt(p, pic.item, frame);
        target = this.pickVideo(picSt.source.url, want, nextSt?.state === "ready" ? nextSt.source.url : null);
        const slot = this.video[target];
        this.load(slot, picSt.source.url, at);
        if (slot.failed) {
          error = { clipId: pic.item.clipId, code: PLAY_FAILED };
          target = null;
        } else {
          if (slot.el.playbackRate !== rateFor(speed)) slot.el.playbackRate = rateFor(speed);
          // The one sound rule (docs/05 §9): the mixed (voice) sound is muted on every frame whose speed ≠ 1.
          const hear = audible.has(pic.item.id) && speed === 1;
          this.level(slot.el, hear ? inp.volume * volumeOf(pic.item) * (fadeOf.get(pic.item.id) ?? 1) : 0, inp.muted || !hear);
          needs.push({ slot, want, still: at, hold: still });
          used.add(slot);
        }
      }
    }
    if (pic) slotsNow.push({ itemId: pic.item.id, clipId: pic.item.clipId, slot: target, ready: false, srcTime: pic.srcTime, ...(picImage ? { image: picImage } : {}) });

    // A transition's other layer, on another element, in step with the picture.
    let layerWait = false;
    for (const l of view.layers) {
      if (pic && l.item.id === pic.item.id) continue;
      const st = picSt?.state === "loading" ? null : this.deps.source(l.item.clipId);
      const entry: LayerSlot = { itemId: l.item.id, clipId: l.item.clipId, slot: null, ready: false, srcTime: l.srcTime };
      slotsNow.push(entry);
      if (!st || st.state === "loading") {
        layerWait = true;
        continue;
      }
      if (st.state === "error") continue;
      if (st.state === "image") {
        entry.image = st.url;
        continue;
      }
      const lstill = l.item.kind === "still";
      const at = pausedFor(l.item.id, l.srcTime, st.source.t0);
      const want = lstill ? at : l.srcTime - st.source.t0;
      const i = this.pickLayer(st.source.url, want, used, nextSt?.state === "ready" ? nextSt.source.url : null);
      if (i === null) continue;
      const slot = this.video[i];
      this.load(slot, st.source.url, at);
      if (slot.failed) continue;
      if (slot.el.playbackRate !== rateFor(l.speed)) slot.el.playbackRate = rateFor(l.speed);
      const hear = audible.has(l.item.id) && l.speed === 1;
      this.level(slot.el, hear ? inp.volume * volumeOf(l.item) * (fadeOf.get(l.item.id) ?? 1) : 0, inp.muted || !hear);
      needs.push({ slot, want, still: at, hold: lstill });
      used.add(slot);
      entry.slot = i;
    }

    // The next picture, on the other element (never on the one still showing while the target loads).
    if (next && nextSt?.state === "ready") {
      const pre = this.preloadSlot(target, nextSt.source.url, used);
      const keepShown = pre === this.shown && target !== null && !this.canShow(this.video[target], true);
      if (pre !== null && !keepShown && !used.has(this.video[pre])) {
        const slot = this.video[pre];
        const want = pausedAt(next.srcTime, nextSt.source.t0);
        this.load(slot, nextSt.source.url, want);
        slot.el.muted = true;
        if (!slot.el.paused) slot.el.pause();
        this.seek(slot.el, want, still);
        used.add(slot);
      }
    }

    // Sounds that are not a drawn layer's own (those play on its video element), on the audio pool.
    const onVideo = new Set(slotsNow.filter((l) => l.slot !== null).map((l) => l.itemId));
    if (pic) onVideo.add(pic.item.id);
    const sounds = poolSounds(p, frame, view.sounds, onVideo, inp.volume, inp.ctx);
    const ids = new Set(sounds.map((s) => s.item.id));
    const free = this.audio.filter((a) => a.owner === null || !ids.has(a.owner));
    for (const s of sounds) {
      const slot = this.audio.find((a) => a.owner === s.item.id) ?? free.shift();
      if (!slot) break;
      slot.owner = s.item.id;
      const st = this.deps.source(s.item.clipId);
      if (st.state === "loading") {
        soundWait = true;
        continue;
      }
      if (st.state === "error" || st.state === "image") continue;
      const want = s.srcTime - st.source.t0;
      this.load(slot, st.source.url, want + half);
      if (slot.failed) continue;
      if (slot.el.playbackRate !== 1) slot.el.playbackRate = 1;
      if (slot.el.preservesPitch === false) slot.el.preservesPitch = true;
      this.soundLevel(slot.el, s.gain, inp.muted);
      needs.push({ slot, want, still: want + half });
      used.add(slot);
    }

    // Game-only sounds of varispeed clips (docs/05 §9): the game-only proxy at the clip's speed, pitch
    // following it. No game-only proxy (no separate mic track): those frames stay silent.
    for (const s of view.game) {
      const key = `game:${s.item.id}`;
      const st = this.deps.source(s.item.clipId);
      if (st.state !== "ready" || !st.source.gameUrl) continue;
      const slot = this.audio.find((a) => a.owner === key) ?? this.audio.find((a) => !used.has(a) && (a.owner === null || !ids.has(a.owner)));
      if (!slot || used.has(slot)) continue;
      slot.owner = key;
      const want = s.srcTime - st.source.t0;
      this.load(slot, st.source.gameUrl, want);
      if (slot.failed) continue;
      if (slot.el.preservesPitch !== false) slot.el.preservesPitch = false;
      if (slot.el.playbackRate !== rateFor(s.speed)) slot.el.playbackRate = rateFor(s.speed);
      this.soundLevel(slot.el, inp.volume * volumeOfItem(s.item) * s.fade, inp.muted);
      needs.push({ slot, want, still: want });
      used.add(slot);
    }

    // Alignment, then play together or wait together. Playing, an element (one about to start too,
    // such as the preloaded next clip taking over at a cut) is left alone within SYNC_S of the clock:
    // re-seeking the preloaded one by half a frame held the clock at the cut (R1-7).
    for (const n of needs) {
      this.seek(n.slot.el, playing && !n.hold ? n.want : n.still, playing && !n.hold ? SYNC_S : still);
    }
    const ready = !loading && !soundWait && !layerWait && needs.every((n) => this.canShow(n.slot, playing && !n.hold));
    const held = playing && !ready && error === null;
    for (const n of needs) {
      if (playing && ready && !n.hold) {
        if (n.slot.el.paused) n.slot.el.play().catch(quiet);
      } else if (!n.slot.el.paused) n.slot.el.pause();
    }
    for (const s of [...this.video, ...this.audio]) {
      if (used.has(s)) continue;
      if (!s.el.paused) s.el.pause();
      if (this.audio.includes(s)) s.owner = null;
    }
    this.setBuffering(held);

    // Which element is visible. With no element for the picture (a gap, its proxy still being made,
    // or an error) none is, and after a jump an element holding another clip goes down while the
    // picture's element loads: it would show that clip as if it were the one at the playhead
    // (REAL-8); the clip's own picture shows instead. The same clip stays up while its element
    // seeks, and playing on across a cut keeps the outgoing clip up until the next one has a frame.
    if (!pic || target === null) this.shown = null;
    else if (target !== this.shown && this.canShow(this.video[target], false)) this.shown = target;
    else if (this.shown !== null && this.video[this.shown].url === null) this.shown = null;
    else if (this.shown !== null && !runOn && this.video[this.shown].url !== this.video[target].url) this.shown = null;
    const settled = target !== null && this.shown === target && this.canShow(this.video[target], false);
    for (const l of slotsNow) l.ready = l.image !== undefined || (l.slot !== null && this.canShow(this.video[l.slot], false));
    this.slotsNow = slotsNow;
    return { shown: this.shown, loading: (!!pic && !error && !settled && !picImage) || held, error, ...(picImage ? { image: picImage } : {}) };
  }

  /**
   * The layers drawn at the last sync, bottom first as the plan draws them (a transition: the
   * picture and its other layer), with the element holding each.
   */
  layerSlots(): readonly LayerSlot[] {
    return this.slotsNow;
  }

  /** An element reported a media error: its proxy cannot be played (shown with Retry). */
  failed(el: MediaEl): void {
    const slot = [...this.video, ...this.audio].find((s) => s.el === el);
    if (slot && slot.url !== null) slot.failed = true;
  }

  /** Retry: elements holding this proxy URL (or all, with no URL) load it again. */
  reset(url?: string): void {
    for (const s of [...this.video, ...this.audio]) {
      if (url !== undefined && s.url !== url) continue;
      s.failed = false;
      s.url = null;
    }
  }

  /** Stops every element and lets the clock run. */
  dispose(): void {
    for (const s of [...this.video, ...this.audio]) {
      s.el.pause();
      s.el.removeAttribute("src");
      s.el.load();
      s.url = null;
      s.owner = null;
    }
    this.shown = null;
    this.slotsNow = [];
    this.setBuffering(false);
  }

  private setBuffering(on: boolean): void {
    if (on === this.buffering) return;
    this.buffering = on;
    this.deps.setBuffering(on);
  }

  /**
   * The video element for a proxy at a time: one that holds it (nearest the time), else the hidden
   * one (with nothing shown: the one not holding the next picture, `avoid`).
   */
  private pickVideo(url: string, want: number, avoid: string | null): number {
    let best: number | null = null;
    for (let i = 0; i < this.video.length; i++) {
      const s = this.video[i];
      if (s.url !== url || s.failed) continue;
      if (best === null) {
        best = i;
        continue;
      }
      const d = Math.abs(s.el.currentTime - want);
      const b = Math.abs(this.video[best].el.currentTime - want);
      if (d < b - SYNC_S || (Math.abs(d - b) <= SYNC_S && i === this.shown)) best = i;
    }
    if (best !== null) return best;
    // Two elements: the one not shown (T2). More: a hidden one not holding the next picture.
    const hidden = this.video.map((_, i) => i).filter((i) => i !== this.shown);
    const free = hidden.find((i) => this.video[i].url === null || this.video[i].url !== avoid);
    if (this.shown !== null) return this.video.length === 2 ? hidden[0] : (free ?? hidden[0]);
    return this.video[0].url !== null && this.video[0].url === avoid ? 1 : (free ?? 0);
  }

  /**
   * The element for a transition's other layer: one not used yet holding its proxy (nearest the
   * time), else a free one (not the one shown, not the one holding the next picture when another
   * is free).
   */
  private pickLayer(url: string, want: number, used: Set<Slot>, avoid: string | null): number | null {
    const open = this.video.map((_, i) => i).filter((i) => !used.has(this.video[i]));
    const holding = open.filter((i) => this.video[i].url === url && !this.video[i].failed);
    if (holding.length) return holding.reduce((a, b) => (Math.abs(this.video[b].el.currentTime - want) < Math.abs(this.video[a].el.currentTime - want) ? b : a));
    const notShown = open.filter((i) => i !== this.shown);
    return notShown.find((i) => this.video[i].url !== avoid || avoid === null) ?? notShown[0] ?? null;
  }

  /** The element the next picture preloads on (two elements: the one not targeted, as T2). */
  private preloadSlot(target: number | null, url: string, used: Set<Slot>): number | null {
    if (this.video.length === 2) return target !== null ? 1 - target : this.shown !== null ? 1 - this.shown : 1;
    const skip = target !== null ? target : this.shown;
    const open = this.video.map((_, i) => i).filter((i) => i !== skip && !used.has(this.video[i]));
    return open.find((i) => this.video[i].url === url) ?? open.find((i) => i !== this.shown) ?? open[0] ?? null;
  }

  private load(slot: Slot, url: string, want: number): void {
    if (slot.url === url) return;
    slot.url = url;
    slot.failed = false;
    slot.el.src = url;
    slot.el.currentTime = Math.max(0, want);
  }

  private seek(el: MediaEl, want: number, tolerance: number): void {
    if (el.seeking) return;
    if (Math.abs(el.currentTime - want) > tolerance) el.currentTime = Math.max(0, want);
  }

  /** A pool element's level: the graph's when there is one, else element.volume clamped to 1. */
  private soundLevel(el: MediaEl, gain: number, muted: boolean): void {
    if (this.deps.soundLevel) this.deps.soundLevel(el, gain, muted);
    else this.level(el, gain, muted);
  }

  private level(el: MediaEl, volume: number, muted: boolean): void {
    const v = clamp01(volume);
    if (Math.abs(el.volume - v) > 1e-3) el.volume = v;
    if (el.muted !== muted) el.muted = muted;
  }

  /** An element has the wanted frame (playing: and data to play on), and is not seeking. */
  private canShow(slot: Slot, playing: boolean): boolean {
    return !slot.failed && !slot.el.seeking && slot.el.readyState >= (playing ? HAVE_FUTURE_DATA : HAVE_CURRENT_DATA);
  }

  /** nextPictureAt, computed again only when the project or the current picture changes. */
  private nextOf(p: Project, frame: number, current: PictureItem | null): NextPicture | null {
    const m = this.nextMemo;
    const id = current?.id ?? null;
    if (m && m.project === p && m.current === id && (id !== null || m.next === null || m.next.frame >= frame)) return m.next;
    const next = nextPictureAt(p, frame);
    this.nextMemo = { project: p, current: id, next };
    return next;
  }
}
