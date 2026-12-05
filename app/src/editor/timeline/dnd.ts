/**
 * Dragging from the media panel onto the timeline (HTML5 drag and drop).
 *
 * - A scanned clip: CLIP_MIME with JSON {clipId, as}: "media" puts the clip's video on a media
 *   track, "audio" its game sound on an audio track.
 * - A transition tile (docs/05 §8.7): TRANS_MIME with JSON {kind}: a catalog kind, or "edge:in" /
 *   "edge:out" for the Fade in / Fade out tiles. It lands on the MEDIA 1 cut within 24 px of the
 *   pointer; near frame 0 or MEDIA 1's end it becomes that edge fade (transDropTarget).
 *
 * Browsers hide the data until the drop, so the panel also notes the drag here (startClipDrag,
 * startTransDrag) and the timeline can show what a drop would do while hovering. The click rules of
 * the Transitions pane (clickTarget) live here too: they are pure, like the drop rules.
 */
import { transitionKind, type TransitionTileDef } from "../model/catalog";
import { itemEnd } from "../model/ops";
import { CUT_REACH_PX, EDGE_IN, EDGE_OUT, cutAtPointer, cutNear, cuts, mainOrder, transitionById } from "../model/transitions";
import type { Project, Transition } from "../model/types";

export const CLIP_MIME = "application/x-clipforge-clip";

/** What a dragged media panel tile carries. */
export interface ClipDrag {
  clipId: string;
  as: "media" | "audio";
  /** T5: an imported file or SFX (`clipId` is its asset id): the drop calls addAsset. */
  asset?: true;
}

let current: ClipDrag | null = null;

/** Call from the tile's dragstart: sets the drag data and notes the drag for the timeline. */
export function startClipDrag(dt: DataTransfer, drag: ClipDrag): void {
  dt.setData(CLIP_MIME, JSON.stringify(drag));
  dt.effectAllowed = "copy";
  current = drag;
}

/** Call from the tile's dragend. */
export function endClipDrag(): void {
  current = null;
}

/** The clip drag in progress from this window, if the panel noted one. */
export function draggingClip(): ClipDrag | null {
  return current;
}

/** Whether a drag carries a clip (readable during dragover: only the type is). */
export function hasClipDrag(dt: DataTransfer | null): boolean {
  return !!dt && Array.from(dt.types).includes(CLIP_MIME);
}

/** The dropped clip, or null when the data is not a clip drag. */
export function readClipDrag(dt: DataTransfer | null): ClipDrag | null {
  if (!dt) return null;
  try {
    const x = JSON.parse(dt.getData(CLIP_MIME)) as Partial<ClipDrag>;
    if (typeof x.clipId !== "string" || !x.clipId || (x.as !== "media" && x.as !== "audio")) return null;
    return x.asset === true ? { clipId: x.clipId, as: x.as, asset: true } : { clipId: x.clipId, as: x.as };
  } catch {
    return null;
  }
}

// --- transition tiles ---------------------------------------------------------------------------

export const TRANS_MIME = "application/x-clipforge-transition";

/** What a dragged Transitions-pane tile carries: a catalog kind, or EDGE_IN / EDGE_OUT. */
export interface TransDrag {
  kind: string;
}

let currentTrans: TransDrag | null = null;

/** Whether a kind id names a tile that can be dropped (a catalog kind or an edge fade). */
function droppable(kind: unknown): kind is string {
  return kind === EDGE_IN || kind === EDGE_OUT || transitionKind(kind) !== undefined;
}

/** Call from the tile's dragstart: sets the drag data and notes the drag for the timeline. */
export function startTransDrag(dt: DataTransfer, drag: TransDrag): void {
  dt.setData(TRANS_MIME, JSON.stringify(drag));
  dt.effectAllowed = "copy";
  currentTrans = drag;
}

/** Call from the tile's dragend. */
export function endTransDrag(): void {
  currentTrans = null;
}

/** The tile drag in progress from this window, if the pane noted one. */
export function draggingTrans(): TransDrag | null {
  return currentTrans;
}

/** Whether a drag carries a transition tile (readable during dragover: only the type is). */
export function hasTransDrag(dt: DataTransfer | null): boolean {
  return !!dt && Array.from(dt.types).includes(TRANS_MIME);
}

/** The dropped tile, or null when the data is not a transition drag. */
export function readTransDrag(dt: DataTransfer | null): TransDrag | null {
  if (!dt) return null;
  try {
    const x = JSON.parse(dt.getData(TRANS_MIME)) as Partial<TransDrag>;
    return droppable(x.kind) ? { kind: x.kind } : null;
  } catch {
    return null;
  }
}

/** Where a tile dropped at a lane x lands. `became`: a cut kind that turns into an edge fade there. */
export type TransTarget =
  | { type: "cut"; a: string; frame: number }
  | { type: "edge"; side: "in" | "out"; frame: number; became: boolean };

/** The frame MEDIA 1 ends at (0 when it is empty). */
export function mainEnd(p: Project): number {
  const order = mainOrder(p);
  return order.length ? itemEnd(order[order.length - 1]) : 0;
}

/**
 * What a tile of `kind` dropped at `x` (px from frame 0 of the lanes' content) does (docs/05 §8.7):
 * - Fade in / Fade out tiles: frame 0 / MEDIA 1's end wherever they are dropped (MEDIA 1 must hold a clip);
 * - any other kind: the nearest of the MEDIA 1 cuts, frame 0 and MEDIA 1's end within `reachPx`; on
 *   frame 0 or the end it becomes that edge fade (`became`). A tie goes to the cut. Null: nothing in reach.
 */
export function transDropTarget(p: Project, x: number, pxPerFrame: number, kind: string, reachPx = CUT_REACH_PX): TransTarget | null {
  const order = mainOrder(p);
  if (!order.length || !(pxPerFrame > 0) || !Number.isFinite(x)) return null;
  const end = itemEnd(order[order.length - 1]);
  if (kind === EDGE_IN) return { type: "edge", side: "in", frame: 0, became: false };
  if (kind === EDGE_OUT) return { type: "edge", side: "out", frame: end, became: false };
  let best: TransTarget | null = null;
  let dist = Infinity;
  const cut = cutAtPointer(p, x, pxPerFrame, reachPx);
  if (cut) {
    best = { type: "cut", a: cut.a, frame: cut.frame };
    dist = Math.abs(cut.frame * pxPerFrame - x);
  }
  for (const [side, frame] of [
    ["in", 0],
    ["out", end],
  ] as const) {
    const d = Math.abs(frame * pxPerFrame - x);
    if (d <= reachPx && d < dist) {
      best = { type: "edge", side, frame, became: true };
      dist = d;
    }
  }
  return best;
}

/** What a click (or Enter) on a Transitions-pane tile acts on. */
export type ClickTarget = { type: "swap"; id: string } | { type: "cut"; a: string };

/**
 * The click rule of the Transitions pane (docs/05 §8.7): a selected transition (the newest selected
 * one) → swap its kind; one selected MEDIA 1 clip → its end cut, or its start cut when it is the last
 * clip; otherwise the cut nearest the playhead at any distance. Null: MEDIA 1 has no cut.
 */
export function clickTarget(p: Project, selection: readonly string[], playhead: number): ClickTarget | null {
  for (let i = selection.length - 1; i >= 0; i--) {
    if (transitionById(p, selection[i])) return { type: "swap", id: selection[i] };
  }
  const order = mainOrder(p);
  if (order.length < 2) return null;
  const items = selection.filter((id) => !id.startsWith("x") && !id.startsWith("edge:"));
  if (items.length === 1) {
    const i = order.findIndex((it) => it.id === items[0]);
    if (i >= 0) return { type: "cut", a: i < order.length - 1 ? order[i].id : order[i - 1].id };
  }
  const c = cutNear(p, Math.round(playhead));
  return c ? { type: "cut", a: c.a } : null;
}

/** The clips on both sides of a click target (their posters draw the tiles); nulls with none. */
export function targetClips(p: Project, target: ClickTarget | null): { a: string | null; b: string | null } {
  if (!target) return { a: null, b: null };
  const a = target.type === "swap" ? transitionById(p, target.id)?.a : target.a;
  const c = cuts(p).find((x) => x.a === a);
  if (!c) return { a: null, b: null };
  const clipOf = (id: string) => {
    const it = p.items.find((x) => x.id === id);
    return it?.kind === "media" ? it.clipId : null;
  };
  return { a: clipOf(c.a), b: clipOf(c.b) };
}

/**
 * The kind a tile puts on a cut: the selected transition's own kind when it is of this tile's family
 * (its direction stays), else the tile's default (its first kind). Edge tiles: EDGE_IN / EDGE_OUT.
 */
export function tileKind(tile: TransitionTileDef, current?: Transition | null): string {
  if (tile.edge) return tile.edge === "in" ? EDGE_IN : EDGE_OUT;
  if (current && tile.kinds.includes(current.kind)) return current.kind;
  return tile.kinds[0];
}
