/**
 * The real timeline (docs/05 §7.5), in the T1 look: the head row (Speed, add track, split, trim,
 * delete), the ruler with the orange playhead, 75 px tracks with names, eye and lock, and the blocks.
 *
 * - Ruler / orange handle: click or drag to move the playhead.
 * - Blocks: press selects (Ctrl toggles, Shift adds; Enter on a focused block); a drag past 3 px moves them (snapped, a single
 *   block can change track), the 8 px ends trim; Esc cancels; one undo step per drag. Right-click
 *   opens Split / Copy / Duplicate / Detach sound / Delete.
 * - Empty lane space: drag draws a selection box; a click clears the selection; Esc puts the
 *   selection back as it was.
 * - A drag follows the timeline under the pointer: near the lanes' left or right edge the timeline
 *   scrolls by itself, and a wheel scroll or zoom during the drag keeps the block under the pointer.
 * - A track's name is a button: click, Enter, or the menu key opens its menu (Remove track).
 * - Wheel scrolls sideways, Ctrl + wheel (and a trackpad pinch) zooms around the mouse; Shift +
 *   wheel, or the wheel over the track names, scrolls the tracks up and down.
 * - Clips dragged from the media panel drop onto media / audio tracks (timeline/dnd.ts).
 *
 * Time runs left to right in both languages. Drags draw from local state; the project changes once,
 * on release. The playhead parts subscribe to the playhead alone (timeline/Ruler.tsx).
 */
import type { LucideIcon } from "lucide-react";
import { Copy, CopyPlus, Eye, EyeOff, Lock, Scissors, SlidersHorizontal, SquarePlus, Trash2, Unlink } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { noMouseFocus } from "../components/ui";
import { engine } from "../engine";
import { useT } from "../i18n/useT";
import {
  canHost,
  detachSound,
  itemById,
  itemEnd,
  itemsOnTrack,
  moveItems,
  removeTrack,
  splitItems,
  trackById,
  trimItem,
  trimLimits,
} from "./model/ops";
import { SNAP_PX, pxToFrames, snapDelta, snapTargets } from "./model/snap";
import type { Item, Project, Track, TrackKind } from "./model/types";
import { canSplitAtPlayhead, useEditor } from "./state";
import { Block } from "./timeline/Block";
import { ContextMenu, type MenuAnchor, type MenuEntry } from "./timeline/ContextMenu";
import { SpeedControl, ZoomPill } from "./timeline/Controls";
import { draggingClip, hasClipDrag, readClipDrag } from "./timeline/dnd";
import {
  DRAG_PX,
  GUTTER_W,
  HEAD_W,
  ROW_H,
  blockBox,
  cssScale,
  frameAtX,
  framesToPx,
  rowAtY,
  rowsInBand,
} from "./timeline/geometry";
import { PlayheadHandle, PlayLine, Ruler } from "./timeline/Ruler";
import { VScroll } from "./timeline/VScroll";
import "./timeline.css";

const KIND_KEY: Record<TrackKind, string> = { media: "editor.track.media", audio: "editor.track.audio", text: "editor.track.text" };
const HINT_KEY: Record<TrackKind, string> = { media: "editor.hint.media", audio: "editor.hint.audio", text: "editor.hint.text" };
/** A drag this close to the lanes' left or right edge (px) scrolls the timeline. */
const EDGE_PX = 40;
/** Auto-scroll speed at the very edge (px per animation frame; less nearer the middle). */
const EDGE_SPEED = 14;

/** The id the editor's "Skip to the timeline" link jumps to. */
export const TIMELINE_ID = "ed-timeline";

const ed = useEditor.getState;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** A press on the timeline that may become a drag. */
type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  started: boolean;
  /** The frame under the pointer at the press: a drag is measured in frames, so it survives scrolling and zoom. */
  startFrame: number;
  /** The pointer's latest client position (auto-scroll and zoom move the timeline under it). */
  lastX: number;
  lastY: number;
} & (
  | {
      kind: "move";
      items: Item[];
      row0: number;
      targets: number[];
      minStart: number;
      /** A plain click on a block of a multi-selection selects just it. */
      click: (() => void) | null;
      delta: number;
      target: string;
      ok: boolean;
    }
  | {
      kind: "trim";
      item: Item;
      edge: "start" | "end";
      lim: { min: number; max: number };
      targets: number[];
      delta: number;
    }
  | { kind: "box"; y0: number; additive: boolean; base: string[] }
);

/** What a drag in progress draws. */
type DragView =
  | { kind: "move"; ids: Set<string>; dx: number; dy: number; target: string; ok: boolean; snapAt: number | null }
  | { kind: "trim"; draft: Project; snapAt: number | null }
  | { kind: "box"; x0: number; x1: number; y0: number; y1: number };

interface MenuState {
  anchor: MenuAnchor;
  label: string;
  items: MenuEntry[];
  /** Where focus goes back when the menu closes with Escape. */
  back: HTMLElement | null;
}

function ToolButton({
  icon: C,
  label,
  onClick,
  disabled,
  popup,
}: {
  icon: LucideIcon;
  label: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  popup?: boolean;
}) {
  return (
    <button
      type="button"
      className="ed-tool"
      aria-label={label}
      title={label}
      aria-haspopup={popup ? "menu" : undefined}
      disabled={disabled}
      onClick={onClick}
      {...noMouseFocus}
    >
      <C size={17} strokeWidth={1.75} aria-hidden="true" focusable="false" />
    </button>
  );
}

/** Ids of selected items under the playhead (the ones Split and the trim tools act on). */
function underPlayhead(p: Project, ids: readonly string[], at: number): string[] {
  return ids.filter((id) => {
    const it = itemById(p, id);
    return it !== undefined && it.start < at && at < itemEnd(it);
  });
}

/** Px from item `i`'s start to the next item's start on its track (`items` sorted by start). */
function roomOf(items: readonly Item[], i: number, fps: number, zoom: number): number | undefined {
  const next = items[i + 1];
  return next ? framesToPx(next.start - items[i].start, fps, zoom) : undefined;
}

/** Where the item before item `i` on its track is drawn to (px); none for the first. */
function prevEndOf(items: readonly Item[], i: number, fps: number, zoom: number): number | undefined {
  const prev = items[i - 1];
  if (!prev) return undefined;
  const box = blockBox(framesToPx(prev.start, fps, zoom), framesToPx(prev.dur, fps, zoom), roomOf(items, i - 1, fps, zoom));
  return box.left + box.width;
}

/** The boundary on the main track nearest a frame (where a drop or a move lands; ties go right). */
function nearestBoundary(p: Project, trackId: string, frame: number): number {
  let best = 0;
  for (const it of itemsOnTrack(p, trackId)) {
    const e = itemEnd(it);
    if (Math.abs(e - frame) <= Math.abs(best - frame)) best = e;
  }
  return best;
}

export function Timeline() {
  const { t } = useT();
  const project = useEditor((s) => s.project) as Project;
  const ctx = useEditor((s) => s.ctx);
  const clips = useEditor((s) => s.clips);
  const zoom = useEditor((s) => s.zoom);
  const scrollX = useEditor((s) => s.scrollX);
  const selection = useEditor((s) => s.selection);
  const canSplit = useEditor(canSplitAtPlayhead);
  const [drag, setDrag] = useState<DragView | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [drop, setDrop] = useState<{ trackId: string; ok: boolean; x: number } | null>(null);
  const section = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const autoFrame = useRef<number | null>(null);
  const followRef = useRef<(g: Gesture) => void>(() => undefined);
  const transport = engine().transport;
  const fake = transport.kind === "mock";

  const view = drag?.kind === "trim" ? drag.draft : project;
  const fps = view.fps;
  const selected = useMemo(() => new Set(selection), [selection]);
  const thumbs = useMemo(
    () => new Map(clips.map((c) => [c.id, c.thumb_path ? transport.mediaUrl(c.thumb_path) : null])),
    [clips, transport],
  );
  const byTrack = useMemo(() => {
    const m = new Map<string, Item[]>();
    for (const it of view.items) m.set(it.trackId, [...(m.get(it.trackId) ?? []), it]);
    for (const list of m.values()) list.sort((a, b) => a.start - b.start);
    return m;
  }, [view]);

  // --- geometry ------------------------------------------------------------------------------
  const scale = () => (section.current ? cssScale(section.current) : 1);
  /** Client x → px from the lanes' visible left edge. */
  const laneX = (clientX: number) => {
    const el = section.current;
    return el ? (clientX - el.getBoundingClientRect().left) / scale() - HEAD_W : 0;
  };
  /** Client y → px in the tracks' scrolled content. */
  const contentY = (clientY: number) => {
    const el = scroller.current;
    return el ? (clientY - el.getBoundingClientRect().top) / scale() + el.scrollTop : 0;
  };

  // The lanes' width: auto-fit on first load, follow the playhead, clamp the scroll.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => ed().setViewport(el.clientWidth - HEAD_W - GUTTER_W);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Wheel: sideways scroll, Ctrl / pinch zoom around the mouse, Shift (or over the names) up / down.
  useEffect(() => {
    const el = section.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const s = ed();
      if (!s.project) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(1, s.viewport) : 1;
      const x = laneX(e.clientX);
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        s.setZoom(s.zoom * Math.exp(-e.deltaY * unit * 0.002), clamp(x, 0, s.viewport));
        return;
      }
      const sc = scroller.current;
      if (e.shiftKey && sc) {
        e.preventDefault();
        sc.scrollTop += (e.deltaY || e.deltaX) * unit;
        return;
      }
      if (x < 0) return; // over the track names: the tracks scroll up and down
      const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
      if (!d) return;
      e.preventDefault();
      s.setScrollX(s.scrollX + d);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // laneX reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cancelGesture = useCallback(() => {
    gesture.current = null;
    setDrag(null);
    if (autoFrame.current !== null) cancelAnimationFrame(autoFrame.current);
    autoFrame.current = null;
  }, []);

  // A scroll or zoom during a drag (wheel, auto-scroll, the zoom pill) moves the timeline under
  // the pointer: the drag is worked out again where the pointer now is.
  useEffect(
    () =>
      useEditor.subscribe((s, prev) => {
        const g = gesture.current;
        if (g?.started && (s.scrollX !== prev.scrollX || s.zoom !== prev.zoom)) followRef.current(g);
      }),
    [],
  );
  useEffect(() => cancelGesture, [cancelGesture]);

  // A focused block that goes away (Delete, the menu's Delete, Shift+Delete, a cut) hands the focus
  // to the next block on its track, or the one before it (R5-REAL-2); with none left there, to the
  // next or previous block on another track; with no block left, to the timeline (R4-F4). Focus that
  // moved elsewhere on purpose is left alone. Blocks are in time order on each lane.
  const focused = useRef<{ id: string; order: { id: string; track: string }[] } | null>(null);
  const blockIds = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLElement>("[data-item]")].map((b) => ({ id: b.dataset.item ?? "", track: b.closest<HTMLElement>("[data-track]")?.dataset.track ?? "" }));
  useEffect(() => {
    const el = section.current;
    if (!el) return;
    const onIn = (e: FocusEvent) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>("[data-item]")?.dataset.item;
      focused.current = id ? { id, order: blockIds(el) } : null;
    };
    const onOut = (e: FocusEvent) => {
      if (e.relatedTarget !== null) focused.current = null;
    };
    el.addEventListener("focusin", onIn);
    el.addEventListener("focusout", onOut);
    return () => {
      el.removeEventListener("focusin", onIn);
      el.removeEventListener("focusout", onOut);
    };
  }, []);
  useLayoutEffect(() => {
    const f = focused.current;
    const el = section.current;
    if (!f || !el) return;
    const find = (id: string) => el.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`);
    if (find(f.id)) {
      f.order = blockIds(el);
      return;
    }
    const now = document.activeElement;
    if (now !== null && now !== document.body) return;
    const i = f.order.findIndex((b) => b.id === f.id);
    const track = i < 0 ? null : f.order[i].track;
    const after = f.order.slice(i + 1);
    const before = f.order.slice(0, Math.max(0, i)).reverse();
    const mine = (b: { track: string }) => b.track === track;
    const tries = [...after.filter(mine), ...before.filter(mine), ...after, ...before];
    const next = tries.map((b) => find(b.id)).find((b) => b !== null);
    (next ?? el).focus({ preventScroll: true });
  });

  // Esc cancels a drag (before the editor's own Esc, which clears the selection); a selection box
  // puts back the selection it started from.
  useEffect(() => {
    if (!drag) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const g = gesture.current;
      if (g?.kind === "box") ed().select(g.base, "set");
      cancelGesture();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drag, cancelGesture]);

  // --- ruler: seek --------------------------------------------------------------------------
  const seekTo = (clientX: number) => {
    const s = ed();
    if (!s.project) return;
    s.setPlayhead(Math.round(frameAtX(laneX(clientX), s.scrollX, s.project.fps, s.zoom)));
  };
  const onRulerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekTo(e.clientX);
  };
  const onRulerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) seekTo(e.clientX);
  };

  // --- tracks: select, move, trim, box ------------------------------------------------------
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || gesture.current) return;
    const el = e.target as HTMLElement;
    if (el.closest("button, [data-track-head], .tl-vscroll")) return;
    const s = ed();
    const p = s.project;
    if (!p) return;
    const x = laneX(e.clientX);
    if (x < 0) return;
    const base = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      started: false,
      startFrame: frameAtX(x, s.scrollX, p.fps, s.zoom),
      lastX: e.clientX,
      lastY: e.clientY,
    };
    const blockEl = el.closest<HTMLElement>("[data-item]");
    if (!blockEl) {
      e.currentTarget.setPointerCapture(e.pointerId);
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      gesture.current = { ...base, kind: "box", y0: contentY(e.clientY), additive, base: s.selection };
      return;
    }
    const it = itemById(p, blockEl.dataset.item ?? "");
    const track = it && trackById(p, it.trackId);
    if (!it || !track) return;
    const mod = e.ctrlKey || e.metaKey;
    const edgeAttr = el.closest<HTMLElement>("[data-edge]")?.dataset.edge;
    const edge = !mod && !e.shiftKey && (edgeAttr === "start" || edgeAttr === "end") ? edgeAttr : null;
    if (mod || e.shiftKey) {
      s.select([it.id], mod ? "toggle" : "add");
      if (!ed().selection.includes(it.id)) return;
    } else if (edge || !s.selection.includes(it.id)) {
      s.select([it.id], "set");
    }
    if (track.locked) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (edge) {
      gesture.current = {
        ...base,
        kind: "trim",
        item: it,
        edge,
        lim: trimLimits(p, s.ctx, it.id, edge),
        targets: snapTargets(p, [it.id], s.playhead),
        delta: 0,
      };
      return;
    }
    const locked = new Set(p.tracks.filter((tr) => tr.locked).map((tr) => tr.id));
    const items = ed()
      .selection.map((id) => itemById(p, id))
      .filter((x): x is Item => x !== undefined && !locked.has(x.trackId));
    const multi = s.selection.length > 1 && !mod && !e.shiftKey;
    gesture.current = {
      ...base,
      kind: "move",
      items,
      row0: p.tracks.findIndex((tr) => tr.id === track.id),
      targets: snapTargets(
        p,
        items.map((x) => x.id),
        s.playhead,
      ),
      minStart: Math.min(...items.map((x) => x.start)),
      click: multi ? () => ed().select([it.id], "set") : null,
      delta: 0,
      target: track.id,
      ok: true,
    };
  };

  /** Auto-scroll speed for a pointer at this client x (px per frame; 0 away from the edges). */
  const edgeSpeed = (clientX: number) => {
    const w = ed().viewport;
    const x = laneX(clientX);
    if (w <= 2 * EDGE_PX) return 0;
    if (x < EDGE_PX) return -EDGE_SPEED * Math.min(1, (EDGE_PX - x) / EDGE_PX);
    if (x > w - EDGE_PX) return EDGE_SPEED * Math.min(1, (x - (w - EDGE_PX)) / EDGE_PX);
    return 0;
  };
  /** Scrolls while a drag is held near an edge; stops at the timeline's ends or when the pointer leaves the edge. */
  const autoScroll = () => {
    if (autoFrame.current !== null) return;
    const tick = () => {
      autoFrame.current = null;
      const g = gesture.current;
      const v = g?.started ? edgeSpeed(g.lastX) : 0;
      if (!v) return;
      const before = ed().scrollX;
      ed().setScrollX(before + v);
      if (ed().scrollX !== before) autoFrame.current = requestAnimationFrame(tick);
    };
    autoFrame.current = requestAnimationFrame(tick);
  };

  /** Works out the drag at the pointer's latest position (pointer moves, scrolling, zoom). */
  const follow = (g: Gesture) => {
    const s = ed();
    const p = s.project;
    if (!p) return;
    const reach = pxToFrames(SNAP_PX, s.zoom, p.fps);
    if (g.kind === "box") {
      const x1 = Math.max(0, laneX(g.lastX));
      const y1 = contentY(g.lastY);
      const fNow = frameAtX(x1, s.scrollX, p.fps, s.zoom);
      const [f0, f1] = [Math.min(g.startFrame, fNow), Math.max(g.startFrame, fNow)];
      const tracks = new Set(rowsInBand(g.y0, y1, p.tracks.length).map((r) => p.tracks[r].id));
      const hit = p.items.filter((it) => tracks.has(it.trackId) && it.start < f1 && itemEnd(it) > f0).map((it) => it.id);
      s.select(g.additive ? [...g.base, ...hit] : hit, "set");
      const px = (f: number) => Math.max(0, framesToPx(f, p.fps, s.zoom) - s.scrollX);
      setDrag({ kind: "box", x0: px(f0), x1: px(f1), y0: Math.min(g.y0, y1), y1: Math.max(g.y0, y1) });
      return;
    }
    const raw = frameAtX(laneX(g.lastX), s.scrollX, p.fps, s.zoom) - g.startFrame;
    if (g.kind === "trim") {
      const at = (g.edge === "start" ? g.item.start : itemEnd(g.item)) + raw;
      let delta = Math.round(raw);
      let snapAt: number | null = null;
      if (s.snapOn) {
        const sn = snapDelta([at], g.targets, reach);
        if (sn.at !== null) {
          delta = Math.round(raw + sn.delta);
          snapAt = sn.at;
        }
      }
      const d = clamp(delta, g.lim.min, g.lim.max);
      g.delta = d;
      setDrag({ kind: "trim", draft: trimItem(p, s.ctx, g.item.id, g.edge, d), snapAt: d === delta ? snapAt : null });
      return;
    }
    if (!g.items.length) return;
    let delta = Math.round(raw);
    let snapAt: number | null = null;
    if (s.snapOn) {
      const sn = snapDelta(
        g.items.flatMap((it) => [it.start + raw, itemEnd(it) + raw]),
        g.targets,
        reach,
      );
      if (sn.at !== null) {
        delta = Math.round(raw + sn.delta);
        snapAt = sn.at;
      }
    }
    if (delta < -g.minStart) {
      delta = -g.minStart;
      snapAt = null;
    }
    let target = g.items[0].trackId;
    let ok = true;
    let rows = 0;
    if (g.items.length === 1) {
      const row = rowAtY(contentY(g.lastY), p.tracks.length);
      const tr = p.tracks[row];
      target = tr.id;
      rows = row - g.row0;
      ok = tr.id === g.items[0].trackId || canHost(tr, g.items[0].kind);
    }
    g.delta = delta;
    g.target = target;
    g.ok = ok;
    setDrag({
      kind: "move",
      ids: new Set(g.items.map((it) => it.id)),
      dx: framesToPx(delta, p.fps, s.zoom),
      dy: rows * ROW_H,
      target,
      ok,
      snapAt,
    });
  };
  followRef.current = follow;

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    g.lastX = e.clientX;
    g.lastY = e.clientY;
    if (!g.started) {
      const sc = scale();
      if (Math.hypot((e.clientX - g.startX) / sc, (e.clientY - g.startY) / sc) <= DRAG_PX) return;
      g.started = true;
    }
    follow(g);
    if (edgeSpeed(e.clientX)) autoScroll();
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    cancelGesture();
    const s = ed();
    if (!g.started) {
      if (g.kind === "move") g.click?.();
      else if (g.kind === "box" && !g.additive) s.clearSelection();
      return;
    }
    if (g.kind === "move" && g.ok && g.items.length && (g.delta !== 0 || g.target !== g.items[0].trackId)) {
      const ids = g.items.map((it) => it.id);
      s.apply((p) => moveItems(p, s.ctx, ids, g.delta, ids.length === 1 ? g.target : undefined));
    } else if (g.kind === "trim" && g.delta !== 0) {
      s.apply((p) => trimItem(p, s.ctx, g.item.id, g.edge, g.delta));
    }
  };

  // Enter / Space on a focused block selects it (Ctrl toggles, Shift adds).
  // Enter selects a focused block; Space stays play / pause (keys.ts).
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Enter") return;
    const id = (e.target as HTMLElement).closest<HTMLElement>("[data-item]")?.dataset.item;
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    ed().select([id], e.ctrlKey || e.metaKey ? "toggle" : e.shiftKey ? "add" : "set");
  };

  // --- menus --------------------------------------------------------------------------------
  const closeMenu = useCallback((refocus: boolean) => {
    setMenu((m) => {
      if (refocus) m?.back?.focus();
      return null;
    });
  }, []);

  const blockMenu = (id: string): MenuEntry[] => {
    const s = ed();
    const p = s.project;
    if (!p) return [];
    const it = itemById(p, id);
    const at = Math.round(s.playhead);
    const under = underPlayhead(p, s.selection, at);
    return [
      {
        label: t("editor.split"),
        icon: Scissors,
        disabled: splitItems(p, under.length ? under : null, at).project === p,
        onSelect: () => ed().splitAtPlayhead(),
      },
      { label: t("editor.copy"), icon: Copy, onSelect: () => ed().copy() },
      { label: t("editor.duplicate"), icon: CopyPlus, onSelect: () => ed().duplicate() },
      ...(it?.kind === "media"
        ? [
            {
              label: t("editor.detachSound"),
              icon: Unlink,
              disabled: detachSound(p, s.ctx, id).project === p,
              onSelect: () => ed().detachSound(id),
            },
          ]
        : []),
      { label: t("editor.delete"), icon: Trash2, danger: true, onSelect: () => ed().deleteSelection(false) },
    ];
  };

  const trackMenu = (tr: Track): MenuEntry[] => {
    const p = ed().project;
    return [
      {
        label: t("editor.removeTrack"),
        icon: Trash2,
        danger: true,
        disabled: !p || removeTrack(p, tr.id) === p,
        onSelect: () => ed().removeTrack(tr.id),
      },
    ];
  };

  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.target as HTMLElement;
    const p = ed().project;
    if (!p) return;
    const sc = scale();
    const anchor = { x: e.clientX / sc, y: e.clientY / sc };
    const blockEl = el.closest<HTMLElement>("[data-item]");
    const id = blockEl?.dataset.item;
    if (id && itemById(p, id)) {
      if (!ed().selection.includes(id)) ed().select([id], "set");
      setMenu({ anchor, label: t("editor.itemMenu"), items: blockMenu(id), back: blockEl });
      return;
    }
    const headId = el.closest<HTMLElement>("[data-track-head]")?.dataset.trackHead;
    const tr = headId ? trackById(p, headId) : undefined;
    if (tr) setMenu({ anchor, label: t("editor.trackMenu"), items: trackMenu(tr), back: null });
  };

  /** A track name's menu, under the name (keyboard and click); focus goes back to it on Escape. */
  const openTrackMenu = (el: HTMLElement, tr: Track) => {
    const r = el.getBoundingClientRect();
    const sc = scale();
    const rtl = getComputedStyle(document.documentElement).direction === "rtl";
    setMenu({ anchor: { x: (rtl ? r.right : r.left) / sc, y: r.bottom / sc + 4, above: r.top / sc }, label: t("editor.trackMenu"), items: trackMenu(tr), back: el });
  };

  const openToolMenu = (e: MouseEvent<HTMLButtonElement>, label: string, items: MenuEntry[]) => {
    const r = e.currentTarget.getBoundingClientRect();
    const sc = scale();
    setMenu({ anchor: { x: r.left / sc, y: r.bottom / sc + 4, above: r.top / sc }, label, items, back: e.currentTarget });
  };

  const addTrackMenu = (): MenuEntry[] =>
    (["media", "audio", "text"] as const).map((kind) => ({
      label: t(`editor.addTrack.${kind}`),
      onSelect: () => ed().addTrack(kind),
    }));

  const trimMenu = (): MenuEntry[] => {
    const s = ed();
    const p = s.project;
    if (!p) return [];
    const at = Math.round(s.playhead);
    const ids = underPlayhead(p, s.selection, at);
    const trimTo = (edge: "start" | "end") => (q: Project) =>
      ids.reduce((acc, id) => {
        const it = itemById(acc, id);
        return it ? trimItem(acc, s.ctx, id, edge, edge === "start" ? at - it.start : at - itemEnd(it)) : acc;
      }, q);
    return (["start", "end"] as const).map((edge) => ({
      label: t(edge === "start" ? "editor.trimStart" : "editor.trimEnd"),
      disabled: trimTo(edge)(p) === p,
      onSelect: () => ed().apply(trimTo(edge)),
    }));
  };

  // --- clips from the media panel -----------------------------------------------------------
  /** The track and frame a clip drop at this point would use, and whether it may land there. */
  const dropAt = (clientX: number, clientY: number, as: "media" | "audio" | null) => {
    const s = ed();
    const p = s.project;
    if (!p) return null;
    const x = laneX(clientX);
    if (x < 0) return null;
    const tr = p.tracks[rowAtY(contentY(clientY), p.tracks.length)];
    const ok = !tr.locked && tr.kind !== "text" && (as === null || as === tr.kind);
    const free = Math.max(0, Math.round(frameAtX(x, s.scrollX, p.fps, s.zoom)));
    return { track: tr, ok, frame: tr.main ? nearestBoundary(p, tr.id, free) : free };
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!hasClipDrag(e.dataTransfer)) return;
    const d = dropAt(e.clientX, e.clientY, draggingClip()?.as ?? null);
    if (!d) {
      setDrop(null);
      return;
    }
    if (d.ok) e.preventDefault();
    e.dataTransfer.dropEffect = d.ok ? "copy" : "none";
    const x = framesToPx(d.frame, ed().project?.fps ?? fps, ed().zoom);
    setDrop((cur) => (cur && cur.trackId === d.track.id && cur.ok === d.ok && cur.x === x ? cur : { trackId: d.track.id, ok: d.ok, x }));
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDrop(null);
    const clip = readClipDrag(e.dataTransfer);
    if (!clip) return;
    const d = dropAt(e.clientX, e.clientY, clip.as);
    if (!d?.ok) return;
    e.preventDefault();
    ed().insertClip(clip.clipId, d.track.id, d.frame);
  };

  // --- render -------------------------------------------------------------------------------
  const moving = drag?.kind === "move" ? drag : null;
  const snapAt = drag && drag.kind !== "box" ? drag.snapAt : null;
  const sourceName = (it: Item) =>
    it.kind === "text" ? it.text.trim() || t("editor.text.empty") : (ctx.sources[it.clipId]?.name ?? it.clipId);

  return (
    <section
      ref={section}
      id={TIMELINE_ID}
      tabIndex={-1}
      className={`ed-timeline tl${moving && !moving.ok ? " tl-no-drop" : ""}${drag ? " tl-dragging" : ""}`}
      aria-label={t("editor.timeline")}
    >
      <div className="ed-tl-head">
        <div className="ed-tl-tools">
          <SpeedControl />
          <div className="tl-tools">
            <ToolButton icon={SquarePlus} label={t("editor.addTrack")} popup onClick={(e) => openToolMenu(e, t("editor.addTrack"), addTrackMenu())} />
            <ToolButton icon={Scissors} label={t("editor.split")} disabled={!canSplit} onClick={() => ed().splitAtPlayhead()} />
            <ToolButton
              icon={SlidersHorizontal}
              label={t("editor.trimTools")}
              popup
              disabled={!selection.length}
              onClick={(e) => openToolMenu(e, t("editor.trimTools"), trimMenu())}
            />
            <ToolButton icon={Trash2} label={t("editor.delete")} disabled={!selection.length} onClick={() => ed().deleteSelection(false)} />
          </div>
        </div>
        <div className="tl-ruler-wrap" onPointerDown={onRulerDown} onPointerMove={onRulerMove}>
          <Ruler fps={fps} />
          <PlayheadHandle />
        </div>
        <div />
      </div>

      <div className="tl-body">
        <div
          ref={scroller}
          className="ed-tracks tl-scroll"
          role="group"
          aria-label={t("editor.tracks")}
          onPointerDown={onPointerDown}
          onMouseDown={(e) => {
            // A pressed block does not take the focus (Space keeps playing); a field loses it.
            if (!(e.target as HTMLElement).closest("[data-item]")) return;
            e.preventDefault();
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          }}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={cancelGesture}
          onLostPointerCapture={(e) => {
            if (gesture.current?.pointerId === e.pointerId) cancelGesture();
          }}
          onKeyDown={onKeyDown}
          onContextMenu={onContextMenu}
          onDragOver={onDragOver}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null);
          }}
          onDrop={onDrop}
        >
          {view.tracks.map((tr) => {
            const items = byTrack.get(tr.id) ?? [];
            const target = moving && moving.target === tr.id && moving.dy !== 0 ? (moving.ok ? " tl-drop-ok" : " tl-drop-no") : "";
            const dropping = drop && drop.trackId === tr.id ? (drop.ok ? " tl-drop-ok" : " tl-drop-no") : "";
            return (
              <div
                key={tr.id}
                className={`ed-track ed-track-${tr.kind} tl-track${tr.hidden ? " is-hidden" : ""}${tr.locked ? " is-locked" : ""}${target || dropping}`}
              >
                <div className="ed-track-head" data-track-head={tr.id}>
                  <button
                    type="button"
                    className="ed-track-name tl-track-name"
                    aria-haspopup="menu"
                    aria-label={t("editor.trackMenuOf", { name: t(KIND_KEY[tr.kind], { n: tr.n }) })}
                    title={t("editor.trackMenu")}
                    onClick={(e) => openTrackMenu(e.currentTarget, tr)}
                    onKeyDown={(e) => {
                      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                        e.preventDefault();
                        openTrackMenu(e.currentTarget, tr);
                      }
                    }}
                    {...noMouseFocus}
                  >
                    <bdi>{t(KIND_KEY[tr.kind], { n: tr.n })}</bdi>
                  </button>
                  <button
                    type="button"
                    className="ed-sq tl-sq"
                    aria-label={t("editor.show")}
                    title={t("editor.show")}
                    aria-pressed={tr.hidden}
                    onClick={() => ed().setTrackFlag(tr.id, "hidden", !tr.hidden)}
                  >
                    {tr.hidden ? <EyeOff size={16} strokeWidth={1.75} aria-hidden="true" /> : <Eye size={16} strokeWidth={1.75} aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    className="ed-sq tl-sq"
                    aria-label={t("editor.lock")}
                    title={t("editor.lock")}
                    aria-pressed={tr.locked}
                    onClick={() => ed().setTrackFlag(tr.id, "locked", !tr.locked)}
                  >
                    <Lock size={15} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </div>
                <div className="ed-lane" data-track={tr.id}>
                  <div className="tl-content" style={{ transform: `translateX(${-scrollX}px)` }}>
                    {items.map((it, i) => (
                      <Block
                        key={it.id}
                        item={it}
                        fps={fps}
                        zoom={zoom}
                        room={roomOf(items, i, fps, zoom)}
                        prevEnd={prevEndOf(items, i, fps, zoom)}
                        name={sourceName(it)}
                        thumb={it.kind === "media" ? (thumbs.get(it.clipId) ?? null) : null}
                        selected={selected.has(it.id)}
                        locked={tr.locked}
                        dx={moving?.ids.has(it.id) ? moving.dx : 0}
                        dy={moving?.ids.has(it.id) ? moving.dy : 0}
                        fake={fake}
                      />
                    ))}
                    {drop && drop.trackId === tr.id && drop.ok ? <i className="tl-insert" style={{ left: drop.x }} /> : null}
                  </div>
                  {items.length === 0 ? (
                    <span className="tl-hint">
                      <bdi>{t(HINT_KEY[tr.kind])}</bdi>
                    </span>
                  ) : null}
                </div>
                <div />
              </div>
            );
          })}
          {drag?.kind === "box" ? (
            <i
              className="tl-box"
              style={{ left: HEAD_W + drag.x0, top: drag.y0, width: drag.x1 - drag.x0, height: drag.y1 - drag.y0 }}
            />
          ) : null}
        </div>
        <div className="ed-track ed-overlay">
          <div />
          <div style={{ position: "relative" }}>
            <PlayLine />
            {snapAt !== null ? <i className="tl-snapline" style={{ left: framesToPx(snapAt, fps, zoom) - scrollX }} /> : null}
          </div>
          <div style={{ position: "relative" }}>
            <VScroll target={scroller} />
          </div>
        </div>
        <ZoomPill />
      </div>
      {menu ? <ContextMenu anchor={menu.anchor} label={menu.label} items={menu.items} onClose={closeMenu} /> : null}
    </section>
  );
}
