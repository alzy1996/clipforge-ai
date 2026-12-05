/**
 * The editor's state (docs/05 §7): the open project and its undo history, the selection, the
 * playhead and its play clock, the timeline view (zoom, scroll, snap), the clipboard and autosave.
 *
 * Every edit goes through `apply`: a model operation (model/ops.ts) that cannot apply returns the
 * same project, which adds no undo step and saves nothing. The store has no React in it:
 * `createEditorStore(deps)` makes one with an injected engine caller and frame clock (unit tests on
 * the fake engine); the app uses one instance, `useEditor`.
 */
import { create, type StateCreator } from "zustand";
import { createStore } from "zustand/vanilla";
import { EngineErr } from "../engine/client";
import type { ArgsOf, ClipRow, CommandName, ReplyOf, VodRow } from "../engine/types";
import { isKept } from "../review/why";
import { call } from "../state/actions";
import { buildProject, buildSources, validateProject } from "./model/build";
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
import { DEFAULT_FPS, ZOOM_DEFAULT, clampZoom, fitZoom, fpsOf, zoomAround } from "./model/time";
import type { Aspect, Ctx, Item, Project, TrackKind } from "./model/types";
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
  /** Selected item ids, in the order they were selected. */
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
  /** Frame rate of the scan the clipboard was copied in (a paste keeps the items' seconds). */
  clipboardFps: number;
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
  /** Stops the clock and the autosave timer (tests). */
  dispose(): void;
}

export type EditorStore = EditorState & EditorActions;

const NO_CTX: Ctx = { sources: {} };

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
          const next = s.playhead + dt * s.project.fps;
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

    /** Puts a changed project in place: one undo step (or none when coalesced), dirty, autosave. */
    const commit = (next: Project, opts: ApplyOptions = {}) => {
      const s = get();
      if (!s.project) return;
      const t = now();
      const key = opts.coalesceKey;
      const coalesced = key !== undefined && lastEdit !== null && lastEdit.key === key && t - lastEdit.t < COALESCE_MS;
      lastEdit = key === undefined ? null : { key, t };
      const selection = (opts.select ?? s.selection).filter((id) => itemById(next, id));
      set({
        project: next,
        history: coalesced ? s.history : record(s.history, s.project),
        selection: unique(selection),
        playhead: clamp(s.playhead, 0, projectFrames(next)),
      });
      saver.changed();
    };

    /** Shows another version of the project (undo / redo). */
    const restore = (project: Project, history: History<Project>) => {
      const s = get();
      lastEdit = null;
      set({
        project,
        history,
        selection: s.selection.filter((id) => itemById(project, id)),
        playhead: clamp(s.playhead, 0, projectFrames(project)),
      });
      saver.changed();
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
          set({
            ...initialState(),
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
          const ctx: Ctx = { sources: buildSources(clips, vod?.duration_s ?? 0) };
          if (refresh || !saved) {
            set({ clips, vod, ctx });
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
            project = buildProject({ jobId, vodId: job.vod_id, fps: fpsOf(vod?.fps_num, vod?.fps_den), clips, sources: ctx.sources });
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
        const valid = ids.filter((id) => itemById(p, id));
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
        if (items.length) set({ clipboard: items, clipboardFps: p.fps });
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
        set({ clipboard: items, clipboardFps: p.fps });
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
        if (ids.length) get().apply((p) => deleteItems(p, ids, closeGap));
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
        const fresh = buildProject({ jobId, vodId: project.vodId, fps: project.fps, clips, sources: ctx.sources });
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
