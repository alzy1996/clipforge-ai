/**
 * The text items over the preview picture (moved out of Preview.tsx for T3). The words are DRAWN on
 * the .pv-gfx canvas (GraphicsLayer: the export's own drawing, docs/05 §8.6); the HTML boxes here,
 * at frameHeight / 1080 scale, keep their place for the selection: the selected one has the T1 glass
 * box with four handles (drag to move, a handle to resize, one undo step per drag), a double-click
 * types in it, and one under the pills gets a grip. Their words are transparent at rest (text.css)
 * and show only while typed in or dragged, when the canvas leaves that text out.
 *
 * Place and size are the format's (captions.ts placementFor): 16:9 the text's x, y, size; 9:16 its
 * own 9:16 place, or the 16:9 one at K916 × the size until it is moved there (decision 12). A box
 * stays TEXT_EDGE_FRAC × min(w, h) inside the frame (look.ts edgeMargin), as the export places it.
 *
 * T4 (docs/05 §9.1, keyframed text box): while paused, a box sits at the text's transform evaluated
 * at the playhead (graphics.ts textTfAt: place, scale and turn). It is static while paused, so
 * nothing moves under a resting mouse; during playback it stays at its last paused place with its
 * handles and grip hidden. A drag of a text with x / y keys edits those keys at the playhead (an
 * unkeyed axis keeps T3's placement), in one undo step.
 */
import { Move } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MutableRefObject,
  type PointerEvent,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { cx } from "../../components/ui";
import { useT } from "../../i18n/useT";
import { placementFor } from "../model/captions";
import { resolveFrame } from "../model/frame";
import { keysOf } from "../model/keys";
import { STYLE_LIMITS, trackById } from "../model/ops";
import type { Aspect, TextItem } from "../model/types";
import { wordsToCommit } from "../panels";
import { I } from "../parts";
import { COALESCE, useEditor, type EditorStore } from "../state";
import { DRAG_PX, cssScale } from "../timeline/geometry";
import { GraphicsLayer } from "./GraphicsLayer";
import { boxLocal, textMoveTargets, textTfAt } from "./graphics";
import { GRIP_H, GRIP_W, TEXT_REACH_PX, boxTransform, clampCentre, edgeMargin, edgeShare, textCss, type Rect } from "./look";
import "./text.css";
import { BOX_BORDER_PX } from "./textLayout";

const ed = useEditor.getState;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * The grip of a selected text that lies under the pills (look.ts gripFor), in the text box's CSS px:
 * its centre `dx` from the box's centre, its bottom `dy` from the box's top.
 */
export interface Grip {
  id: string;
  dx: number;
  dy: number;
}
/** Takes a press the panel got for the selected text `id` (TextLayer sets it). */
export type Grab = (e: PointerEvent<HTMLElement>, id: string) => void;
/**
 * How far a selected text's press reach (.pv-reach) goes past its box and grip (px): TEXT_REACH_PX
 * and 1 px more. The browser's boxes are open on their right and bottom edges and it rounds the
 * pointer, so a press exactly TEXT_REACH_PX out (where the pills stay hidden) still lands on it
 * (R5V-F2). In the extra pixel a covering pill is back and above it, so it keeps its clicks.
 */
const PRESS_REACH_PX = TEXT_REACH_PX + 1;

/** A DOM box's share of the frame for clampCentre: its padding box (as the export layout's) plus the edge margin. */
const boxFrac = (boxPx: number, framePx: number, frame: Rect) =>
  edgeShare(boxPx - 2 * BOX_BORDER_PX, framePx, edgeMargin(frame.width, frame.height));

/** The playhead while paused (whole frames); null while playing. */
const restNow = (s: EditorStore) => (s.playing ? null : Math.round(s.playhead));
/** A counter that makes each keyed move its own undo step. */
let moveSeq = 0;

/**
 * Moves a text's box to (x, y) (shares of the `aspect` frame), its box placed for item frame `local`:
 * T3's placement when it has no x / y keys; else its keys at that frame (and the placement of an
 * unkeyed axis), as one undo step (`coalesceKey`: a run of nudges).
 */
function moveText(id: string, aspect: Aspect, x: number, y: number, restFrame: number, coalesceKey?: string): void {
  const s = ed();
  const it = s.project?.items.find((i): i is TextItem => i.id === id && i.kind === "text");
  if (!it) return;
  if (!keysOf(it, "x").length && !keysOf(it, "y").length) {
    s.setTextPlacement(id, aspect, { x, y }, coalesceKey);
    return;
  }
  const local = boxLocal(it, restFrame);
  const { keys, place } = textMoveTargets(it, aspect, local, x, y);
  const key = coalesceKey ?? `${COALESCE.prop(id, "xy")}:${++moveSeq}`;
  for (const axis of ["x", "y"] as const) {
    const v = keys[axis];
    if (v !== undefined) s.setPropAt(id, axis, v, { frame: it.start + local, coalesceKey: key });
  }
  if (place.x !== undefined || place.y !== undefined) s.setTextPlacement(id, aspect, place, key);
}

/** The text items at the playhead, TEXT 1 first. */
const textsNow = (s: EditorStore) => (s.project ? resolveFrame(s.project, s.playhead).texts : []);

/** A text drag in progress: moving the box, or resizing it from a handle. */
type TextGesture = {
  id: string;
  /** The format the gesture moves the text in (its place there is written: setTextPlacement). */
  aspect: Aspect;
  pointerId: number;
  startX: number;
  startY: number;
  /** Screen px per CSS px (the demo's zoom). */
  scale: number;
  moved: boolean;
} & (
  | {
      kind: "move";
      x0: number;
      y0: number;
      wFrac: number;
      hFrac: number;
      /** Pressed on the grip: its place then (CSS px, as Grip) and the box's height. */
      grip: { dx: number; dy: number; boxH: number } | null;
    }
  | { kind: "size"; size0: number; cx: number; cy: number; dist0: number }
);

/** What a drag shows before it is committed on release. */
interface TextDraft {
  id: string;
  x?: number;
  y?: number;
  size?: number;
  /** A grip drag the frame's edge stopped: the grip's place, so it stays under the pointer (CSS px, as Grip). */
  grip?: { dx: number; dy: number };
}

const HANDLES = ["tl", "tr", "bl", "br"] as const;

/** One arrow-key step for a focused text box, as a share of the frame (Shift: ten steps). */
const TEXT_NUDGE = 0.005;
const ARROW_MOVE: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/**
 * The text items at the playhead, drawn over the picture; `onPlaced` runs each time they are placed,
 * with the text being dragged, resized or typed in. A selected text that lies under the pills gets
 * its grip (`grips`): drag it to move the text. When the frame's edge stops the text, the grip goes on
 * under the pointer (inside the frame) and stays there after the drag (`onGripRest`), so pressing
 * again without moving takes the text again (R4-F3).
 */
export function TextLayer({
  frame,
  grips,
  grab,
  onPlaced,
  onGripRest,
}: {
  frame: Rect;
  grips: readonly Grip[];
  /** Set by the layer: takes a press the panel got for a selected text (see below). */
  grab: MutableRefObject<Grab | null>;
  onPlaced: (active: string | null) => void;
  onGripRest: (id: string, dx: number, dy: number) => void;
}) {
  const { t } = useT();
  const texts = useEditor(useShallow(textsNow));
  const selection = useEditor((s) => s.selection);
  const aspect = useEditor((s) => s.project?.aspect ?? "16x9");
  const playing = useEditor((s) => s.playing);
  // The frame the boxes are placed for: the playhead while paused, the last paused one while playing.
  const pausedAt = useEditor(restNow);
  const lastRest = useRef(0);
  if (pausedAt !== null) lastRest.current = pausedAt;
  const rest = pausedAt ?? lastRest.current;
  /** A text's box place, scale and turn at the rest frame. */
  const boxTf = (it: TextItem) => textTfAt(it, boxLocal(it, rest), aspect);
  const [draft, setDraft] = useState<TextDraft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const gesture = useRef<TextGesture | null>(null);
  const draftRef = useRef<TextDraft | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  draftRef.current = draft;
  const selected = useMemo(() => new Set(selection), [selection]);

  // Every box stays inside the frame however long its words are (the centre in the project is
  // kept; only the drawing moves). Runs after each render: the boxes' sizes are known then.
  useLayoutEffect(() => {
    const el = layer.current;
    if (el && frame.width > 0 && frame.height > 0) {
      for (const box of el.querySelectorAll<HTMLElement>(".pv-text")) {
        const it = texts.find((x) => x.id === box.dataset.text);
        if (!it) continue;
        const d = draft?.id === it.id ? draft : null;
        const pl = boxTf(it);
        box.style.left = `${clampCentre(d?.x ?? pl.x, boxFrac(box.offsetWidth, frame.width, frame)) * 100}%`;
        box.style.top = `${clampCentre(d?.y ?? pl.y, boxFrac(box.offsetHeight, frame.height, frame)) * 100}%`;
      }
    }
    onPlaced(draft?.id ?? editing);
  });

  // The edited text left the playhead (or was deleted): typing ends.
  useEffect(() => {
    if (editing && !texts.some((it) => it.id === editing)) setEditing(null);
  }, [editing, texts]);

  // Esc cancels a drag (before the editor's own Esc clears the selection).
  useEffect(() => {
    if (!draft) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !gesture.current) return;
      e.preventDefault();
      gesture.current = null;
      setDraft(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draft]);

  const locked = (it: TextItem) => {
    const p = ed().project;
    return !p || (trackById(p, it.trackId)?.locked ?? true);
  };

  const press = (e: PointerEvent<HTMLElement>, it: TextItem) => {
    if (e.button !== 0) return;
    const s = ed();
    if (e.ctrlKey || e.metaKey) s.select([it.id], "toggle");
    else if (e.shiftKey) s.select([it.id], "add");
    else if (!s.selection.includes(it.id) || s.selection.length > 1) s.select([it.id]);
    return !locked(it);
  };

  /** A press on a text's box (or for it: {@link grab}) starts moving it once it goes DRAG_PX. */
  const startMove = (e: PointerEvent<HTMLElement>, it: TextItem, box: HTMLElement, fromGrip: boolean) => {
    box.setPointerCapture(e.pointerId);
    const onGrip = fromGrip ? grips.find((g) => g.id === it.id) : undefined;
    const pl = boxTf(it);
    gesture.current = {
      kind: "move",
      aspect,
      grip: onGrip ? { dx: onGrip.dx, dy: onGrip.dy, boxH: box.offsetHeight } : null,
      id: it.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scale: cssScale(box),
      moved: false,
      // From where the box is drawn (kept inside the frame), not the stored centre.
      x0: parseFloat(box.style.left) / 100 || pl.x,
      y0: parseFloat(box.style.top) / 100 || pl.y,
      wFrac: boxFrac(box.offsetWidth, frame.width, frame),
      hFrac: boxFrac(box.offsetHeight, frame.height, frame),
    };
  };

  const onBoxDown = (e: PointerEvent<HTMLDivElement>, it: TextItem) => {
    if (editing === it.id) {
      // A press on the typing box's own edge (its 1-px border; the padding is the words': R7-1) keeps
      // typing: the caret goes to the nearest place in the words instead of focus leaving them.
      const words = e.currentTarget.querySelector<HTMLElement>(".pv-edit");
      if (words && !words.contains(e.target as Node) && e.button === 0) {
        e.preventDefault();
        caretNear(words, e.clientX, e.clientY);
        selectByDrag(words, e.pointerId);
      }
      return;
    }
    // Focus stays where it was (Space keeps playing) and no words get highlighted.
    e.preventDefault();
    if (!press(e, it) || e.ctrlKey || e.metaKey || e.shiftKey) return;
    startMove(e, it, e.currentTarget, (e.target as Element).closest(".pv-grip") !== null);
  };

  // A press the panel got within a selected text's reach, where the frame clips the text's own
  // reach (.pv-reach): beside the frame, or in the last pixel the browser snaps the frame's edge to
  // (R6-N1). It takes the text as a press on its box would.
  useLayoutEffect(() => {
    grab.current = (e, id) => {
      const it = texts.find((x) => x.id === id);
      const box = it ? layer.current?.querySelector<HTMLElement>(`.pv-text[data-text="${CSS.escape(id)}"]`) : null;
      if (!it || !box || editing === id || e.button !== 0) return;
      e.preventDefault();
      if (!press(e, it) || e.ctrlKey || e.metaKey || e.shiftKey) return;
      startMove(e, it, box, false);
    };
  });

  const onHandleDown = (e: PointerEvent<HTMLElement>, it: TextItem) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (locked(it)) return;
    const box = e.currentTarget.parentElement;
    if (!box) return;
    const r = box.getBoundingClientRect();
    const cx0 = r.left + r.width / 2;
    const cy0 = r.top + r.height / 2;
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = {
      kind: "size",
      aspect,
      id: it.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scale: cssScale(box),
      moved: false,
      size0: placementFor(it, aspect).size,
      cx: cx0,
      cy: cy0,
      dist0: Math.max(1, Math.hypot(e.clientX - cx0, e.clientY - cy0)),
    };
  };

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    const dx = (e.clientX - g.startX) / g.scale;
    const dy = (e.clientY - g.startY) / g.scale;
    if (!g.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    g.moved = true;
    if (g.kind === "move") {
      if (frame.width <= 0 || frame.height <= 0) return;
      const wantX = g.x0 + dx / frame.width;
      const wantY = g.y0 + dy / frame.height;
      const x = clampCentre(wantX, g.wFrac);
      const y = clampCentre(wantY, g.hFrac);
      const d: TextDraft = { id: g.id, x, y };
      if (g.grip && (x !== wantX || y !== wantY)) {
        // The grip goes on with the pointer as far as the frame lets it (the frame clips the rest).
        const cx = x * frame.width + g.grip.dx;
        const top = y * frame.height - g.grip.boxH / 2 + g.grip.dy - GRIP_H;
        const gx = clamp(cx + (wantX - x) * frame.width, GRIP_W / 2, frame.width - GRIP_W / 2);
        const gt = clamp(top + (wantY - y) * frame.height, 0, frame.height - GRIP_H);
        d.grip = { dx: Math.round(g.grip.dx + gx - cx), dy: Math.round(g.grip.dy + gt - top) };
      }
      setDraft(d);
    } else {
      const k = Math.hypot(e.clientX - g.cx, e.clientY - g.cy) / g.dist0;
      const [lo, hi] = STYLE_LIMITS.size;
      setDraft({ id: g.id, size: Math.round(clamp(g.size0 * k, lo, hi)) });
    }
  };

  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    gesture.current = null;
    const d = draftRef.current;
    setDraft(null);
    if (!g.moved || !d || d.id !== g.id) return;
    if (g.kind === "move" && d.grip) onGripRest(g.id, d.grip.dx, d.grip.dy);
    if (g.kind === "move" && d.x !== undefined && d.y !== undefined) moveText(g.id, g.aspect, d.x, d.y, rest);
    else if (g.kind === "size" && d.size !== undefined) ed().setTextPlacement(g.id, g.aspect, { size: d.size });
  };

  const onCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.pointerId !== e.pointerId) return;
    gesture.current = null;
    setDraft(null);
  };

  const edit = (it: TextItem) => {
    if (locked(it)) return;
    ed().select([it.id]);
    setEditing(it.id);
  };

  const onBoxKey = (e: KeyboardEvent<HTMLDivElement>, it: TextItem) => {
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      edit(it);
      return;
    }
    // Arrows move the focused text (not the playhead): a small step, Shift for ten. One undo
    // step for a run of presses. The frame is LTR in both languages, so → is always right.
    const dir = ARROW_MOVE[e.key];
    if (!dir || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (locked(it) || frame.width <= 0 || frame.height <= 0) return;
    const step = TEXT_NUDGE * (e.shiftKey ? 10 : 1);
    const box = e.currentTarget;
    const pl = boxTf(it);
    ed().select([it.id]);
    moveText(
      it.id,
      aspect,
      clampCentre(pl.x + dir[0] * step, boxFrac(box.offsetWidth, frame.width, frame)),
      clampCentre(pl.y + dir[1] * step, boxFrac(box.offsetHeight, frame.height, frame)),
      rest,
      `nudge:${it.id}`,
    );
  };

  // The canvas leaves out the text being dragged or typed in: its DOM words show it then.
  const skipId = draft?.id ?? editing;
  const skip = useMemo(() => (skipId ? [skipId] : NO_SKIP), [skipId]);

  return (
    <>
      <GraphicsLayer frame={frame} aspect={aspect} skip={skip} />
      <div ref={layer} className="pv-texts has-gfx" onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel}>
        {texts.map((it) => {
          const d = draft?.id === it.id ? draft : null;
          const size = d?.size ?? placementFor(it, aspect).size;
          const tf = boxTf(it);
          const css: CSSProperties = {
            ...textCss({ ...it.style, size }, frame.height, it.text),
            left: `${(d?.x ?? tf.x) * 100}%`,
            top: `${(d?.y ?? tf.y) * 100}%`,
            transform: boxTransform(tf.scale, tf.rotation),
          };
          const sel = selected.has(it.id);
          const typing = editing === it.id;
          // During playback the handles and the grip are hidden (the box rests at its paused place).
          const handles = sel && !typing && !playing;
          const placedGrip = handles ? grips.find((g) => g.id === it.id) : undefined;
          const grip = placedGrip && d?.grip ? { ...placedGrip, ...d.grip } : placedGrip;
          return (
            <div
              key={it.id}
              className={cx("pv-text", sel && "is-sel", typing && "is-typing", d && "is-dragging")}
              style={css}
              data-text={it.id}
              role={typing ? undefined : "button"}
              tabIndex={typing ? undefined : 0}
              aria-label={typing ? undefined : t("editor.text.box", { name: it.text.trim() || t("editor.text.empty") })}
              onPointerDown={(e) => onBoxDown(e, it)}
              onDoubleClick={() => edit(it)}
              onKeyDown={typing ? undefined : (e) => onBoxKey(e, it)}
            >
              {sel && !typing ? (
                // The text's reach for presses (look.ts within): its box, its grip and everything between
                // them, and TEXT_REACH_PX around, where the pills over it stay hidden (R4-F2). Under the
                // words, handles and grip; a shown pill is above it. Offsets are from the padding box, so
                // the box's 1-px border is counted (-1px: R5V-F2), and PRESS_REACH_PX is 1 px more than
                // TEXT_REACH_PX, so a press on the reach's far edge is still the text's.
                <span
                  className="pv-reach"
                  style={
                    grip
                      ? {
                          left: `calc(min(-1px, 50% + ${grip.dx - GRIP_W / 2}px) - ${PRESS_REACH_PX}px)`,
                          right: `calc(min(-1px, 50% - ${grip.dx + GRIP_W / 2}px) - ${PRESS_REACH_PX}px)`,
                          top: Math.min(-1, grip.dy - GRIP_H - 1) - PRESS_REACH_PX,
                          bottom: `calc(min(-1px, 100% - ${grip.dy - 1}px) - ${PRESS_REACH_PX}px)`,
                        }
                      : undefined
                  }
                  aria-hidden="true"
                />
              ) : null}
              {typing ? (
                <EditWords key={it.id} item={it} onDone={() => setEditing(null)} />
              ) : (
                <div className="pv-words" dir="auto">
                  {it.text}
                </div>
              )}
              {handles
                ? HANDLES.map((h) => (
                    <i key={h} className={cx("ed-handle", h)} title={t("editor.text.resize")} onPointerDown={(e) => onHandleDown(e, it)} />
                  ))
                : null}
              {grip ? (
                // Above the pills (outside the text's own box, so 1 px for its border).
                <span className="pv-grip" style={{ top: grip.dy - GRIP_H - 1, left: `calc(50% + ${grip.dx}px)` }} title={t("editor.text.grip")} aria-hidden="true">
                  <I as={Move} size={13} />
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </>
  );
}

const NO_SKIP: readonly string[] = [];

/** Words of a text item from an edit box: its lines as typed. */
function wordsOf(el: HTMLElement): string {
  return el.innerText.replace(/\r\n?/g, "\n");
}

/**
 * Typing on the preview: the words are filled in once and then belong to the browser; every change
 * goes to the project (one undo step while typing goes on). Enter adds a line; Esc or a click away ends.
 */
function EditWords({ item, onDone }: { item: TextItem; onDone: () => void }) {
  const { t } = useT();
  const box = useRef<HTMLDivElement>(null);
  const first = useRef(item.text);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.textContent = first.current;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }, []);

  return (
    <div
      ref={box}
      className="pv-words pv-edit"
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      dir="auto"
      role="textbox"
      aria-multiline="true"
      aria-label={t("editor.text.words")}
      spellCheck={false}
      onInput={(e) => {
        // An emptied box saves nothing: the last words come back when typing ends.
        const words = wordsToCommit(wordsOf(e.currentTarget));
        if (words !== null) ed().setItemProps(item.id, { text: words }, { coalesceKey: `text:${item.id}` });
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      onBlur={onDone}
      onPointerDown={(e) => e.stopPropagation()}
    />
  );
}

/** Where the caret would go in typed words for a point (kept inside the words' box first). */
function caretAt(words: HTMLElement, x: number, y: number): { node: Node; offset: number } | null {
  const r = words.getBoundingClientRect();
  const px = Math.min(Math.max(x, r.left + 1), r.right - 1);
  const py = Math.min(Math.max(y, r.top + 1), r.bottom - 1);
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const pos = doc.caretPositionFromPoint?.(px, py);
  if (pos) return words.contains(pos.offsetNode) ? { node: pos.offsetNode, offset: pos.offset } : null;
  const range = doc.caretRangeFromPoint?.(px, py);
  return range && words.contains(range.startContainer) ? { node: range.startContainer, offset: range.startOffset } : null;
}

/**
 * After a press on the typing box's edge put the caret in (caretNear), a drag from there selects
 * words up to the pointer, as a drag from inside the words does (R7-1).
 */
function selectByDrag(words: HTMLElement, pointerId: number): void {
  const move = (ev: globalThis.PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    const to = caretAt(words, ev.clientX, ev.clientY);
    const sel = window.getSelection();
    if (to && sel && sel.rangeCount > 0) sel.extend(to.node, to.offset);
  };
  const up = (ev: globalThis.PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
}

/**
 * Puts the caret in typed words at the place nearest a point (the point is kept inside the words'
 * box first): for a press on the typing box's edge, which is not part of the words (R7-1).
 */
function caretNear(words: HTMLElement, x: number, y: number): void {
  const at = caretAt(words, x, y);
  words.focus({ preventScroll: true });
  const sel = window.getSelection();
  if (!sel) return;
  if (at) {
    sel.collapse(at.node, at.offset);
    return;
  }
  const end = document.createRange();
  end.selectNodeContents(words);
  end.collapse(false);
  sel.removeAllRanges();
  sel.addRange(end);
}
