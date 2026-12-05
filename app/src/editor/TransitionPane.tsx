/**
 * The Transitions pane (docs/05 §8.7) and what every way of adding a transition shares: the toasts,
 * the play-once after an add, the names.
 *
 * - 17 tiles in four groups (Soft, Fast, Moves, Shapes), most used first, on the Media pane's tile
 *   grid. Each tile's picture is the transition's still at p = 0.5 on the posters of the two clips
 *   around the cut a click would use (code-drawn pictures when there are none), drawn through one
 *   shared WebGL context (preview/thumbs.ts). Hovered or focused, it loops at most 3 times and
 *   stops when the pointer leaves; under reduced motion it stays still.
 * - Drag a tile onto a cut (Timeline.tsx draws the markers, the glow and the ghost chip); click it
 *   or press Enter: a selected transition swaps its kind; one selected MEDIA 1 clip gets it at its
 *   end cut (its start cut when it is the last clip); otherwise the cut nearest the playhead
 *   (timeline/dnd.ts clickTarget). Fade in / Fade out from black are the project's start / end.
 * - After an add or a swap the transition is selected and the preview plays it once, from 0.5 s
 *   before its window to 0.5 s after (any key or click stops it sooner; reduced motion: the
 *   playhead goes to the window's middle instead).
 * - States: tiles grey until drawn; no WebGL (names and icons, the noWebgl line); MEDIA 1 locked
 *   (tiles disabled, the locked line); no cut (cut tiles disabled, the noCuts line).
 */
import type { LucideIcon } from "lucide-react";
import { Info, Lock, MonitorOff } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { cx } from "../components/ui";
import { engine } from "../engine";
import { translate } from "../i18n/i18n";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { CATALOG, TRANSITION_TILES, edgeDefaultFrames, type TransitionTileDef } from "./model/catalog";
import { mainTrack, projectFrames } from "./model/ops";
import { srcRate } from "./model/time";
import { EDGE_IN, EDGE_OUT, edgeWindows, mainOrder, transitionById, transitionWindow } from "./model/transitions";
import type { Project } from "./model/types";
import { drawTile, playTile, tilesAvailable, type TilePictures } from "./preview/thumbs";
import { I } from "./parts";
import { useEditor, type AddTransitionOutcome } from "./state";
import { clickTarget, endTransDrag, startTransDrag, targetClips, tileKind } from "./timeline/dnd";
import { familyIcon, familyOf } from "./timeline/TransitionChip";

const ed = useEditor.getState;
const lang = () => useApp.getState().lang;
const say = (key: string, params?: Record<string, unknown>, tone: "info" | "ok" | "warn" = "info") =>
  useApp.getState().toastShow({ tone, msg: { key, params } });

// --- names and lengths ----------------------------------------------------------------------------

/** Seconds to one decimal, for "{n} s" (the frames are in the tooltips). */
export function secOf(frames: number, rate: number): number {
  return Math.round((frames / rate) * 10) / 10;
}

/** "0.5 s" in the UI language. */
export function lenText(frames: number, rate: number, l = lang()): string {
  return translate(l, "editor.trans.len", { n: secOf(frames, rate) });
}

/** A kind's full name (Type select, chip labels); edge ids name the Fade in / out tiles. */
export function kindName(kind: string, l = lang()): string {
  if (kind === EDGE_IN) return translate(l, "editor.trans.tile.edgeIn");
  if (kind === EDGE_OUT) return translate(l, "editor.trans.tile.edgeOut");
  return translate(l, `editor.trans.kind.${kind}`);
}

// --- after an add: play it once --------------------------------------------------------------------

let stopAuto: (() => void) | null = null;

/** Whether the system asks for less motion. */
export function reducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** The frames a transition or edge fade plays over, or null. */
function windowOf(p: Project, id: string): { w0: number; w1: number } | null {
  if (id === EDGE_IN || id === EDGE_OUT) {
    const w = edgeWindows(p)[id === EDGE_IN ? "in" : "out"];
    return w ? { w0: w.f0, w1: w.f1 } : null;
  }
  const t = transitionById(p, id);
  const w = t ? transitionWindow(p, t) : null;
  return w ? { w0: w.w0, w1: w.w1 } : null;
}

/**
 * Plays a transition (or edge fade) once in the preview: from 0.5 s before its window to 0.5 s after,
 * then stops. Any key or click stops it sooner. Reduced motion: the playhead goes to the window's
 * middle and nothing plays.
 */
export function playOnce(id: string): void {
  stopAuto?.();
  const s = ed();
  const p = s.project;
  if (!p) return;
  const w = windowOf(p, id);
  if (!w) return;
  if (reducedMotion()) {
    s.pause();
    s.setPlayhead(Math.floor((w.w0 + w.w1) / 2));
    return;
  }
  const pad = Math.round(0.5 * srcRate(p));
  const from = Math.max(0, w.w0 - pad);
  const to = Math.min(projectFrames(p), w.w1 + pad);
  s.pause();
  s.setPlayhead(from);
  s.play();
  let live = true;
  let listening = false;
  const stopNow = () => {
    const was = live;
    cleanup();
    if (was) ed().pause();
  };
  const onKey = (e: KeyboardEvent) => {
    // The key stops the play-once; Space would otherwise start it again at once.
    if (e.code === "Space") {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    stopNow();
  };
  const unsub = useEditor.subscribe((st) => {
    if (!live) return;
    if (!st.playing) cleanup();
    else if (st.playhead >= to) stopNow();
  });
  const timer = setTimeout(() => {
    if (!live) return;
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", stopNow, true);
    listening = true;
  }, 0);
  function cleanup() {
    if (!live) return;
    live = false;
    clearTimeout(timer);
    unsub();
    if (listening) {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", stopNow, true);
    }
    if (stopAuto === cleanup) stopAuto = null;
  }
  stopAuto = cleanup;
}

// --- adding, with what the screen says ------------------------------------------------------------

/** After an add or swap: a note when the clips made it shorter than its default, then play it once. */
export function transitionAdded(id: string, clamped?: { want: number; got: number }): void {
  const p = ed().project;
  if (clamped && p) {
    const rate = srcRate(p);
    say("editor.trans.tooShort", { want: lenText(clamped.want, rate), max: lenText(clamped.got, rate) });
  }
  playOnce(id);
}

/** A refused add: a toast that says why (and what fits). */
export function transitionRefused(why: Exclude<AddTransitionOutcome, { id: string }>["why"], fits?: number, want?: number): void {
  const p = ed().project;
  if (why === "locked") return say("editor.trans.locked");
  if (why === "noCut") return say("editor.trans.noCuts");
  if (why === "noRoom") return say("editor.trans.noRoom");
  if (why === "short" && p && fits !== undefined && want !== undefined) {
    const rate = srcRate(p);
    return say("editor.trans.tooShort", { want: lenText(want, rate), max: lenText(fits, rate) });
  }
  if (why === "short") say("editor.trans.noRoom");
}

/** Adds `kind` on the cut after MEDIA 1 item `a` (or swaps the one there), with the toasts and the play-once. */
export function addTransitionAt(a: string, kind: string): void {
  const r = ed().addTransition(a, kind);
  if ("id" in r) transitionAdded(r.id, r.clamped);
  else transitionRefused(r.why, r.fits);
}

/** A selected transition takes `kind` (its hand-set length stays), then plays once. */
export function swapTransition(id: string, kind: string): void {
  const s = ed();
  if (s.project && mainTrack(s.project)?.locked) return say("editor.trans.locked");
  s.swapTransitionKind(id, kind);
  s.select([id]);
  playOnce(id);
}

/**
 * Sets the fade in from black / fade out to black (its default length the first time; a set one
 * keeps its length), selects it and plays it once. `became`: another kind dropped at the very start
 * or end turned into it, which a toast says.
 */
export function applyEdgeFade(side: "in" | "out", became = false): void {
  const s = ed();
  const p = s.project;
  if (!p) return;
  if (mainTrack(p)?.locked) return say("editor.trans.locked");
  if (!mainOrder(p).length) return say("editor.trans.noCuts");
  const cur = side === "in" ? p.fadeIn : p.fadeOut;
  if (cur === null) s.setEdgeFade(side, edgeDefaultFrames(side, srcRate(p)));
  const id = side === "in" ? EDGE_IN : EDGE_OUT;
  s.select([id]);
  if (became) say(side === "in" ? "editor.trans.becameEdgeIn" : "editor.trans.becameEdgeOut");
  playOnce(id);
}

/** A click (or Enter) on a tile: the rule of the file comment. */
export function pressTile(tile: TransitionTileDef): void {
  const s = ed();
  const p = s.project;
  if (!p) return;
  if (tile.edge) return applyEdgeFade(tile.edge);
  const target = clickTarget(p, s.selection, s.playhead);
  if (mainTrack(p)?.locked) return say("editor.trans.locked");
  if (!target) return say("editor.trans.noCuts");
  if (target.type === "swap") {
    const cur = transitionById(p, target.id);
    return swapTransition(target.id, tileKind(tile, cur));
  }
  addTransitionAt(target.a, tileKind(tile));
}

// --- the pane -------------------------------------------------------------------------------------

const GROUPS = CATALOG.transitions.groups;

/** The pane's state line: why tiles are greyed (one at a time, the most blocking first). */
function stateOf(p: Project, gl: boolean): { key: string; icon: LucideIcon } | null {
  if (mainTrack(p)?.locked) return { key: "editor.trans.locked", icon: Lock };
  if (mainOrder(p).length < 2) return { key: "editor.trans.noCuts", icon: Info };
  if (!gl) return { key: "editor.trans.noWebgl", icon: MonitorOff };
  return null;
}

export function TransitionPane() {
  const { t } = useT();
  const project = useEditor((s) => s.project) as Project;
  const selection = useEditor((s) => s.selection);
  const playhead = useEditor((s) => Math.round(s.playhead));
  const clips = useEditor((s) => s.clips);
  const gl = useMemo(() => tilesAvailable(), []);
  const transport = engine().transport;

  const locked = !!mainTrack(project)?.locked;
  const clipsOnMain = mainOrder(project).length;
  const state = stateOf(project, gl);
  const target = clickTarget(project, selection, playhead);
  const current = target?.type === "swap" ? (transitionById(project, target.id) ?? null) : null;
  const selEdge = selection.includes(EDGE_IN) ? "edgeIn" : selection.includes(EDGE_OUT) ? "edgeOut" : null;
  const currentFamily = current ? familyOf(current.kind) : selEdge;

  // The posters of the clips around the target cut (redrawn when that cut changes).
  const around = targetClips(project, target);
  const posterOf = (clipId: string | null) => {
    const row = clipId ? clips.find((c) => c.id === clipId) : undefined;
    return row?.thumb_path ? transport.mediaUrl(row.thumb_path) : null;
  };
  const pa = posterOf(around.a);
  const pb = posterOf(around.b);
  const pics = useMemo<TilePictures>(() => ({ a: pa, b: pb }), [pa, pb]);

  return (
    <div className="mp-pane tp-pane">
      <h2>{t("editor.trans.pane.title")}</h2>
      <p>{t("editor.trans.hint")}</p>
      {state ? (
        <p className="tp-state" role="status">
          <I as={state.icon} size={15} />
          <span>{t(state.key)}</span>
        </p>
      ) : null}
      {GROUPS.map((g) => (
        <section key={g} className="tp-group" aria-labelledby={`tp-g-${g}`}>
          <h3 id={`tp-g-${g}`}>{t(`editor.trans.group.${g}`)}</h3>
          <div className="ed-tiles tp-tiles">
            {TRANSITION_TILES.filter((x) => x.group === g).map((tile) => {
              const kind = tileKind(tile, current);
              const off = locked || (tile.edge ? clipsOnMain < 1 : clipsOnMain < 2);
              return <Tile key={tile.family} tile={tile} kind={kind} pics={pics} gl={gl} off={off} current={currentFamily === tile.family} />;
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

/** One tile: its picture (still, or the hover loop) and its name. */
function Tile({ tile, kind, pics, gl, off, current }: { tile: TransitionTileDef; kind: string; pics: TilePictures; gl: boolean; off: boolean; current: boolean }) {
  const { t } = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const stop = useRef<(() => void) | null>(null);
  // "wait" = grey until the still is drawn; "fail" = the context could not draw (names and icons).
  const [pic, setPic] = useState<"wait" | "ok" | "fail">(gl ? "wait" : "fail");
  const name = t(`editor.trans.tile.${tile.family}`);

  // The still, again whenever the pictures or the kind (direction) change.
  useEffect(() => {
    const el = canvas.current;
    if (!el || !gl) return;
    let alive = true;
    void drawTile(el, kind, pics).then((ok) => {
      if (alive) setPic(ok ? "ok" : "fail");
    });
    return () => {
      alive = false;
    };
  }, [kind, pics, gl]);
  useEffect(() => () => stop.current?.(), []);

  const start = () => {
    const el = canvas.current;
    // Reduced motion: the still only.
    if (!el || !gl || stop.current || pic !== "ok" || reducedMotion()) return;
    stop.current = playTile(el, kind, pics, {
      onEnd: () => {
        stop.current = null;
      },
    });
  };
  const end = () => {
    stop.current?.();
    stop.current = null;
  };

  const onDragStart = (e: DragEvent<HTMLButtonElement>) => {
    if (off) {
      e.preventDefault();
      return;
    }
    end();
    startTransDrag(e.dataTransfer, { kind });
  };

  return (
    <button
      type="button"
      className={cx("ed-tile tp-tile", current && "is-current")}
      draggable={!off}
      aria-disabled={off || undefined}
      aria-pressed={current}
      aria-label={name}
      title={name}
      onClick={() => pressTile(tile)}
      onDragStart={onDragStart}
      onDragEnd={endTransDrag}
      onPointerEnter={start}
      onPointerLeave={end}
      onFocus={start}
      onBlur={end}
    >
      <span className={cx("ed-tile-pic tp-pic", pic === "wait" && "is-loading")} aria-hidden="true">
        {gl ? <canvas ref={canvas} className={pic === "ok" ? undefined : "is-off"} /> : null}
        {pic === "fail" ? (
          <span className="tp-icon">
            <I as={familyIcon(tile.family)} size={22} />
          </span>
        ) : null}
      </span>
      <span className="tp-name" aria-hidden="true">
        {name}
      </span>
    </button>
  );
}
