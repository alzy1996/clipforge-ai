/**
 * The editor's state (docs/05 §7): the open project and its undo history, the selection, the
 * playhead and its play clock, the timeline view (zoom, scroll, snap), the clipboard and autosave.
 *
 * Every edit goes through `apply`: a model operation (model/ops.ts, transitions.ts, captions.ts) that
 * cannot apply returns the same project, which adds no undo step and saves nothing. Each change is
 * then settled (transitions.ts `settle`, docs/05 §8.2): transitions follow their clip, lengths fit
 * the room, and any transition that no longer has a cut is dropped and counted in `dropped` (the
 * screen's Undo toast). Loading, a ctx refresh and undo / redo settle too, without an undo step. The store has no React in it:
 * `createEditorStore(deps)` makes one with an injected engine caller and frame clock (unit tests on
 * the fake engine); the app uses one instance, `useEditor`.
 */
import { create, type StateCreator } from "zustand";
import { createStore } from "zustand/vanilla";
import { EngineErr } from "../engine/client";
import type { ArgsOf, ClipRow, CommandName, ReplyOf, VodRow } from "../engine/types";
import { isKept } from "../review/why";
import { call } from "../state/actions";
import { buildProject, buildSources, validateProject, vodInfoOf } from "./model/build";
import { autoMontage, isUntouchedMontage, montageTitle, type MontageInput, type MontageOpts } from "./model/autoMontage";
import type { Lang } from "../i18n/i18n";
import { captionsToText as captionsToTextOp, setTextAnim as setTextAnimOp, setTextPlacement as setTextPlacementOp } from "./model/captions";
import { DEFAULT_TRANSITION_KIND, edgeMaxFrames, transMinFrames } from "./model/catalog";
import { emptyHistory, historyForSave, record, redo, undo, type History } from "./model/history";
import {
  addText,
  addTrack,
  deleteItems,
  detachSound,
  duplicateItems,
  insertClip,
  itemById,
  itemEnd,
  mainTrack,
  nextCut,
  pasteItems,
  prevCut,
  projectFrames,
  removeTrack,
  setAspect,
  setItemProps,
  setSpeed,
  setTrackFlag,
  splitItems,
  trackById,
  type ItemPatch,
} from "./model/ops";
import { DEFAULT_FPS, ZOOM_DEFAULT, clampZoom, fitZoom, fpsOf, rateOf, srcRate, zoomAround } from "./model/time";
import {
  EDGE_IN,
  EDGE_OUT,
  addTransition as addTransitionOp,
  entityById,
  mainOrder,
  removeTransitions as removeTransitionsOp,
  setEdgeFade as setEdgeFadeOp,
  setTransition,
  settle,
  transitionById,
  transitionLimits,
  useOnEveryCut as useOnEveryCutOp,
  type AddWhy,
} from "./model/transitions";
import {
  addAsset as addAssetOp,
  assetSources,
  catalogSfx,
  moveVolPoint as moveVolPointOp,
  removeVolPoint as removeVolPointOp,
  setAudio as setAudioOp,
  setVolLine as setVolLineOp,
  setVolPoint as setVolPointOp,
  type AudioPatch,
} from "./model/audio";
import type {
  AssetInfo,
  SourceInfo,
  SpeechSpan,
  Aspect,
  ColorAdjust,
  CropRect,
  Ctx,
  Ease,
  Fit916,
  Item,
  KeyProp,
  Placement,
  Project,
  RampPoint,
  StickerCount,
  StickerShape,
  TextAnim,
  TrackKind,
  Transform,
  Word,
} from "./model/types";
import {
  addEffect as addEffectOp,
  addSticker as addStickerOp,
  clearKeys as clearKeysOp,
  facecamPip as facecamPipOp,
  freezeFrame as freezeFrameOp,
  moveKey as moveKeyOp,
  rampPreset,
  removeKey as removeKeyOp,
  setColor as setColorOp,
  setCrop as setCropOp,
  setEffect as setEffectOp,
  setFit9x16 as setFit9x16Op,
  setKey as setKeyOp,
  setKeyEase as setKeyEaseOp,
  setPropAt as setPropAtOp,
  setRadius as setRadiusOp,
  setRamp as setRampOp,
  setSticker as setStickerOp,
  setTransform as setTransformOp,
  toggleKeysAt,
  zoomPunch as zoomPunchOp,
} from "./model/visual";

// T4 selectors (docs/05 §9.1 store contract): pure functions of an item / the project.
export { evalKeys, evalProp, evalTransform, ease, isAnimated, keyPropsOf, keysOf, propLimits, baseProp } from "./model/keys";
export { framesOver, isVarispeed, speedAt, speedMap, srcFrames, srcTimeAt, srcEndOf, rampCurve } from "./model/timeMap";
export { countAt } from "./model/ops";
export { isRamped, rampPreset, STICKER_SHAPES } from "./model/visual";
export { EFFECT_KINDS, EFFECT_TILES, LOOKS, PIP, RAMP_PRESETS, STICKERS, STICKER_SIZE, ZOOM_PUNCH, effectKind, isLook, stickerDef } from "./model/catalogT4";

// T5 selectors (docs/05 §9.2 store contract): pure functions of the project, ctx and an item.
export {
  DUCK,
  IMAGE_DEFAULT_S,
  MUSIC,
  SFX_KINDS,
  SFX_VARIANTS,
  audibleRange,
  assetSource,
  catalogSfx,
  dbToGain,
  defaultMusicDb,
  defaultMusicVolume,
  duckDefault,
  duckEnvelope,
  envDbAt,
  gainAt,
  gainEnvelope,
  gainToDb,
  isMissing,
  missingIds,
  sfxId,
  speechFrames,
  volDbAt,
} from "./model/audio";
export type { AudioPatch, DbPoint } from "./model/audio";

// Selectors packages D and E read with the store's project (docs/05 §8.2 store contract).
export { cuts, cutNear, cutAtPointer, entityById, transitionAt, transitionWindow, edgeWindows, EDGE_IN, EDGE_OUT } from "./model/transitions";
export type { Cut, Entity, AddWhy } from "./model/transitions";
// T6 (docs/05 §9.3): Auto Montage's contract for the options sheet.
export { DEFAULT_MONTAGE_OPTS, MONTAGE, montageTitle } from "./model/autoMontage";
export type { MontageOpts, MontageOrder } from "./model/autoMontage";
import { createAutosaver, saveFailedToast, type SaveSnapshot, type SaveState } from "./persist";

export type EditorStatus = "idle" | "loading" | "ready" | "empty" | "error";
export type SelectMode = "set" | "add" | "toggle";

/** Calls one engine command (actions.ts `call` in the app; the fake engine's client in tests). */
export type Caller = <C extends CommandName>(cmd: C, args: ArgsOf<C>) => Promise<ReplyOf<C>>;

/** What the store needs from outside. */
export interface EditorDeps {
  call: Caller;
  /** Runs `cb` on the next animation frame with a millisecond time; returns a cancel function. */
  frame?: (cb: (nowMs: number) => void) => () => void;
  /** Milliseconds clock for coalescing edits (Date.now in the app). */
  now?: () => number;
  /** Shows a failed save (the app: a toast with Retry). */
  onSaveError?: (error: EngineErr, retry: () => void) => void;
  /** Autosave quiet time (persist.ts SAVE_DELAY_MS by default). */
  saveDelayMs?: number;
}

/** Autosave state for the top bar. */
export interface SaveInfo {
  state: SaveState;
  /** The engine's rev of the newest save (0 = never saved). */
  rev: number;
  error?: EngineErr;
}

/** Options of `apply`. */
export interface ApplyOptions {
  /** The selection after the change (default: the old one without items that are gone). */
  select?: readonly string[];
  /** Consecutive changes with the same key within COALESCE_MS make ONE undo step (sliders, typing). */
  coalesceKey?: string;
}

/** Transitions that settle removed (their clips no longer touch): the screen shows one Undo toast per new `seq`. */
export interface DroppedSignal {
  /** How many were removed by the latest change. */
  n: number;
  /** Goes up by one per drop; 0 = none yet. */
  seq: number;
  /** True when the drop came with an undo step (an edit): Undo brings them back. False for a ctx refresh or undo / redo. */
  undo: boolean;
}

/** What `addTransition` did: the transition's id (new, or the cut's own after a swap), or why not. */
export type AddTransitionOutcome =
  | { id: string; clamped?: { want: number; got: number } }
  | { why: AddWhy | "notReady"; fits?: number };

/** What `captionsToText` did: the new text items, or why there are none. */
export type CaptionsOutcome = { ids: string[]; why?: "noWords" | "notReady" | "error"; error?: EngineErr };

/**
 * What `applyAutoMontage` did: "done" (one undo step; `songEnd` = the frame the song ends at when it is
 * shorter than the montage, for the note), "needsConfirm" (the project has edits: ask "Replace your
 * timeline? Undo brings it back." and call again with confirm), "unchanged" (the same timeline again:
 * no undo step), "noClips" (no kept clip to build from) or "notReady".
 */
export type AutoMontageOutcome =
  | { state: "done"; songEnd: number | null }
  | { state: "needsConfirm" | "unchanged" | "noClips" | "notReady" };

/** Undo coalesce keys of the T3 edits (docs/05 §8.2): pass them for sliders, stretches and repeated keys. */
export const COALESCE = {
  transDur: (id: string) => `trans:${id}:dur`,
  fade: (side: "in" | "out") => `fade:${side}`,
  anim: (id: string, side: "in" | "out") => `anim:${id}:${side}`,
  /** T4: a drag / slider of one property (keyed or base) of one item. */
  prop: (id: string, prop: string) => `prop:${id}:${prop}`,
  key: (id: string, prop: string, at: number) => `key:${id}:${prop}:${at}`,
  ramp: (id: string) => `ramp:${id}`,
  crop: (id: string) => `crop:${id}`,
  color: (id: string, field: string) => `color:${id}:${field}`,
  effect: (id: string, field: string) => `effect:${id}:${field}`,
  sticker: (id: string) => `sticker:${id}`,
  /** T5: a slider / drag of an audio field ("fadeIn", "fadeOut", "volume") of one item. */
  audio: (id: string, field: string) => `audio:${id}:${field}`,
  /** T5: a drag of one volume-line point (by the frame it started at). */
  vol: (id: string, at: number) => `vol:${id}:${at}`,
} as const;

/** Consecutive edits with the same coalesce key closer than this make one undo step. */
export const COALESCE_MS = 800;
/** One press of = / − changes the zoom by this factor. */
export const ZOOM_STEP = 1.25;
/** How far past the project's end the view can scroll, as a share of the viewport (room to drop). */
export const TAIL_SHARE = 0.5;
/** After the view pages while playing, the playhead sits this far from the left edge (px). */
export const FOLLOW_MARGIN_PX = 24;
/** The play clock never jumps more than this per frame (a hidden window pauses rAF). */
const MAX_STEP_S = 0.25;

export interface EditorState {
  status: EditorStatus;
  /** Why loading failed (status "error"). */
  error: EngineErr | null;
  jobId: string | null;
  /** The scan's recording (fps, duration, name); null when vod.list does not have it. */
  vod: VodRow | null;
  /** clips.list rows of the scan (the media panel; thumbs and names on the timeline). */
  clips: ClipRow[];
  ctx: Ctx;
  project: Project | null;
  history: History<Project>;
  /** Selected ids, in the order they were selected: items, transitions ("x<n>") and set edge fades ("edge:in" / "edge:out"). */
  selection: string[];
  /** Frames; fractional while playing. */
  playhead: number;
  playing: boolean;
  /** Set by the preview while its video loads: the play clock holds. */
  buffering: boolean;
  /** Pixels per second of timeline. */
  zoom: number;
  /** Pixels the lanes are scrolled to the right. */
  scrollX: number;
  /** Width of the lanes' visible area in px, measured by the timeline (0 until it is shown). */
  viewport: number;
  /** The first-open fit waits for the timeline to measure its width. */
  fitPending: boolean;
  snapOn: boolean;
  /** Copied items (Ctrl+C / Ctrl+X); kept across projects (clips of another scan are skipped on paste). */
  clipboard: Item[];
  /** Exact source rate (frames per second, srcRate) of the scan the clipboard was copied in (a paste keeps the items' seconds). */
  clipboardFps: number;
  /** The kind X and a click add: the last one added or swapped to (Crossfade at first). */
  lastTransitionKind: string;
  /** Transitions removed because their clips no longer touch (docs/05 §8.2 "Every drop"). */
  dropped: DroppedSignal;
  save: SaveInfo;
  /**
   * "rebuilt": the scan's saved project could not be opened (damaged, or made by a newer version), so
   * it was rebuilt from the kept clips; the first save asks the engine to keep the old one as a
   * backup. The screen tells the user, then calls clearNotice().
   */
  notice: "rebuilt" | null;
}

export interface EditorActions {
  /** Opens the project of a scan (clips.list + job.status + vod.list + project.get). */
  load(jobId: string): Promise<void>;
  /** Runs a model operation on the project; true when it changed something (one undo step). */
  apply(fn: (p: Project) => Project, opts?: ApplyOptions): boolean;
  undo(): void;
  redo(): void;
  select(ids: readonly string[], mode?: SelectMode): void;
  /** Every item that is not on a locked track. */
  selectAll(): void;
  clearSelection(): void;
  /** Moves the playhead, kept within 0 … the project's end. */
  setPlayhead(frame: number): void;
  play(): void;
  pause(): void;
  toggle(): void;
  setBuffering(on: boolean): void;
  /** Playhead to the previous (-1) or next (1) cut. */
  seekCut(dir: -1 | 1): void;
  /** Zoom (px per second) keeping the time under `anchorPx` in place (default: the playhead, or the middle). */
  setZoom(pxPerSec: number, anchorPx?: number): void;
  /** Shows the whole project (default: in the measured viewport). */
  fit(viewportPx?: number): void;
  setScrollX(px: number): void;
  /** The timeline measured its lanes' width. */
  setViewport(px: number): void;
  toggleSnap(): void;
  copy(): void;
  cut(): void;
  paste(): void;
  duplicate(): void;
  /**
   * Splits the selected items under the playhead, or every item under it when none of them is.
   * False when nothing could split (see canSplitAtPlayhead: the Split buttons are then disabled).
   */
  splitAtPlayhead(): boolean;
  deleteSelection(closeGap: boolean): void;
  /** A new text item (the given words) at the playhead; it becomes the selection. */
  addTextAtPlayhead(text: string): void;
  addTrack(kind: TrackKind): void;
  setTrackFlag(trackId: string, flag: "hidden" | "locked", value: boolean): void;
  removeTrack(trackId: string): void;
  /**
   * Adds a scanned clip (default: at the end of MEDIA 1); it becomes the selection. Returns the new
   * item's id, or null when it cannot go there (e.g. the track is locked) so the caller can say so.
   */
  insertClip(clipId: string, trackId?: string, at?: number | "end"): string | null;
  detachSound(id: string): void;
  setSpeed(id: string, speed: number, opts?: { coalesceKey?: string }): void;
  setItemProps(id: string, patch: ItemPatch, opts?: { coalesceKey?: string }): void;
  setAspect(aspect: Aspect): void;
  /** Rebuilds the project from the kept clips (one undo step; the confirm is the caller's). */
  startOver(): void;
  /** Saves the newest change now (and any scan left with unsaved changes); resolves when the saves have ended. */
  flushSave(): Promise<void>;
  /** The screen has told the user about `notice`. */
  clearNotice(): void;
  /**
   * Adds a transition of `kind` (default lastTransitionKind) on the cut after MEDIA 1 item `a`, or swaps
   * the kind of the one there; selects it and remembers the kind. `dur` (frames) = set by hand.
   */
  addTransition(a: string, kind?: string, dur?: number): AddTransitionOutcome;
  /** Another kind for a transition (its hand-set length stays, else the new kind's default); false when nothing changed. */
  swapTransitionKind(id: string, kind: string): boolean;
  /** A transition's length in frames, clamped to limitsFor(id); marks it set by hand. */
  setTransitionDur(id: string, frames: number, coalesceKey?: string): boolean;
  /** Removes transitions; "edge:in" / "edge:out" remove the edge fades. Not a drop (no toast). */
  removeTransitions(ids: readonly string[]): boolean;
  /** Copies a transition's kind and length onto every other cut; `skipped` = cuts with no room. */
  useOnEveryCut(id: string): { changed: boolean; skipped: number };
  /** Fade in from black / out to black in frames (clamped to 0.1 … 3 s); null removes it. */
  setEdgeFade(side: "in" | "out", frames: number | null, coalesceKey?: string): boolean;
  /** A text's In / Out animation ({kind, dur?}; no dur = the catalog default), or null for none. */
  setTextAnim(id: string, side: "in" | "out", anim: { kind: string; dur?: number } | TextAnim | null, coalesceKey?: string): boolean;
  /** Where a text sits in one aspect: 16:9 writes x, y, style.size; 9:16 writes at916. */
  setTextPlacement(id: string, aspect: Aspect, place: Partial<Placement>, coalesceKey?: string): boolean;
  /** Loads caption words (clip.words) of clips not loaded yet into ctx.words / ctx.captionPreset. */
  loadWords(clipIds: readonly string[]): Promise<void>;
  /** Word-by-word captions for MEDIA items (their words are loaded first); the new texts become the selection. */
  captionsToText(mediaIds: readonly string[]): Promise<CaptionsOutcome>;
  /**
   * Length limits (frames) by id: a transition, a set or unset edge fade, or a MEDIA 1 item (its end
   * cut, for a ghost chip). Null when it names none of these. max < min = no room.
   */
  limitsFor(id: string): { min: number; max: number } | null;

  // --- T4 (docs/05 §9.1) ------------------------------------------------------------------------
  /**
   * Sets one property of an item at timeline `frame` (default: the playhead): keys it there when the
   * property has keys, else sets its base value. "keyed" / "base" = what happened (the screen's first
   * keyed-drag toast), null = no change.
   */
  setPropAt(id: string, prop: KeyProp, v: number, opts?: { frame?: number; coalesceKey?: string }): "keyed" | "base" | null;
  /** Base values (no keys): tf of media / still / sticker, x / y / scale / rotation / opacity of a text, amount of an effect. */
  setTransform(id: string, patch: Partial<Transform> & { amount?: number }, coalesceKey?: string): boolean;
  /** K: keys `props` (default all of the kind's) of item `id` (default: the newest selected item) at the playhead; removes them when all are keyed there. */
  toggleKeys(id?: string, props?: readonly KeyProp[]): boolean;
  /** One key (local frames from the item's start): set / add, remove, ease, move; clear every key of a prop (or all). */
  setKey(id: string, prop: KeyProp, at: number, v: number, ease?: Ease, coalesceKey?: string): boolean;
  removeKey(id: string, prop: KeyProp, at: number): boolean;
  setKeyEase(id: string, prop: KeyProp, at: number, ease: Ease): boolean;
  moveKey(id: string, prop: KeyProp, from: number, to: number, coalesceKey?: string): boolean;
  clearKeys(id: string, prop?: KeyProp): boolean;
  /** Zoom punch on item `id` (default: the newest selected item) at the playhead; false when it does not fit. */
  zoomPunch(id?: string): boolean;
  /** A media item's speed ramp (null: back to its constant speed). */
  setRamp(id: string, ramp: readonly RampPoint[] | null, coalesceKey?: string): boolean;
  /** A Speed-tab preset ("slowmoHit", "speedUp", "rampIn") as the item's ramp. */
  applyRampPreset(id: string, presetId: string): boolean;
  /** Freeze frame at the playhead on media item `id` (default: the selected media item, else MEDIA 1's); selects the still. */
  freezeFrame(id?: string): string | null;
  /** A sticker at the playhead; selected. */
  addSticker(shape: StickerShape, color?: string): string | null;
  setSticker(id: string, patch: { shape?: StickerShape; color?: string; counts?: StickerCount[] | null }, coalesceKey?: string): boolean;
  /** An effect at the playhead on the FX track (made when missing); selected. */
  addEffect(fx: string): string | null;
  setEffect(id: string, patch: { fx?: string; amount?: number; params?: Record<string, number> }, coalesceKey?: string): boolean;
  setCrop(id: string, crop: Partial<CropRect> | null, coalesceKey?: string): boolean;
  setColor(id: string, patch: Partial<ColorAdjust> | null, coalesceKey?: string): boolean;
  setRadius(id: string, radius: number | null, coalesceKey?: string): boolean;
  setFit9x16(mode: Fit916): boolean;
  /** The facecam PiP preset: a muted copy of media item `id` on MEDIA 2, cropped, top-right; selected. */
  facecamPip(id: string, crop?: Partial<CropRect>): string | null;

  // --- T5 (docs/05 §9.2) ------------------------------------------------------------------------
  /**
   * What the engine knows about sound besides the clips: imported files and SFX (asset.list +
   * sfx.list rows, mapped to AssetInfo; replaces the whole list when given; the catalog's SFX are
   * always there), speech on the voice track (job.speech, VOD seconds) and the timeline's game
   * loudness (job.loudness, LUFS). Merged into ctx (assets become sources); the project is settled
   * against it with no undo step. Assets stay across scans; speech and loudness belong to the open scan.
   */
  setAudioCtx(patch: { assets?: readonly AssetInfo[]; speech?: readonly SpeechSpan[] | null; loudness?: number | null }): void;
  /**
   * Puts an imported file or SFX on the timeline (audio.ts addAsset): at `at` (default: the playhead),
   * on `trackId` or the default track; selected. Null when it cannot (unknown or missing asset, wrong
   * or locked track, no room on the given audio track).
   */
  addAsset(assetId: string, at?: number | "end", trackId?: string): string | null;
  /** An audio item's fades (frames), duck, volume, mute. */
  setAudio(id: string, patch: AudioPatch, coalesceKey?: string): boolean;
  /** Volume line: set / add a point (local frame, dB), remove one, move one (optionally to a new dB), on / off. */
  setVolPoint(id: string, at: number, gainDb: number, coalesceKey?: string): boolean;
  removeVolPoint(id: string, at: number): boolean;
  moveVolPoint(id: string, from: number, to: number, gainDb?: number, coalesceKey?: string): boolean;
  setVolLine(id: string, on: boolean): boolean;

  // --- T6 (docs/05 §9.3) ------------------------------------------------------------------------
  /**
   * Auto Montage (model/autoMontage.ts): loads the kept clips' caption words (a failure: no captions),
   * then replaces the timeline as ONE undo step. When the project has edits (it is neither the
   * first-open build nor an untouched montage) and `confirm` is not set, nothing changes and the
   * outcome is "needsConfirm". The title is typed from strings.json in `lang` (montageTitle, {game}
   * from the recording's game); the song's beats come from its asset row (`beats`).
   */
  applyAutoMontage(opts: MontageOpts & { lang: Lang; confirm?: boolean }): Promise<AutoMontageOutcome>;

  /** Stops the clock and the autosave timer (tests). */
  dispose(): void;
}

export type EditorStore = EditorState & EditorActions;

/** Before any scan: only the catalog's SFX (made in code, always there). */
const NO_CTX: Ctx = { sources: assetSources(catalogSfx()), assets: assetMap(catalogSfx()) };

/** Asset rows by id, the catalog's SFX first (an sfx.list row of the same id replaces its entry). */
function assetMap(rows: readonly AssetInfo[]): Record<string, AssetInfo> {
  const out: Record<string, AssetInfo> = {};
  for (const a of catalogSfx()) out[a.id] = a;
  for (const a of rows) if (a && typeof a.id === "string" && a.id) out[a.id] = { ...a };
  return out;
}

/** The scanned clips' sources of a ctx (every source that is not an asset). */
function clipSources(ctx: Ctx): Record<string, SourceInfo> {
  const out: Record<string, SourceInfo> = {};
  for (const [id, src] of Object.entries(ctx.sources)) if (src.kind === "clip") out[id] = src;
  return out;
}

const isFiniteNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Speech spans made legal: finite, t1 > t0, sorted, overlaps merged. */
function normSpeech(raw: readonly SpeechSpan[]): SpeechSpan[] {
  const spans = raw.filter((x) => x && isFiniteNum(x.t0) && isFiniteNum(x.t1) && x.t1 > x.t0).map((x) => ({ t0: x.t0, t1: x.t1 }));
  spans.sort((a, b) => a.t0 - b.t0);
  const out: SpeechSpan[] = [];
  for (const sp of spans) {
    const last = out[out.length - 1];
    if (last && sp.t0 <= last.t1) last.t1 = Math.max(last.t1, sp.t1);
    else out.push(sp);
  }
  return out;
}

function initialState(): EditorState {
  return {
    status: "idle",
    error: null,
    jobId: null,
    vod: null,
    clips: [],
    ctx: NO_CTX,
    project: null,
    history: emptyHistory<Project>(),
    selection: [],
    playhead: 0,
    playing: false,
    buffering: false,
    zoom: ZOOM_DEFAULT,
    scrollX: 0,
    viewport: 0,
    fitPending: false,
    snapOn: true,
    clipboard: [],
    clipboardFps: DEFAULT_FPS,
    lastTransitionKind: DEFAULT_TRANSITION_KIND,
    dropped: { n: 0, seq: 0, undo: false },
    save: { state: "saved", rev: 0 },
    notice: null,
  };
}

/**
 * Whether Split (S, Ctrl+B, the Split buttons) can split anything now: a selected item under the
 * playhead, or any unlocked item under it, with MIN_ITEM_FRAMES on both sides. The Split buttons
 * use it to show themselves disabled instead of doing nothing.
 */
export function canSplitAtPlayhead(s: Pick<EditorState, "project" | "selection" | "playhead">): boolean {
  if (!s.project) return false;
  const at = Math.round(s.playhead);
  return splitItems(s.project, splitTargets(s.project, s.selection, at), at).project !== s.project;
}

/** The selected items under `at`, or null (= every item under it) when none of them is. */
function splitTargets(p: Project, selection: readonly string[], at: number): string[] | null {
  const under = selection.filter((id) => {
    const it = itemById(p, id);
    return it !== undefined && it.start < at && at < itemEnd(it);
  });
  return under.length ? under : null;
}

const unique = (ids: readonly string[]) => [...new Set(ids)];
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** A saved undo history, each step checked like a project from disk; broken steps are dropped. */
function readHistory(raw: unknown, ctx: Ctx, jobId: string): History<Project> {
  const h = emptyHistory<Project>();
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { past?: unknown }).past)) return h;
  const past: Project[] = [];
  for (const step of (raw as { past: unknown[] }).past) {
    const p = validateProject(step, ctx);
    if (p && p.jobId === jobId) past.push(p);
  }
  return { ...h, past: past.slice(-h.limit) };
}

/** The default frame clock: requestAnimationFrame in a window, a 16 ms timer elsewhere. */
function animationFrame(cb: (nowMs: number) => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(cb);
    return () => cancelAnimationFrame(id);
  }
  const t = setTimeout(() => cb(Date.now()), 16);
  return () => clearTimeout(t);
}

/** The store's state and actions for these deps (shared by `useEditor` and `createEditorStore`). */
function editorCreator(deps: EditorDeps): StateCreator<EditorStore> {
  return (set, get) => {
    const frame = deps.frame ?? animationFrame;
    const now = deps.now ?? Date.now;
    let loadSeq = 0;
    let stopClock: (() => void) | null = null;
    let lastEdit: { key: string; t: number } | null = null;
    // Scans left while their newest change was not saved (it failed or was still on its way): the
    // project and history stay here until a save of exactly that project gets through, and coming
    // back to the scan opens them instead of the older saved row (PERSIST-2).
    const unsaved = new Map<string, { project: Project; history: History<Project> }>();
    // Scans whose saved project could not be opened: their next save keeps the old row as a backup.
    const backupNext = new Set<string>();

    /** One project.save: the history only when it has steps (none = none kept), a backup when asked. */
    const send = ({ jobId, project, history }: SaveSnapshot) => {
      const backup = backupNext.has(jobId);
      return deps
        .call("project.save", {
          job_id: jobId,
          project,
          ...(history.past.length ? { history } : {}),
          ...(backup ? { backup: true } : {}),
        })
        .then((r) => {
          if (backup) backupNext.delete(jobId);
          return r;
        });
    };

    const saver = createAutosaver({
      delayMs: deps.saveDelayMs,
      read: () => {
        const s = get();
        if (s.status !== "ready" || !s.project || !s.jobId) return null;
        // The history gets what the project leaves of the line's budget (PERSIST-1).
        return { jobId: s.jobId, project: s.project, history: historyForSave(s.history, s.project) };
      },
      save: send,
      onState: (state, rev, error) => set((s) => ({ save: { state, rev: rev ?? s.save.rev, error } })),
      onError: (error, retry) => deps.onSaveError?.(error, retry),
      onSaved: ({ jobId, project }) => {
        if (unsaved.get(jobId)?.project === project) unsaved.delete(jobId);
      },
    });

    /** Saves the projects of scans left with unsaved changes (not the open one); kept when it fails again. */
    const saveLeft = async () => {
      const open = get().jobId;
      await Promise.all(
        [...unsaved].map(async ([jobId, left]) => {
          if (jobId === open) return;
          try {
            await send({ jobId, project: left.project, history: historyForSave(left.history, left.project) });
            if (unsaved.get(jobId) === left) unsaved.delete(jobId);
          } catch {
            // Still unsaved: it stays, and opening that scan again shows it.
          }
        }),
      );
    };

    const fps = () => get().project?.fps ?? DEFAULT_FPS;
    const end = () => {
      const p = get().project;
      return p ? projectFrames(p) : 0;
    };

    /** The furthest the lanes can scroll at a zoom. */
    const maxScroll = (zoom: number) => {
      const s = get();
      const content = (end() / fps()) * zoom + s.viewport * TAIL_SHARE;
      return Math.max(0, content - s.viewport);
    };
    const clampScroll = (x: number, zoom = get().zoom) => clamp(Number.isFinite(x) ? x : 0, 0, maxScroll(zoom));

    const stop = () => {
      stopClock?.();
      stopClock = null;
    };

    /** The scroll that keeps a playing playhead in view: the view pages when the playhead leaves it. */
    const follow = (frameAt: number): Partial<EditorState> => {
      const s = get();
      if (s.viewport <= 0) return {};
      const x = (frameAt / fps()) * s.zoom - s.scrollX;
      if (x >= 0 && x <= s.viewport) return {};
      return { scrollX: clampScroll((frameAt / fps()) * s.zoom - FOLLOW_MARGIN_PX) };
    };

    const runClock = () => {
      stop();
      let last: number | null = null;
      const tick = (t: number) => {
        stopClock = null;
        const s = get();
        if (!s.playing || !s.project) return;
        const dt = last === null ? 0 : clamp((t - last) / 1000, 0, MAX_STEP_S);
        last = t;
        if (!s.buffering && dt > 0) {
          const stopAt = projectFrames(s.project);
          // Real time at the recording's exact rate (one timeline frame = one source frame).
          const next = s.playhead + dt * srcRate(s.project);
          if (next >= stopAt) {
            set({ playhead: stopAt, playing: false });
            return;
          }
          set({ playhead: next, ...follow(next) });
        }
        stopClock = frame(tick);
      };
      stopClock = frame(tick);
    };

    /** Tells the screen that settle removed transitions. */
    const signalDropped = (n: number, withUndo: boolean) => {
      if (n > 0) set((s) => ({ dropped: { n, seq: s.dropped.seq + 1, undo: withUndo } }));
    };

    const live = (p: Project) => (id: string) => entityById(p, id) !== undefined;

    /** Puts a changed project in place, settled: one undo step (or none when coalesced), dirty, autosave. */
    const commit = (changed: Project, opts: ApplyOptions = {}) => {
      const s = get();
      if (!s.project) return;
      const { project: next, dropped } = settle(changed, s.ctx);
      const t = now();
      const key = opts.coalesceKey;
      const coalesced = key !== undefined && lastEdit !== null && lastEdit.key === key && t - lastEdit.t < COALESCE_MS;
      lastEdit = key === undefined ? null : { key, t };
      const selection = (opts.select ?? s.selection).filter(live(next));
      set({
        project: next,
        history: coalesced ? s.history : record(s.history, s.project),
        selection: unique(selection),
        playhead: clamp(s.playhead, 0, projectFrames(next)),
      });
      signalDropped(dropped.length, true);
      saver.changed();
    };

    /** Shows another version of the project (undo / redo), settled against today's ctx (no undo step). */
    const restore = (version: Project, history: History<Project>) => {
      const s = get();
      lastEdit = null;
      const { project, dropped } = settle(version, s.ctx);
      set({
        project,
        history,
        selection: s.selection.filter(live(project)),
        playhead: clamp(s.playhead, 0, projectFrames(project)),
      });
      signalDropped(dropped.length, false);
      saver.changed();
    };

    /** Runs `fn` like apply and reports whether it changed the project. */
    const edit = (fn: (p: Project, ctx: Ctx) => Project, opts?: ApplyOptions) => {
      const ctx = get().ctx;
      return get().apply((p) => fn(p, ctx), opts);
    };

    const selected = (p: Project) => get().selection.filter((id) => itemById(p, id));

    return {
      ...initialState(),

      async load(jobId) {
        const s0 = get();
        const seq = ++loadSeq;
        // The same scan again (engine back, editor shown again): keep the project, history and view,
        // refresh what the scan knows, and save anything not saved yet.
        const refresh = s0.jobId === jobId && s0.status === "ready" && s0.project !== null;
        const pending = saver.flush();
        if (!refresh) {
          // The scan being left has a change not saved yet (on its way, or failed): keep it.
          if (s0.status === "ready" && s0.project && s0.jobId && saver.state() !== "saved") {
            unsaved.set(s0.jobId, { project: s0.project, history: s0.history });
          }
          stop();
          saver.reset();
          lastEdit = null;
          // Imported files and SFX are not the scan's: they stay.
          const assets = s0.ctx.assets ?? NO_CTX.assets;
          set({
            ...initialState(),
            ctx: { sources: assetSources(Object.values(assets ?? {})), assets },
            status: "loading",
            jobId,
            snapOn: s0.snapOn,
            clipboard: s0.clipboard,
            clipboardFps: s0.clipboardFps,
            viewport: s0.viewport,
          });
        }
        await pending.catch(() => undefined);
        try {
          const [clipsReply, job, vods, saved] = await Promise.all([
            deps.call("clips.list", { job_id: jobId }),
            deps.call("job.status", { job_id: jobId }),
            deps.call("vod.list", {}),
            refresh ? Promise.resolve(null) : deps.call("project.get", { job_id: jobId }),
          ]);
          if (seq !== loadSeq) return;
          const clips = clipsReply.clips;
          const vod = vods.vods.find((v) => v.id === job.vod_id) ?? null;
          const info = vodInfoOf(vod);
          // A refresh keeps the words, speech and loudness already loaded; a newly opened scan starts
          // without any. Imported files and SFX (v4) are not the scan's: they stay either way.
          const kept0 = refresh ? get().ctx : NO_CTX;
          const assets = get().ctx.assets;
          const ctx: Ctx = {
            ...kept0,
            assets,
            sources: { ...assetSources(Object.values(assets ?? {})), ...buildSources(clips, vod?.duration_s ?? 0) },
            ...(info ? { vod: info } : {}),
          };
          if (refresh || !saved) {
            // New proxy windows can take a transition's room: settle, no undo step (docs/05 §8.2).
            const cur = get().project;
            const r = refresh && cur ? settle(cur, ctx) : null;
            if (r && r.project !== cur) {
              set({ clips, vod, ctx, project: r.project, selection: get().selection.filter(live(r.project)) });
              signalDropped(r.dropped.length, false);
              saver.changed();
            } else set({ clips, vod, ctx });
            return;
          }
          // What was left here unsaved comes first: it is newer than the saved row.
          const left = unsaved.get(jobId);
          unsaved.delete(jobId);
          const kept = left ? validateProject(left.project, ctx) : null;
          const resumed = kept !== null && kept.jobId === jobId;
          const loaded = saved.project === null ? null : validateProject(saved.project, ctx);
          const readable = loaded !== null && loaded.jobId === jobId;
          let project: Project;
          let history: History<Project>;
          if (resumed && left) {
            project = kept;
            history = readHistory(left.history, ctx, jobId);
          } else if (readable) {
            project = loaded;
            history = readHistory(saved.history, ctx, jobId);
          } else {
            const fps = fpsOf(vod?.fps_num, vod?.fps_den);
            const rate = rateOf(vod?.fps_num, vod?.fps_den, vod?.is_vfr === 1, fps);
            project = buildProject({ jobId, vodId: job.vod_id, fps, rate, clips, sources: ctx.sources });
            history = emptyHistory<Project>();
          }
          // A saved project that cannot be opened is never overwritten silently (PERSIST-3).
          const rebuilt = !resumed && saved.project !== null && !readable;
          if (rebuilt) backupNext.add(jobId);
          const empty = !resumed && saved.project === null && !clips.some(isKept);
          set({
            status: empty ? "empty" : "ready",
            error: null,
            vod,
            clips,
            ctx,
            project,
            history,
            selection: [],
            playhead: 0,
            scrollX: 0,
            fitPending: true,
            save: { state: "saved", rev: saved.rev },
            notice: rebuilt ? "rebuilt" : null,
          });
          if (resumed) saver.changed(); // its newest change still has to be saved
          if (get().viewport > 0) get().fit();
        } catch (e) {
          if (seq !== loadSeq) return;
          if (refresh) return; // the project on screen stays; the engine banner explains a stop
          set({ status: "error", error: EngineErr.from(e) });
        }
      },

      apply(fn, opts) {
        const s = get();
        if (s.status !== "ready" || !s.project) return false;
        const next = fn(s.project);
        if (next === s.project) return false;
        commit(next, opts);
        return true;
      },

      undo() {
        const s = get();
        if (s.status !== "ready" || !s.project) return;
        const r = undo(s.history, s.project);
        if (r) restore(r.value, r.history);
      },

      redo() {
        const s = get();
        if (s.status !== "ready" || !s.project) return;
        const r = redo(s.history, s.project);
        if (r) restore(r.value, r.history);
      },

      select(ids, mode = "set") {
        const s = get();
        if (!s.project) return;
        const p = s.project;
        const valid = ids.filter(live(p));
        let next: string[];
        if (mode === "set") next = unique(valid);
        else if (mode === "add") next = unique([...s.selection, ...valid]);
        else {
          const out = [...s.selection];
          for (const id of unique(valid)) {
            const i = out.indexOf(id);
            if (i >= 0) out.splice(i, 1);
            else out.push(id);
          }
          next = out;
        }
        if (next.length === s.selection.length && next.every((id, i) => id === s.selection[i])) return;
        set({ selection: next });
      },

      selectAll() {
        const p = get().project;
        if (!p) return;
        const locked = new Set(p.tracks.filter((t) => t.locked).map((t) => t.id));
        get().select(
          p.items.filter((it) => !locked.has(it.trackId)).map((it) => it.id),
          "set",
        );
      },

      clearSelection() {
        if (get().selection.length) set({ selection: [] });
      },

      setPlayhead(frameAt) {
        if (!Number.isFinite(frameAt)) return;
        const f = clamp(frameAt, 0, end());
        if (f !== get().playhead) set({ playhead: f });
      },

      play() {
        const s = get();
        if (s.status !== "ready" || !s.project || s.playing) return;
        const stopAt = projectFrames(s.project);
        if (stopAt <= 0) return;
        set({ playing: true, playhead: s.playhead >= stopAt ? 0 : s.playhead });
        runClock();
      },

      pause() {
        stop();
        const s = get();
        if (s.playing) set({ playing: false, playhead: Math.round(s.playhead) });
      },

      toggle() {
        if (get().playing) get().pause();
        else get().play();
      },

      setBuffering(on) {
        if (get().buffering !== on) set({ buffering: on });
      },

      seekCut(dir) {
        const p = get().project;
        if (!p) return;
        const at = Math.round(get().playhead);
        const to = dir < 0 ? prevCut(p, at) : nextCut(p, at);
        if (to !== null) get().setPlayhead(to);
      },

      setZoom(pxPerSec, anchorPx) {
        const s = get();
        const zoom = clampZoom(pxPerSec);
        if (zoom === s.zoom) return;
        let anchor = anchorPx;
        if (anchor === undefined || !Number.isFinite(anchor)) {
          const head = (s.playhead / fps()) * s.zoom - s.scrollX;
          anchor = head >= 0 && head <= s.viewport ? head : s.viewport / 2;
        }
        set({ zoom, scrollX: clampScroll(zoomAround(s.zoom, zoom, anchor, s.scrollX), zoom) });
      },

      fit(viewportPx) {
        const s = get();
        const px = viewportPx ?? s.viewport;
        if (!s.project || !(px > 0)) return;
        set({ zoom: fitZoom(projectFrames(s.project), s.project.fps, px), scrollX: 0, fitPending: false });
      },

      setScrollX(px) {
        const x = clampScroll(px);
        if (x !== get().scrollX) set({ scrollX: x });
      },

      setViewport(px) {
        const w = Math.max(0, Math.floor(px));
        if (w === get().viewport) return;
        set({ viewport: w });
        if (get().fitPending && w > 0 && get().project) get().fit(w);
        else get().setScrollX(get().scrollX);
      },

      toggleSnap() {
        set({ snapOn: !get().snapOn });
      },

      copy() {
        const p = get().project;
        if (!p) return;
        const items = selected(p)
          .map((id) => itemById(p, id))
          .filter((it): it is Item => it !== undefined)
          .sort((a, b) => a.start - b.start);
        if (items.length) set({ clipboard: items, clipboardFps: srcRate(p) });
      },

      cut() {
        const p = get().project;
        if (!p) return;
        // Only what can also be deleted is cut: items on locked tracks stay, and the clipboard too
        // when nothing can be cut (Ctrl+X never acts as a silent Copy).
        const locked = new Set(p.tracks.filter((t) => t.locked).map((t) => t.id));
        const ids = selected(p).filter((id) => !locked.has(itemById(p, id)?.trackId ?? ""));
        if (!ids.length) return;
        const items = ids
          .map((id) => itemById(p, id))
          .filter((it): it is Item => it !== undefined)
          .sort((a, b) => a.start - b.start);
        set({ clipboard: items, clipboardFps: srcRate(p) });
        get().apply((q) => deleteItems(q, ids, false));
      },

      paste() {
        const s = get();
        if (!s.project || !s.clipboard.length) return;
        const first = s.selection.map((id) => itemById(s.project as Project, id)).find((it) => it !== undefined);
        const r = pasteItems(s.project, s.ctx, s.clipboard, Math.round(s.playhead), first?.trackId, s.clipboardFps);
        if (r.project !== s.project) commit(r.project, { select: r.newIds });
      },

      duplicate() {
        const s = get();
        if (!s.project) return;
        const r = duplicateItems(s.project, s.ctx, selected(s.project));
        if (r.project !== s.project) commit(r.project, { select: r.newIds });
      },

      splitAtPlayhead() {
        const s = get();
        if (!s.project) return false;
        const at = Math.round(s.playhead);
        const targets = splitTargets(s.project, s.selection, at);
        return get().apply((q) => splitItems(q, targets, at).project);
      },

      deleteSelection(closeGap) {
        const s = get();
        if (!s.project) return;
        const ids = selected(s.project);
        // Selected transitions and edge fades go too, never with a ripple (docs/05 §8.7).
        const others = s.selection.filter((id) => !itemById(s.project as Project, id) && entityById(s.project as Project, id));
        if (ids.length || others.length) get().apply((p) => removeTransitionsOp(ids.length ? deleteItems(p, ids, closeGap) : p, others));
      },

      addTextAtPlayhead(text) {
        const s = get();
        if (s.status !== "ready" || !s.project) return;
        const r = addText(s.project, Math.round(s.playhead), text);
        commit(r.project, { select: [r.id] });
      },

      addTrack(kind) {
        get().apply((p) => addTrack(p, kind).project);
      },

      setTrackFlag(trackId, flag, value) {
        get().apply((p) => setTrackFlag(p, trackId, flag, value));
      },

      removeTrack(trackId) {
        get().apply((p) => removeTrack(p, trackId));
      },

      insertClip(clipId, trackId, at = "end") {
        const s = get();
        if (s.status !== "ready" || !s.project) return null;
        const target = trackId ?? mainTrack(s.project)?.id;
        if (target === undefined || !trackById(s.project, target)) return null;
        const r = insertClip(s.project, s.ctx, clipId, target, at);
        if (r.id !== null) commit(r.project, { select: [r.id] });
        return r.id;
      },

      detachSound(id) {
        const s = get();
        if (!s.project) return;
        get().apply((p) => detachSound(p, s.ctx, id).project);
      },

      setSpeed(id, speed, opts) {
        const ctx = get().ctx;
        get().apply((p) => setSpeed(p, ctx, id, speed), { coalesceKey: opts?.coalesceKey });
      },

      setItemProps(id, patch, opts) {
        get().apply((p) => setItemProps(p, id, patch), { coalesceKey: opts?.coalesceKey });
      },

      setAspect(aspect) {
        get().apply((p) => setAspect(p, aspect));
      },

      startOver() {
        const s = get();
        if (!s.project || !s.jobId) return;
        const { jobId, clips, ctx, project } = s;
        const fresh = settle(buildProject({ jobId, vodId: project.vodId, fps: project.fps, rate: project.rate, clips, sources: ctx.sources }), ctx).project;
        // Nothing to start over from (an untouched project): no undo step, nothing to save.
        if (JSON.stringify(fresh) === JSON.stringify(project)) return;
        get().apply(() => fresh, { select: [] });
      },

      async flushSave() {
        await Promise.all([saver.flush(), saveLeft()]);
      },

      clearNotice() {
        if (get().notice !== null) set({ notice: null });
      },

      addTransition(a, kind, dur) {
        const s = get();
        if (s.status !== "ready" || !s.project) return { why: "notReady" };
        const k = kind ?? s.lastTransitionKind;
        const r = addTransitionOp(s.project, s.ctx, a, k, dur);
        if (!("id" in r)) return r.fits === undefined ? { why: r.why } : { why: r.why, fits: r.fits };
        if (r.project !== s.project) commit(r.project, { select: [r.id] });
        else get().select([r.id]);
        // settle never shortens what addTransition just fitted, but read back the id to be sure it stayed.
        if (!get().project?.transitions.some((t) => t.id === r.id)) return { why: "noRoom" };
        set({ lastTransitionKind: k });
        return r.clamped ? { id: r.id, clamped: r.clamped } : { id: r.id };
      },

      swapTransitionKind(id, kind) {
        const changed = edit((p, ctx) => setTransition(p, ctx, id, { kind }));
        if (changed) set({ lastTransitionKind: kind });
        return changed;
      },

      setTransitionDur(id, frames, coalesceKey) {
        return edit((p, ctx) => setTransition(p, ctx, id, { dur: frames }), { coalesceKey });
      },

      removeTransitions(ids) {
        return get().apply((p) => removeTransitionsOp(p, ids));
      },

      useOnEveryCut(id) {
        let skipped = 0;
        const changed = edit((p, ctx) => {
          const r = useOnEveryCutOp(p, ctx, id);
          skipped = r.skipped;
          return r.project;
        });
        return { changed, skipped };
      },

      setEdgeFade(side, frames, coalesceKey) {
        return get().apply((p) => setEdgeFadeOp(p, side, frames), { coalesceKey });
      },

      setTextAnim(id, side, anim, coalesceKey) {
        return get().apply((p) => setTextAnimOp(p, id, side, anim), { coalesceKey });
      },

      setTextPlacement(id, aspect, place, coalesceKey) {
        return get().apply((p) => setTextPlacementOp(p, id, aspect, place), { coalesceKey });
      },

      async loadWords(clipIds) {
        const s0 = get();
        const jobId = s0.jobId;
        const want = [...new Set(clipIds)].filter((id) => s0.ctx.sources[id] && !s0.ctx.words?.[id]);
        if (!jobId || !want.length) return;
        const replies = await Promise.all(want.map((id) => deps.call("clip.words", { clip_id: id }).then((r) => [id, r] as const)));
        if (get().jobId !== jobId) return; // another scan opened meanwhile
        const words: Record<string, Word[]> = { ...get().ctx.words };
        for (const [id, r] of replies) words[id] = r.words.map((w) => ({ i: w.i, t0_s: w.t0_s, t1_s: w.t1_s, text: w.text }));
        const preset = replies[0]?.[1].captions;
        set((s) => ({ ctx: { ...s.ctx, words, ...(preset ? { captionPreset: preset } : {}) } }));
      },

      async captionsToText(mediaIds) {
        const s0 = get();
        if (s0.status !== "ready" || !s0.project) return { ids: [], why: "notReady" };
        const clipIds = mediaIds.map((id) => itemById(s0.project as Project, id)).flatMap((it) => (it?.kind === "media" ? [it.clipId] : []));
        try {
          await get().loadWords(clipIds);
        } catch (e) {
          return { ids: [], why: "error", error: EngineErr.from(e) };
        }
        const s = get();
        if (s.status !== "ready" || !s.project || s.jobId !== s0.jobId) return { ids: [], why: "notReady" };
        const r = captionsToTextOp(s.project, s.ctx, mediaIds);
        if (!r.ids.length || r.project === s.project) return { ids: [], why: "noWords" };
        commit(r.project, { select: r.ids });
        const p = get().project as Project;
        return { ids: r.ids.filter((id) => itemById(p, id)) };
      },

      limitsFor(id) {
        const s = get();
        const p = s.project;
        if (!p) return null;
        const rate = srcRate(p);
        if (id === EDGE_IN || id === EDGE_OUT) return { min: transMinFrames(rate), max: edgeMaxFrames(rate) };
        if (transitionById(p, id)) return transitionLimits(p, s.ctx, id);
        // A MEDIA 1 item's end cut (what a drop or X there would get).
        const order = mainOrder(p);
        const i = order.findIndex((it) => it.id === id);
        return i >= 0 && i < order.length - 1 ? transitionLimits(p, s.ctx, id) : null;
      },

      setPropAt(id, prop, v, opts) {
        const frameAt = opts?.frame ?? Math.round(get().playhead);
        let keyed = false;
        const changed = get().apply(
          (p) => {
            const r = setPropAtOp(p, id, prop, frameAt, v);
            keyed = r.keyed;
            return r.project;
          },
          { coalesceKey: opts?.coalesceKey },
        );
        return changed ? (keyed ? "keyed" : "base") : null;
      },

      setTransform(id, patch, coalesceKey) {
        return get().apply((p) => setTransformOp(p, id, patch), { coalesceKey });
      },

      toggleKeys(id, props) {
        const s = get();
        if (!s.project) return false;
        const target = id ?? [...s.selection].reverse().find((x) => itemById(s.project as Project, x));
        if (target === undefined) return false;
        return get().apply((p) => toggleKeysAt(p, target, Math.round(s.playhead), props));
      },

      setKey(id, prop, at, v, ease, coalesceKey) {
        return get().apply((p) => setKeyOp(p, id, prop, at, v, ease), { coalesceKey });
      },

      removeKey(id, prop, at) {
        return get().apply((p) => removeKeyOp(p, id, prop, at));
      },

      setKeyEase(id, prop, at, ease) {
        return get().apply((p) => setKeyEaseOp(p, id, prop, at, ease));
      },

      moveKey(id, prop, from, to, coalesceKey) {
        return get().apply((p) => moveKeyOp(p, id, prop, from, to), { coalesceKey });
      },

      clearKeys(id, prop) {
        const at = Math.round(get().playhead);
        return get().apply((p) => clearKeysOp(p, id, prop, at));
      },

      zoomPunch(id) {
        const s = get();
        if (!s.project) return false;
        const target = id ?? [...s.selection].reverse().find((x) => itemById(s.project as Project, x));
        if (target === undefined) return false;
        return get().apply((p) => zoomPunchOp(p, target, Math.round(s.playhead)));
      },

      setRamp(id, ramp, coalesceKey) {
        return edit((p, ctx) => setRampOp(p, ctx, id, ramp), { coalesceKey });
      },

      applyRampPreset(id, presetId) {
        return edit((p, ctx) => {
          const it = itemById(p, id);
          const pts = it?.kind === "media" ? rampPreset(it, presetId) : null;
          return pts ? setRampOp(p, ctx, id, pts) : p;
        });
      },

      freezeFrame(id) {
        const s = get();
        if (s.status !== "ready" || !s.project) return null;
        const at = Math.round(s.playhead);
        const sel = id ?? s.selection.find((x) => {
          const it = itemById(s.project as Project, x);
          return it?.kind === "media" && it.start <= at && at < itemEnd(it);
        });
        const r = freezeFrameOp(s.project, s.ctx, sel ?? null, at);
        if (r.id === null) return null;
        commit(r.project, { select: [r.id] });
        return itemById(get().project as Project, r.id) ? r.id : null;
      },

      addSticker(shape, color) {
        const s = get();
        if (s.status !== "ready" || !s.project) return null;
        const r = addStickerOp(s.project, shape, Math.round(s.playhead), color);
        if (r.id === null) return null;
        commit(r.project, { select: [r.id] });
        return r.id;
      },

      setSticker(id, patch, coalesceKey) {
        return get().apply((p) => setStickerOp(p, id, patch), { coalesceKey });
      },

      addEffect(fx) {
        const s = get();
        if (s.status !== "ready" || !s.project) return null;
        const r = addEffectOp(s.project, fx, Math.round(s.playhead));
        if (r.id === null) return null;
        commit(r.project, { select: [r.id] });
        return r.id;
      },

      setEffect(id, patch, coalesceKey) {
        return get().apply((p) => setEffectOp(p, id, patch), { coalesceKey });
      },

      setCrop(id, crop, coalesceKey) {
        return get().apply((p) => setCropOp(p, id, crop), { coalesceKey });
      },

      setColor(id, patch, coalesceKey) {
        return get().apply((p) => setColorOp(p, id, patch), { coalesceKey });
      },

      setRadius(id, radius, coalesceKey) {
        return get().apply((p) => setRadiusOp(p, id, radius), { coalesceKey });
      },

      setFit9x16(mode) {
        return get().apply((p) => setFit9x16Op(p, mode));
      },

      facecamPip(id, crop) {
        const s = get();
        if (s.status !== "ready" || !s.project) return null;
        const r = facecamPipOp(s.project, s.ctx, id, crop);
        if (r.id === null) return null;
        commit(r.project, { select: [r.id] });
        return r.id;
      },

      setAudioCtx(patch) {
        const s = get();
        const assets = patch.assets === undefined ? s.ctx.assets : assetMap(patch.assets);
        const ctx: Ctx = {
          ...s.ctx,
          assets,
          sources: { ...assetSources(Object.values(assets ?? {})), ...clipSources(s.ctx) },
          ...(patch.speech !== undefined ? { speech: patch.speech ? normSpeech(patch.speech) : undefined } : {}),
          ...(patch.loudness !== undefined ? { loudness: isFiniteNum(patch.loudness) ? patch.loudness : null } : {}),
        };
        if (patch.speech === null) delete ctx.speech;
        const cur = s.project;
        const r = cur ? settle(cur, ctx) : null;
        if (r && cur && r.project !== cur) {
          set({ ctx, project: r.project, selection: s.selection.filter(live(r.project)) });
          signalDropped(r.dropped.length, false);
          saver.changed();
        } else set({ ctx });
      },

      addAsset(assetId, at, trackId) {
        const s = get();
        if (s.status !== "ready" || !s.project) return null;
        const r = addAssetOp(s.project, s.ctx, assetId, at ?? Math.round(s.playhead), trackId);
        if (r.id === null) return null;
        commit(r.project, { select: [r.id] });
        return r.id;
      },

      setAudio(id, patch, coalesceKey) {
        return get().apply((p) => setAudioOp(p, id, patch), { coalesceKey });
      },

      setVolPoint(id, at, gainDb, coalesceKey) {
        return get().apply((p) => setVolPointOp(p, id, at, gainDb), { coalesceKey });
      },

      removeVolPoint(id, at) {
        return get().apply((p) => removeVolPointOp(p, id, at));
      },

      moveVolPoint(id, from, to, gainDb, coalesceKey) {
        return get().apply((p) => moveVolPointOp(p, id, from, to, gainDb), { coalesceKey });
      },

      setVolLine(id, on) {
        return get().apply((p) => setVolLineOp(p, id, on));
      },

      async applyAutoMontage(opts) {
        const s0 = get();
        if (s0.status !== "ready" || !s0.project || !s0.jobId) return { state: "notReady" };
        const kept = s0.clips.filter(isKept).map((c) => c.id);
        if (!kept.length) return { state: "noClips" };
        try {
          await get().loadWords(kept);
        } catch {
          // No words: the montage is built without captions.
        }
        const s = get();
        if (s.status !== "ready" || !s.project || s.jobId !== s0.jobId) return { state: "notReady" };
        const p = s.project;
        const inputFor = (music: string | null, lang: Lang = opts.lang): MontageInput => ({
          jobId: p.jobId,
          vodId: p.vodId,
          fps: p.fps,
          rate: p.rate,
          aspect: p.aspect,
          ...(p.fit9x16 ? { fit9x16: p.fit9x16 } : {}),
          clips: s.clips,
          ctx: s.ctx,
          title: montageTitle(lang, s.vod?.game_id),
          beats: (music && s.ctx.assets?.[music]?.beats) || [],
        });
        if (!opts.confirm) {
          const fresh = settle(buildProject({ jobId: p.jobId, vodId: p.vodId, fps: p.fps, rate: p.rate, clips: s.clips, sources: s.ctx.sources }), s.ctx).project;
          // A montage built in either UI language and not edited since counts as untouched.
          const m = p.montage;
          const untouched = JSON.stringify(fresh) === JSON.stringify(p) || (m !== undefined && (["en", "ar"] as const).some((l) => isUntouchedMontage(p, inputFor(m.music, l))));
          if (!untouched) return { state: "needsConfirm" };
        }
        const next = autoMontage(inputFor(opts.music), { music: opts.music, pace: opts.pace, length: opts.length, ...(opts.order ? { order: opts.order } : {}) });
        if (JSON.stringify(next) === JSON.stringify(p)) return { state: "unchanged" };
        lastEdit = null;
        commit(next, { select: [] });
        set({ playhead: 0 });
        return { state: "done", songEnd: next.montage?.songEnd ?? null };
      },

      dispose() {
        stop();
        saver.dispose();
        lastEdit = null;
        loadSeq++;
      },
    };
  };
}

/** A separate editor store with its own deps (tests drive it without React). */
export function createEditorStore(deps: EditorDeps) {
  return createStore<EditorStore>()(editorCreator(deps));
}

/** The app's editor store: the engine through actions.ts, rAF clock, a toast for failed saves. */
export const useEditor = create<EditorStore>()(editorCreator({ call, onSaveError: saveFailedToast }));
