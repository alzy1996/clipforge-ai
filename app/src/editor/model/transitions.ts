/**
 * Transitions and edge fades (docs/05 §8.2): rules, operations and `settle`, the one pass that keeps
 * project v2 legal after any edit. Pure functions; each operation returns the same project when it
 * cannot apply.
 *
 * A transition belongs to its outgoing MEDIA 1 clip `a` and sits on a's end cut, whatever comes next
 * (MEDIA 1 is packed, so the next clip always touches). It is centred on the cut: window
 * [cut − pre, cut + post), pre = floor(dur / 2), post = dur − pre. In it the next clip b shows `pre`
 * frames from before its srcIn (its head handle) and a shows `post` frames after its end (its tail
 * handle), from the proxies' ±10 s pad. The timeline length never changes.
 *
 * Fade in from black / Fade out to black are positional project settings (fadeIn / fadeOut): always
 * over whatever is first / last on MEDIA 1. They need no handles and take priority over the first /
 * last cut's transition.
 */
import { settleText } from "./captions";
import {
  DEFAULT_TRANSITION_KIND,
  edgeMaxFrames,
  transDefaultFrames,
  transMaxFrames,
  transMinFrames,
  transitionKind,
} from "./catalog";
import { itemById, itemEnd, mainTrack, sourceOf } from "./ops";
import { srcRate } from "./time";
import { framesOver, srcEndOf } from "./timeMap";
import type { Ctx, Item, MainItem, Project, TextItem, Transition } from "./types";
import { settleItem } from "./visual";

/** A still's handles: it holds one picture, so any length of it can be shown (docs/05 §9.1). */
export const STILL_ROOM = 1_000_000;

/** Slack for frame limits computed from seconds (float error never costs a frame). */
const FRAME_EPS = 1e-3;
/** Selection ids of the two edge fades (their half-chips at frame 0 / the end). */
export const EDGE_IN = "edge:in";
export const EDGE_OUT = "edge:out";
export type EdgeId = typeof EDGE_IN | typeof EDGE_OUT;
/** A drop reaches a cut this close to the pointer (px). */
export const CUT_REACH_PX = 24;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Frames of a transition before its cut (inside a). */
export const pre = (dur: number) => Math.floor(dur / 2);
/** Frames of a transition after its cut (inside b). */
export const post = (dur: number) => dur - pre(dur);

/** The items on MEDIA 1 (media clips and stills), in order. */
export function mainOrder(p: Project): MainItem[] {
  const m = mainTrack(p);
  if (!m) return [];
  return p.items.filter((x): x is MainItem => x.trackId === m.id && (x.kind === "media" || x.kind === "still")).sort((x, y) => x.start - y.start);
}

/** Frames of hidden source before an item's srcIn its proxy holds, at its speed or ramp (b's head handle); a still: unlimited. */
export function headRoom(b: MainItem, ctx: Ctx, rate: number): number {
  if (b.kind === "still") return STILL_ROOM;
  const s = sourceOf(ctx, b.clipId);
  if (!s) return 0;
  return Math.max(0, Math.floor(framesOver(b, s.min, b.srcIn, rate) + FRAME_EPS));
}

/** Frames of hidden source after an item's last frame its proxy holds, at its speed or ramp (a's tail handle); a still: unlimited. */
export function tailRoom(a: MainItem, ctx: Ctx, rate: number): number {
  if (a.kind === "still") return STILL_ROOM;
  const s = sourceOf(ctx, a.clipId);
  if (!s) return 0;
  const end = a.speed > 0 && !a.ramp ? a.srcIn + (a.dur / rate) * a.speed : srcEndOf(a, rate);
  return Math.max(0, Math.floor(framesOver(a, end, s.max, rate) + FRAME_EPS));
}

/** The longest dur with post ≤ X and pre ≤ Y (0 when either is negative). */
export function maxDur(X: number, Y: number): number {
  if (X < 0 || Y < 0) return 0;
  return X <= Y ? 2 * X : 2 * Y + 1;
}

/**
 * The edge fades as drawn (frames; 0 = none, or inert): in = min(fadeIn, first.dur), out =
 * min(fadeOut, last.dur, minus `in` when one item holds both); a value under the minimum is inert
 * (kept in the project, not drawn).
 */
export function edgeFades(p: Project, order: MainItem[] = mainOrder(p)): { in: number; out: number } {
  if (!order.length) return { in: 0, out: 0 };
  const min = transMinFrames(srcRate(p));
  const first = order[0];
  const last = order[order.length - 1];
  let fin = p.fadeIn === null || !isNum(p.fadeIn) ? 0 : Math.min(p.fadeIn, first.dur);
  if (fin < min) fin = 0;
  let fout = p.fadeOut === null || !isNum(p.fadeOut) ? 0 : Math.min(p.fadeOut, order.length === 1 ? last.dur - fin : last.dur);
  if (fout < min) fout = 0;
  return { in: fin, out: fout };
}

/**
 * The longest transition the cut after order[i] has room for (invariant 4): post ≤ b's frames left
 * (b.dur − `outPre`, the pre of b's own transition, − the fade out when b is last) and pre ≤ a's
 * frames left (a.dur − `inPost`, the post of a's incoming transition, − the fade in when a is first),
 * and, unless the kind needs no handles (Flash), post ≤ a's tail handle and pre ≤ b's head handle.
 */
function cutRoom(p: Project, ctx: Ctx, order: MainItem[], i: number, kind: string, inPost: number, outPre: number, fades: { in: number; out: number }): number {
  const a = order[i];
  const b = order[i + 1];
  const rate = srcRate(p);
  let X = b.dur - outPre - (i + 1 === order.length - 1 ? fades.out : 0);
  let Y = a.dur - inPost - (i === 0 ? fades.in : 0);
  if (transitionKind(kind)?.handles !== false) {
    X = Math.min(X, tailRoom(a, ctx, rate));
    Y = Math.min(Y, headRoom(b, ctx, rate));
  }
  return maxDur(X, Y);
}

/** A transition by id. */
export function transitionById(p: Project, id: string): Transition | undefined {
  return p.transitions.find((t) => t.id === id);
}

/** The transition on a cut, given by its outgoing item `a` (or {a}). */
export function transitionAt(p: Project, cut: string | { a: string }): Transition | undefined {
  const a = typeof cut === "string" ? cut : cut.a;
  return p.transitions.find((t) => t.a === a);
}

/** A cut between two MEDIA 1 items. */
export interface Cut {
  /** The outgoing item (the transition's owner). */
  a: string;
  /** The incoming item. */
  b: string;
  /** The cut's frame (a's end). */
  frame: number;
  /** Index of `a` on MEDIA 1. */
  index: number;
  transition: Transition | null;
}

/** Every MEDIA 1 cut, in order, with its transition. */
export function cuts(p: Project): Cut[] {
  const order = mainOrder(p);
  const out: Cut[] = [];
  for (let i = 0; i + 1 < order.length; i++) {
    out.push({ a: order[i].id, b: order[i + 1].id, frame: itemEnd(order[i]), index: i, transition: transitionAt(p, order[i].id) ?? null });
  }
  return out;
}

/** The cut nearest `frame`, at any distance (ties: the earlier one); null with fewer than two clips. */
export function cutNear(p: Project, frame: number): { a: string; frame: number } | null {
  let best: { a: string; frame: number } | null = null;
  let dist = Infinity;
  for (const c of cuts(p)) {
    const d = Math.abs(c.frame - frame);
    if (d < dist) {
      dist = d;
      best = { a: c.a, frame: c.frame };
    }
  }
  return best;
}

/**
 * The cut a drop at `x` (px from frame 0 of the lanes' content) reaches: the nearest one within
 * `reachPx` (default CUT_REACH_PX), or null.
 */
export function cutAtPointer(p: Project, x: number, pxPerFrame: number, reachPx = CUT_REACH_PX): { a: string; frame: number } | null {
  if (!(pxPerFrame > 0) || !isNum(x)) return null;
  const c = cutNear(p, x / pxPerFrame);
  return c && Math.abs(c.frame * pxPerFrame - x) <= reachPx ? c : null;
}

/** Where a transition plays: its cut, window [w0, w1) = [cut − pre, cut + post). Null when its a is gone or last. */
export function transitionWindow(p: Project, t: Transition): { cut: number; w0: number; w1: number; pre: number; post: number } | null {
  const order = mainOrder(p);
  const i = order.findIndex((it) => it.id === t.a);
  if (i < 0 || i === order.length - 1) return null;
  const cut = itemEnd(order[i]);
  return { cut, w0: cut - pre(t.dur), w1: cut + post(t.dur), pre: pre(t.dur), post: post(t.dur) };
}

/** The edge fades' windows as drawn ([f0, f1) frames), null when none / inert. */
export function edgeWindows(p: Project): { in: { f0: number; f1: number } | null; out: { f0: number; f1: number } | null } {
  const order = mainOrder(p);
  const f = edgeFades(p, order);
  const end = order.length ? itemEnd(order[order.length - 1]) : 0;
  return { in: f.in > 0 ? { f0: 0, f1: f.in } : null, out: f.out > 0 ? { f0: end - f.out, f1: end } : null };
}

/** Resolves a cut given by its outgoing item id or by a transition id: the MEDIA 1 index of a, or −1. */
function cutIndex(p: Project, order: MainItem[], cutOrId: string): number {
  const a = /^x\d+$/.test(cutOrId) ? transitionById(p, cutOrId)?.a : cutOrId;
  const i = a === undefined ? -1 : order.findIndex((it) => it.id === a);
  return i >= 0 && i < order.length - 1 ? i : -1;
}

/**
 * The legal lengths (frames) for a transition of `kind` on a cut (given by its outgoing item id or a
 * transition id) without shortening its neighbours or the edge fades: min = max(2, round(0.1 s ×
 * rate)); max = the room on both sides (invariant 4) and the kind's own maximum (3 s; Zoom out 1 s).
 * `max < min` = no room. `kind` defaults to the cut's own transition's, else Crossfade. Not a cut →
 * {min, max: 0}.
 */
export function transitionLimits(p: Project, ctx: Ctx, cutOrId: string, kind?: string): { min: number; max: number } {
  const rate = srcRate(p);
  const min = transMinFrames(rate);
  const order = mainOrder(p);
  const i = cutIndex(p, order, cutOrId);
  if (i < 0) return { min, max: 0 };
  const own = transitionAt(p, order[i].id);
  const k = kind ?? own?.kind ?? DEFAULT_TRANSITION_KIND;
  const before = i > 0 ? transitionAt(p, order[i - 1].id) : undefined;
  const after = transitionAt(p, order[i + 1].id);
  const room = cutRoom(p, ctx, order, i, k, before ? post(before.dur) : 0, after && i + 1 < order.length - 1 ? pre(after.dur) : 0, edgeFades(p, order));
  return { min, max: Math.min(room, transMaxFrames(k, rate)) };
}

/** `list` in cut order (unknown owners last, in their order). */
function sortByCut(p: Project, list: Transition[]): Transition[] {
  const at = new Map(mainOrder(p).map((it, i) => [it.id, i]));
  return [...list].sort((x, y) => (at.get(x.a) ?? Infinity) - (at.get(y.a) ?? Infinity));
}

function mainLocked(p: Project): boolean {
  return mainTrack(p)?.locked ?? true;
}

/** Why a transition could not be added. */
export type AddWhy = "short" | "noRoom" | "locked" | "noCut" | "badKind";
export type AddResult =
  | { project: Project; id: string; clamped?: { want: number; got: number } }
  | { project: Project; why: AddWhy; fits?: number };

/**
 * Adds a transition of `kind` on the cut after MEDIA 1 item `a` (docs/05 §8.2). Length: `dur` when
 * given (refused with "short" and `fits` = the longest that fits when it does not), else the kind's
 * catalog default clamped to the room (`clamped` says so when it had to shorten). On a cut that has
 * one: the kind is swapped; its length stays only if it was set by hand (`manual`), else the new
 * kind's default, clamped. Refused: "locked" (MEDIA 1 locked), "noCut" (a is not on MEDIA 1 or is
 * its last item), "noRoom" (not even the minimum fits), "badKind".
 */
export function addTransition(p: Project, ctx: Ctx, a: string, kind: string, dur?: number): AddResult {
  if (!transitionKind(kind)) return { project: p, why: "badKind" };
  if (!mainTrack(p)) return { project: p, why: "noCut" };
  if (mainLocked(p)) return { project: p, why: "locked" };
  const order = mainOrder(p);
  const i = order.findIndex((it) => it.id === a);
  if (i < 0 || i === order.length - 1) return { project: p, why: "noCut" };
  const rate = srcRate(p);
  const lim = transitionLimits(p, ctx, a, kind);
  if (lim.max < lim.min) return { project: p, why: "noRoom" };
  const existing = transitionAt(p, a);
  if (dur !== undefined) {
    if (!isNum(dur)) return { project: p, why: "short", fits: lim.max };
    const want = Math.max(lim.min, Math.round(dur));
    if (want > lim.max) return { project: p, why: "short", fits: lim.max };
    const t: Transition = { id: existing?.id ?? `x${p.nextId}`, a, kind, dur: want, manual: true };
    return place(p, existing, t);
  }
  if (existing && existing.kind === kind) return { project: p, id: existing.id };
  const want = existing?.manual ? existing.dur : transDefaultFrames(kind, rate);
  const got = clamp(want, lim.min, lim.max);
  const t: Transition = existing?.manual ? { id: existing.id, a, kind, dur: got, manual: true } : { id: existing?.id ?? `x${p.nextId}`, a, kind, dur: got };
  const r = place(p, existing, t);
  return got < want && "id" in r ? { ...r, clamped: { want, got } } : r;
}

/** `p` with `t` put in (in place of `existing`, or new with the next id). */
function place(p: Project, existing: Transition | undefined, t: Transition): { project: Project; id: string } {
  if (existing) {
    const same = existing.kind === t.kind && existing.dur === t.dur && existing.manual === t.manual;
    return { project: same ? p : { ...p, transitions: p.transitions.map((x) => (x.id === existing.id ? t : x)) }, id: t.id };
  }
  return { project: { ...p, transitions: sortByCut(p, [...p.transitions, t]), nextId: p.nextId + 1 }, id: t.id };
}

/**
 * Changes a transition's kind and / or length. A length (frames) is clamped to transitionLimits and
 * marks it set by hand; a kind change alone keeps a hand-set length (clamped), else takes the new
 * kind's default. Unknown id or kind, MEDIA 1 locked, no room, or no change → the same project.
 */
export function setTransition(p: Project, ctx: Ctx, id: string, change: { kind?: string; dur?: number }): Project {
  const t = transitionById(p, id);
  if (!t || mainLocked(p) || typeof change !== "object" || change === null) return p;
  const kind = change.kind ?? t.kind;
  if (!transitionKind(kind)) return p;
  const lim = transitionLimits(p, ctx, t.a, kind);
  if (lim.max < lim.min) return p;
  let next: Transition;
  if (change.dur !== undefined) {
    if (!isNum(change.dur)) return p;
    next = { id: t.id, a: t.a, kind, dur: clamp(Math.round(change.dur), lim.min, lim.max), manual: true };
  } else if (kind !== t.kind) {
    next = t.manual ? { ...t, kind, dur: clamp(t.dur, lim.min, lim.max) } : { id: t.id, a: t.a, kind, dur: clamp(transDefaultFrames(kind, srcRate(p)), lim.min, lim.max) };
  } else {
    next = { ...t, dur: clamp(t.dur, lim.min, lim.max) };
  }
  if (next.kind === t.kind && next.dur === t.dur && next.manual === t.manual) return p;
  return { ...p, transitions: p.transitions.map((x) => (x.id === id ? next : x)) };
}

/**
 * Removes transitions by id; "edge:in" / "edge:out" remove the edge fades. MEDIA 1 locked or nothing
 * to remove → the same project. Not a drop: no "removed" toast.
 */
export function removeTransitions(p: Project, ids: readonly string[]): Project {
  if (mainLocked(p) || !Array.isArray(ids)) return p;
  const gone = new Set(ids);
  const transitions = p.transitions.filter((t) => !gone.has(t.id));
  const fadeIn = gone.has(EDGE_IN) ? null : p.fadeIn;
  const fadeOut = gone.has(EDGE_OUT) ? null : p.fadeOut;
  if (transitions.length === p.transitions.length && fadeIn === p.fadeIn && fadeOut === p.fadeOut) return p;
  return { ...p, transitions, fadeIn, fadeOut };
}

/**
 * "Use on every cut": every other MEDIA 1 cut gets this transition's kind and length (and its
 * hand-set mark), each clamped to its own room, left to right; a cut with no room for the minimum
 * is left as it was and counted in `skipped`. Cuts that had a transition keep its id.
 */
export function useOnEveryCut(p: Project, ctx: Ctx, id: string): { project: Project; skipped: number } {
  const src = transitionById(p, id);
  if (!src || mainLocked(p)) return { project: p, skipped: 0 };
  const order = mainOrder(p);
  const old = new Map(p.transitions.map((t) => [t.a, t]));
  // Start from this one alone, then fill the cuts in order, so each sees only what is already decided.
  let q: Project = { ...p, transitions: [src] };
  let skipped = 0;
  const keep: Transition[] = [];
  for (let i = 0; i + 1 < order.length; i++) {
    const a = order[i].id;
    if (a === src.a) continue;
    const lim = transitionLimits(q, ctx, a, src.kind);
    const was = old.get(a);
    if (lim.max < lim.min) {
      skipped++;
      if (was) keep.push(was);
      continue;
    }
    const t: Transition = { id: was?.id ?? `x${q.nextId}`, a, kind: src.kind, dur: Math.min(src.dur, lim.max), ...(src.manual ? { manual: true as const } : {}) };
    q = { ...q, transitions: [...q.transitions, t], nextId: was ? q.nextId : q.nextId + 1 };
  }
  const transitions = sortByCut(p, [...q.transitions, ...keep]);
  const same =
    transitions.length === p.transitions.length &&
    transitions.every((t, k) => {
      const o = p.transitions[k];
      return o.id === t.id && o.a === t.a && o.kind === t.kind && o.dur === t.dur && o.manual === t.manual;
    });
  return { project: same ? p : { ...q, transitions }, skipped };
}

/**
 * Sets the fade in from black ("in") or fade out to black ("out") in frames, clamped to [min, 3 s];
 * null removes it. MEDIA 1 locked or no change → the same project.
 */
export function setEdgeFade(p: Project, side: "in" | "out", frames: number | null): Project {
  if (mainLocked(p) || (side !== "in" && side !== "out")) return p;
  let v: number | null;
  if (frames === null) v = null;
  else if (!isNum(frames)) return p;
  else {
    const rate = srcRate(p);
    v = clamp(Math.round(frames), transMinFrames(rate), edgeMaxFrames(rate));
  }
  if (side === "in") return v === p.fadeIn ? p : { ...p, fadeIn: v };
  return v === p.fadeOut ? p : { ...p, fadeOut: v };
}

/** What a selection id names: an item, a transition, or an edge fade (only while it is set). */
export type Entity =
  | { type: "item"; item: Item }
  | { type: "transition"; transition: Transition }
  | { type: "edge"; side: "in" | "out"; frames: number };

/** The item, transition or edge fade behind a selection id (docs/05 §8.7 entityById). */
export function entityById(p: Project, id: string): Entity | undefined {
  if (id === EDGE_IN) return p.fadeIn === null ? undefined : { type: "edge", side: "in", frames: p.fadeIn };
  if (id === EDGE_OUT) return p.fadeOut === null ? undefined : { type: "edge", side: "out", frames: p.fadeOut };
  if (id.startsWith("x")) {
    const t = transitionById(p, id);
    return t ? { type: "transition", transition: t } : undefined;
  }
  const item = itemById(p, id);
  return item ? { type: "item", item } : undefined;
}

/** A fade value kept legal: null, or a whole number in [min, 3 s]. */
function settleFade(v: number | null, min: number, max: number): number | null {
  if (v === null) return null;
  if (!isNum(v)) return null;
  return clamp(Math.round(v), min, max);
}

/**
 * Restores invariants 1–5 (docs/05 §8.2) in one pass, without adding anything:
 * - each transition follows its `a` to a's current end cut; one whose a is gone, not on MEDIA 1, or
 *   last, or whose cut another one already holds, is dropped;
 * - lengths are whole and clamped to [min, kind max] and to the room left to right (the earlier cut
 *   wins a short clip; the edge fades win over the first / last cut); one that cannot keep the
 *   minimum is dropped;
 * - transitions are kept in cut order; edge fades clamped to [min, 3 s];
 * - text animations and word-by-word frames clamped (captions.ts settleText);
 * - v3 (docs/05 §9.1): keys (props of the kind, sorted, unique, ≤ 64, clamped), transform, crop,
 *   colour, corners, sticker colour / counts, effect amount / params legal (visual.ts settleItem).
 * `dropped` = the transitions it removed. Settling a settled project returns the same object.
 */
export function settle(p: Project, ctx: Ctx): { project: Project; dropped: string[] } {
  const rate = srcRate(p);
  const min = transMinFrames(rate);
  const fadeIn = settleFade(p.fadeIn, min, edgeMaxFrames(rate));
  const fadeOut = settleFade(p.fadeOut, min, edgeMaxFrames(rate));
  const order = mainOrder(p);
  const fades = edgeFades({ ...p, fadeIn, fadeOut }, order);
  const index = new Map(order.map((it, i) => [it.id, i]));

  const dropped: string[] = [];
  const byCut = new Map<number, Transition>();
  for (const t of p.transitions) {
    const i = index.get(t.a);
    if (i === undefined || i === order.length - 1 || byCut.has(i) || !transitionKind(t.kind)) dropped.push(t.id);
    else byCut.set(i, t);
  }
  const transitions: Transition[] = [];
  let prevI = -2;
  let prevPost = 0;
  for (const i of [...byCut.keys()].sort((x, y) => x - y)) {
    const t = byCut.get(i) as Transition;
    const want = clamp(isNum(t.dur) ? Math.round(t.dur) : min, min, transMaxFrames(t.kind, rate));
    const d = Math.min(want, cutRoom(p, ctx, order, i, t.kind, prevI === i - 1 ? prevPost : 0, 0, fades));
    if (d < min) {
      dropped.push(t.id);
      continue;
    }
    transitions.push(d === t.dur ? t : { ...t, dur: d });
    prevI = i;
    prevPost = post(d);
  }
  const sameTransitions = transitions.length === p.transitions.length && transitions.every((t, k) => t === p.transitions[k]);

  let textChanged = false;
  const items = p.items.map((it) => {
    // v3 fields first (keys, transform, crop, colour, stickers, effects), then T3's text rules.
    let next = settleItem(it);
    if (next.kind === "text") next = settleText(next as TextItem);
    if (next !== it) textChanged = true;
    return next;
  });
  if (sameTransitions && !textChanged && fadeIn === p.fadeIn && fadeOut === p.fadeOut) return { project: p, dropped };
  return {
    project: {
      ...p,
      items: textChanged ? items : p.items,
      transitions: sameTransitions ? p.transitions : transitions,
      fadeIn,
      fadeOut,
    },
    dropped,
  };
}
