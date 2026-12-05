/**
 * Preview geometry and text look (docs/05 §7.5). Pure: no DOM, so the maths is unit-tested.
 *
 * - The frame: 16 : 9 fits inside the panel (contain), centred, so the whole picture that will be
 *   exported is seen and no text can sit where the panel cuts it; 9 : 16 is a centred tall frame,
 *   panel-high. The panel's dark ground shows beside either. The 16 : 9 picture fills a 9 : 16
 *   frame by a centre crop (object-fit: cover).
 * - Text: TextStyle sizes are pixels at a 1080-px-high frame, so everything scales by
 *   frameHeight / 1080. Arabic text never gets letter-spacing (its letters must join).
 */
import type { CSSProperties } from "react";
import { K916, TEXT_EDGE_FRAC } from "../model/catalog";
import type { Aspect, TextFont, TextStyle } from "../model/types";

/**
 * Text placement shared by the preview and the export (docs/05 §8.6, decisions 11 and 12): a text
 * box stays TEXT_EDGE_FRAC × min(frame w, h) inside the frame (16 px at 1080; it replaced T2's 6
 * screen px, which depended on the window), and a text with no 9:16 place of its own is drawn there
 * at K916 × its 16:9 size.
 */
export { K916, TEXT_EDGE_FRAC };

/** Frame height the text sizes are written for (px). */
export const TEXT_REF_H = 1080;
/** Line height when the style says "Auto". */
export const AUTO_LINE_HEIGHT = 1.2;
/** Border (outline) width as a share of the font size; drawn behind the fill (paint-order). */
export const BORDER_EM = 0.08;

/** A box in the panel (CSS px). */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Font stacks of the text faces (preview/textFonts.css): the chosen face, then Cairo for Arabic. */
export const FONT_STACK: Record<TextFont, string> = {
  Nunito: '"CF Text Nunito", "CF Text Cairo", sans-serif',
  Inter: '"CF Text Inter", "CF Text Cairo", sans-serif',
  Cairo: '"CF Text Cairo", "CF Text Inter", sans-serif',
};

/** Where the picture frame sits in a panel of `w` × `h` (see the file comment). */
export function frameRect(w: number, h: number, aspect: Aspect): Rect {
  const pw = Math.max(0, w);
  const ph = Math.max(0, h);
  if (aspect === "9x16") {
    let height = ph;
    let width = (height * 9) / 16;
    if (width > pw) {
      width = pw;
      height = (width * 16) / 9;
    }
    return { left: (pw - width) / 2, top: (ph - height) / 2, width, height };
  }
  const unit = Math.min(pw / 16, ph / 9);
  const width = unit * 16;
  const height = unit * 9;
  return { left: (pw - width) / 2, top: (ph - height) / 2, width, height };
}

const ARABIC = /[\u0600-\u06FF]/;

/** Whether a text has Arabic letters (no letter-spacing then). */
export function isArabic(text: string): boolean {
  return ARABIC.test(text);
}

/** "#RRGGBB" + opacity 0 … 1 → "rgba(r, g, b, a)"; a broken colour is white. */
export function rgba(hex: string, opacity: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0xffffff;
  const a = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1));
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${Math.round(a * 1000) / 1000})`;
}

/** The CSS of a text item's words at a frame height (px). */
export function textCss(style: TextStyle, frameH: number, text: string): CSSProperties {
  const scale = frameH / TEXT_REF_H;
  const css: CSSProperties = {
    fontFamily: FONT_STACK[style.font] ?? FONT_STACK.Nunito,
    fontSize: `${Math.max(0, style.size * scale)}px`,
    fontWeight: style.weight,
    fontStyle: style.italic ? "italic" : "normal",
    textDecoration: style.underline ? "underline" : "none",
    lineHeight: style.lineHeight ?? AUTO_LINE_HEIGHT,
    letterSpacing: isArabic(text) ? 0 : `${style.letterSpacing / 100}em`,
    textAlign: style.align,
    color: rgba(style.color, style.colorOpacity),
  };
  if (style.borderOpacity > 0) {
    css.WebkitTextStroke = `${BORDER_EM}em ${rgba(style.border, style.borderOpacity)}`;
    css.paintOrder = "stroke fill";
  }
  return css;
}

/** How far two boxes overlap along each axis (px); 0 or less: they do not. */
export function overlap(a: Rect, b: Rect): { w: number; h: number } {
  return {
    w: Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left),
    h: Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top),
  };
}

/** A pill covers a text when their boxes overlap by at least this much both ways (px): a graze does not. */
export const COVER_PX = 8;

/** Whether a pill's box covers a text's box (by COVER_PX or more both ways). */
export function covers(pill: Rect, text: Rect): boolean {
  const o = overlap(pill, text);
  return o.w >= COVER_PX && o.h >= COVER_PX;
}

/** Whether two boxes overlap at all (by more than 0 px both ways). */
export function touches(a: Rect, b: Rect): boolean {
  const o = overlap(a, b);
  return o.w > 0 && o.h > 0;
}

/** How far a selected text's corner handles stick out of its box (px: 10-px squares centred on the corners, editor.css). */
export const HANDLE_OUT_PX = 5;
/**
 * A pill over this much of a handle (px both ways) covers the selected text, so the handle can be
 * reached under it; a pill over less leaves 7 px of the handle or more free (a text 2 px above the
 * tools pill keeps it shown).
 */
export const HANDLE_COVER_PX = 4;

/**
 * Whether a pill covers a text for rules 2 to 6: its box by COVER_PX both ways, or, for a selected
 * text, one of its corner handles by HANDLE_COVER_PX (a pill that only grazes the box can still lie
 * over a handle: the top-right handle of a bottom caption under the tools pill, R5-1). For a selected
 * text with a grip, any overlap with its box or its grip: the grip is there because the text cannot
 * be grabbed off the pills, so every pill over any of it goes while the pointer is on it (a small
 * caption 6 px under the play pill, R5-REAL-1), and a grip the frame's edge slid onto a pill beside
 * the text is never under a shown pill (R5V-F1).
 */
export function coversText(pill: Rect, t: { rect: Rect; selected: boolean; grip?: Rect }): boolean {
  if (covers(pill, t.rect)) return true;
  if (!t.selected) return false;
  if (t.grip !== undefined && (touches(pill, t.rect) || touches(pill, t.grip))) return true;
  const r = t.rect;
  const k = HANDLE_OUT_PX;
  return [r.left, r.left + r.width].some((x) =>
    [r.top, r.top + r.height].some((y) => {
      const o = overlap(pill, { left: x - k, top: y - k, width: 2 * k, height: 2 * k });
      return o.w >= HANDLE_COVER_PX && o.h >= HANDLE_COVER_PX;
    }),
  );
}

/** The glass pills over the picture that cover any of the text boxes, in the order given. */
export function covering<N extends string>(pills: readonly { name: N; rect: Rect }[], texts: readonly Rect[]): N[] {
  return pills.filter((p) => texts.some((r) => covers(p.rect, r))).map((p) => p.name);
}

/** Whether a point is on a box or within `margin` px of it. */
export function inBox(x: number, y: number, r: Rect, margin = 0): boolean {
  return x >= r.left - margin && x <= r.left + r.width + margin && y >= r.top - margin && y <= r.top + r.height + margin;
}

/**
 * Whether some point of `r` lies outside every box grown by `margin` px sideways and `marginY` px up
 * and down (exact: the boxes are cut into vertical slabs). An empty `r` counts as its centre point.
 */
export function exposed(r: Rect, boxes: readonly Rect[], margin = 0, marginY = margin): boolean {
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const w = Math.max(r.width, 1e-3);
  const h = Math.max(r.height, 1e-3);
  const a = { l: cx - w / 2, t: cy - h / 2, r: cx + w / 2, b: cy + h / 2 };
  const g = boxes.map((b) => ({ l: b.left - margin, t: b.top - marginY, r: b.left + b.width + margin, b: b.top + b.height + marginY }));
  const xs = [a.l, a.r, ...g.flatMap((b) => [b.l, b.r])].filter((x) => x >= a.l && x <= a.r).sort((p, q) => p - q);
  for (let i = 0; i + 1 < xs.length; i++) {
    if (xs[i + 1] - xs[i] <= 0) continue;
    const mid = (xs[i] + xs[i + 1]) / 2;
    const spans = g
      .filter((b) => b.l <= mid && b.r >= mid)
      .map((b): [number, number] => [Math.max(b.t, a.t), Math.min(b.b, a.b)])
      .filter(([top, bottom]) => bottom > top)
      .sort((p, q) => p[0] - q[0]);
    let y = a.t;
    for (const [top, bottom] of spans) {
      if (top > y) return true;
      y = Math.max(y, bottom);
    }
    if (y < a.b) return true;
  }
  return false;
}

/**
 * How far a selected text reaches out of its box and grip (px): its corner handles stick out 5 px.
 * Once the pills over a selected text have hidden for the pointer, they stay hidden while it is on
 * the box or this close to it, in a pill or not ({@link within}). They hide only for a point on the
 * box itself, so a ±3 px jiggle across any edge changes them at most once (rule 8).
 */
export const TEXT_REACH_PX = 6;
/**
 * A point this close to a shown pill counts as on the pill (px), so a sliver of a text box that pokes
 * out of a pill never takes the pointer from it.
 */
export const PILL_GUARD_PX = 2;
/**
 * The smallest free spot (px, wide × high) a selected text needs outside the pills to be grabbed
 * there without a grip: room for the pointer to go into the words off the pills. The 13-px slot
 * between the play and tools pills is narrower, so a caption seen only through it gets a grip
 * (R4-F1); the upper line of a two-line caption over the play pill is a free spot.
 */
export const GRAB_W_PX = 20;
export const GRAB_H_PX = 12;
/** Gap between the top of the pills and the grip of a selected text that lies under them (px). */
export const GRIP_GAP_PX = 6;
/** The grip's size (CSS px; panels.css .pv-grip). */
export const GRIP_W = 30;
export const GRIP_H = 20;
/**
 * How far beside its text a grip's centre may go (px): a text in the bottom-right corner under the
 * tall volume pill gets its grip over the tools pill beside it, not 115 px up (R5-3).
 */
export const GRIP_SWEEP_PX = 4 * GRIP_W;

/** A text on the frame, as the pills see it. */
export interface PillText {
  id: string;
  rect: Rect;
  selected: boolean;
  /** The grip drawn above the pills for a selected text that lies under them ({@link gripFor}). */
  grip?: Rect;
}

/** What the pills' visibility depends on (see {@link pillVisibility}); boxes and the pointer in page px. */
export interface PillScene<N extends string> {
  pills: readonly { name: N; rect: Rect }[];
  texts: readonly PillText[];
  /** The pointer while it is over the preview panel; null when it is outside. */
  pointer: { x: number; y: number } | null;
  /** Pills shown whatever else: keyboard focus in it, its menu open, or pressed. */
  held: readonly N[];
  /** Playing, and the pointer has rested (PILL_IDLE_MS in Preview.tsx). */
  resting: boolean;
  /** The text being dragged, resized or typed in. */
  active: string | null;
}

/** What {@link pillVisibility} carries from one look to the next. */
export interface PillMemo<N extends string> {
  /** The selected text the pointer went into: the pills over it stay hidden while the pointer stays on it. */
  latch: string | null;
  /** Pills hidden for the text being dragged, resized or typed in, until that ends. */
  gesture: readonly N[];
}

/** The memo before the first look. */
export function firstPillMemo<N extends string>(): PillMemo<N> {
  return { latch: null, gesture: [] };
}

/** Whether a point is on a text or its grip. */
function onText(x: number, y: number, t: PillText, margin = 0): boolean {
  return inBox(x, y, t.rect, margin) || (t.grip !== undefined && inBox(x, y, t.grip, margin));
}

/** The smallest box holding both a text and its grip: everything between them. */
export function hull(t: PillText): Rect | null {
  const g = t.grip;
  if (g === undefined) return null;
  const left = Math.min(g.left, t.rect.left);
  const top = Math.min(g.top, t.rect.top);
  const right = Math.max(g.left + g.width, t.rect.left + t.rect.width);
  const bottom = Math.max(g.top + g.height, t.rect.top + t.rect.height);
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * Whether the pointer is still on a selected text it went into (rule 6), in a pill or not: within
 * TEXT_REACH_PX of its box (where the handles are) or of its grip, and, for a text with a grip,
 * anywhere between the grip and the box (so the pointer can go from the grip down, or across, to any
 * part of a text that lies under the pills, however far the grip sits from it: R3-1, R3-3). The same
 * reach for a text with no grip, so a path that grazes its edge on the way to a handle keeps the
 * pills hidden (R4-F2). Preview.tsx gives the text this reach for presses too (.pv-reach), so a
 * press anywhere the pills stay hidden takes the text.
 */
export function within(x: number, y: number, t: PillText): boolean {
  if (onText(x, y, t, TEXT_REACH_PX)) return true;
  const h = hull(t);
  return h !== null && inBox(x, y, h, TEXT_REACH_PX);
}

/**
 * Whether a point is inside a box with rounded corners of `radius` px (the preview panel: a point
 * in a corner's square but past its curve is outside, as the browser hit-tests it: R4-REAL-1).
 */
export function inRounded(x: number, y: number, r: Rect, radius: number): boolean {
  if (!inBox(x, y, r)) return false;
  const k = Math.max(0, Math.min(radius, r.width / 2, r.height / 2));
  if (k === 0) return true;
  const cx = Math.min(Math.max(x, r.left + k), r.left + r.width - k);
  const cy = Math.min(Math.max(y, r.top + k), r.top + r.height - k);
  return Math.hypot(x - cx, y - cy) <= k;
}

/**
 * Which glass pills over the picture are hidden (docs/05 §7.5). With no text under it a pill always
 * shows (the T1 look). A pill that covers a text (rule 1: by COVER_PX both ways, over a selected
 * text's handle, or over any of a selected text that has a grip, or its grip: {@link coversText}):
 *
 * - rule 2: shows while the pointer is over the preview, at once, and hides when it is outside, so
 *   the words that will be exported can be read while working elsewhere;
 * - rule 3: always shows while held (keyboard focus in it, its menu open, pressed);
 * - rule 4: while playing, hides once the pointer rests, unless it rests on a pill;
 * - rule 6: hides over a selected text the pointer goes into (or onto its grip) at a point off every
 *   shown pill (a point within PILL_GUARD_PX of a shown pill is the pill's), so the text's words,
 *   body and handles can be seen and grabbed; stays hidden while the pointer stays on that text (its
 *   box, its handles, its grip and everything between the grip and the box, and TEXT_REACH_PX
 *   around them), however deep in a pill, and comes back once the pointer is past that reach. A
 *   control under a selected text is reached by going into its pill from outside the text (the pill
 *   then keeps the pointer), or after deselecting the text. While a text is dragged, resized or
 *   typed in, every pill that covered it stays hidden until that ends;
 * - rule 7: unselected texts never hide a pill while the pointer is over the preview.
 *
 * Rule 5 is panels.css: a shown pill is drawn above every text and takes the clicks in its box; a
 * hidden one lets them through. Returns the hidden pills in the order given and the memo for the next look.
 */
export function pillVisibility<N extends string>(s: PillScene<N>, memo: PillMemo<N>): { hidden: N[]; memo: PillMemo<N> } {
  const p = s.pointer;
  const textById = new Map(s.texts.map((t) => [t.id, t]));
  const active = s.active === null ? undefined : textById.get(s.active);
  const onPill = p !== null && s.pills.some((pl) => inBox(p.x, p.y, pl.rect));
  const covered = (r: Rect) => s.texts.some((t) => coversText(r, t));

  // Each pill by rules 2 to 4 and the gesture, before the selected text the pointer is on.
  const base = s.pills.map(({ name, rect }): "shown" | "hidden" | "gesture" => {
    if (s.held.includes(name)) return "shown";
    if (s.active !== null && (memo.gesture.includes(name) || (active !== undefined && coversText(rect, active)))) return "gesture";
    if (!covered(rect) || (p !== null && !(s.resting && !onPill))) return "shown";
    return "hidden";
  });

  // The selected text the pointer is on (rule 6). Let go once the pointer is past its reach; while
  // the pointer is within it the pills stay hidden however deep (its handles and body stay
  // grabbable: R2-1, R4-F2). Taken only on the text (or its grip) at a point off every pill shown by
  // the rules above (a click in a shown pill is the pill's). A pill that covers none of the text shows
  // anyway and takes its own clicks; going into it does not bring the others back (rule 8).
  let latch = memo.latch;
  if (latch !== null) {
    const t = textById.get(latch);
    if (!t || !t.selected || !p || !within(p.x, p.y, t)) latch = null;
  }
  if (latch === null && p && !s.pills.some((pl, i) => base[i] === "shown" && inBox(p.x, p.y, pl.rect, PILL_GUARD_PX))) {
    // The topmost (last drawn) selected text under the pointer.
    for (const t of s.texts) if (t.selected && onText(p.x, p.y, t)) latch = t.id;
  }
  const latched = latch === null ? undefined : textById.get(latch);

  const hidden: N[] = [];
  const gesture: N[] = [];
  s.pills.forEach(({ name, rect }, i) => {
    let hide = base[i] !== "shown";
    if (base[i] === "gesture") gesture.push(name);
    else if (!hide && !s.held.includes(name) && latched && coversText(rect, latched)) hide = true;
    if (hide) hidden.push(name);
  });
  return { hidden, memo: { latch, gesture } };
}

/** Where a selected text's grip goes ({@link gripFor}): its centre from the text box's centre, its bottom from the box's top (px). */
export interface GripSpot {
  dx: number;
  dy: number;
}

/**
 * Where the grip of a selected text that lies under the pills goes (rule 6 for a text with no free
 * spot of GRAB_W_PX × GRAB_H_PX outside the pills, such as a short caption at the bottom centre);
 * null when the text can be grabbed off the pills. Any pill over the text counts, not only one that
 * covers it by COVER_PX: a small caption 6 px under the play pill has no free spot either (R5-REAL-1).
 *
 * The grip sits above the pills, GRIP_GAP_PX over every pill under it, at the spot nearest the text:
 * its centre is tried every pixel from GRIP_SWEEP_PX left of the text to GRIP_SWEEP_PX right of it,
 * so a caption under the tall volume pill gets its grip over the low tools pill beside it, not 100 px
 * up (R3-2, R5-3).
 * Ties go to the spot nearest the text's centre. With `frame`, the grip stays inside it (the frame
 * clips what is outside); when no spot fits, the nearest spot is used anyway.
 */
export function gripFor(text: Rect, pills: readonly Rect[], frame?: Rect): GripSpot | null {
  if (!pills.some((r) => touches(r, text))) return null;
  const hw = GRAB_W_PX / 2;
  const hh = GRAB_H_PX / 2;
  const inner: Rect = { left: text.left + hw, top: text.top + hh, width: Math.max(0, text.width - GRAB_W_PX), height: Math.max(0, text.height - GRAB_H_PX) };
  if (exposed(inner, pills, PILL_GUARD_PX + hw, PILL_GUARD_PX + hh)) return null;

  const centre = text.left + text.width / 2;
  const right = text.left + text.width;
  let best: { cx: number; bottom: number; gap: number; off: number; fits: boolean } | null = null;
  const steps = Math.ceil(text.width + 2 * GRIP_SWEEP_PX);
  for (let i = 0; i <= steps; i++) {
    const cx = Math.min(text.left - GRIP_SWEEP_PX + i, right + GRIP_SWEEP_PX);
    const l = cx - GRIP_W / 2;
    const r = cx + GRIP_W / 2;
    // The pills under the grip (or within PILL_GUARD_PX of its sides): it goes above all of them.
    const under = pills.filter((pl) => pl.left < r + PILL_GUARD_PX && pl.left + pl.width > l - PILL_GUARD_PX);
    const bottom = Math.min(text.top, ...under.map((pl) => pl.top)) - GRIP_GAP_PX;
    const top = bottom - GRIP_H;
    const gx = Math.max(0, text.left - r, l - right);
    const gy = Math.max(0, text.top - bottom);
    const gap = Math.hypot(gx, gy);
    const off = Math.abs(cx - centre);
    const fits = frame === undefined || (l >= frame.left && r <= frame.left + frame.width && top >= frame.top && bottom <= frame.top + frame.height);
    const better =
      best === null ||
      (fits && !best.fits) ||
      (fits === best.fits && (gap < best.gap - 1e-6 || (Math.abs(gap - best.gap) <= 1e-6 && off < best.off - 1e-6)));
    if (better) best = { cx, bottom, gap, off, fits };
  }
  // The loop runs at least once (steps ≥ 0).
  return best === null ? null : { dx: best.cx - centre, dy: best.bottom - text.top };
}

/** Room kept between a text box and the frame's edge (CSS px), so its 10-px corner handles stay inside. */
export const HANDLE_ROOM = 6;

/**
 * A text box's share of the frame along one axis for {@link clampCentre}, counting the room its
 * corner handles need on both sides. 0 for an unmeasured frame.
 */
export function boxShare(boxPx: number, framePx: number): number {
  return framePx > 0 ? (Math.max(0, boxPx) + 2 * HANDLE_ROOM) / framePx : 0;
}

/**
 * A box centre along one axis (fraction of the frame) kept so the box stays inside the frame:
 * `size` is the box's share of the frame. A box larger than the frame is centred.
 */
export function clampCentre(centre: number, size: number): number {
  const half = Math.max(0, size) / 2;
  if (half >= 0.5) return 0.5;
  const c = Number.isFinite(centre) ? centre : 0.5;
  return Math.min(1 - half, Math.max(half, c));
}

/** The room kept between a text box and the frame's edge (px of that frame): TEXT_EDGE_FRAC × min(w, h). */
export function edgeMargin(frameW: number, frameH: number): number {
  return TEXT_EDGE_FRAC * Math.max(0, Math.min(frameW, frameH));
}

/**
 * A text box's share of the frame along one axis for {@link clampCentre}, counting the edge margin
 * on both sides ({@link edgeMargin}). 0 for an unmeasured frame. Used by the preview's DOM boxes and
 * the export layout alike, so both put a text at the same place.
 */
export function edgeShare(boxPx: number, framePx: number, marginPx: number): number {
  return framePx > 0 ? (Math.max(0, boxPx) + 2 * Math.max(0, marginPx)) / framePx : 0;
}

/**
 * The CSS transform of a text's DOM box (.pv-text) for its keyed scale and turn (T4): centred on its
 * place as T3's `translate(-50%, -50%)`, then turned and scaled about its centre, as the canvas draws it.
 * Undefined = T3's own (panels.css).
 */
export function boxTransform(scale: number, rotation: number): string | undefined {
  const s = Number.isFinite(scale) ? scale : 1;
  const r = Number.isFinite(rotation) ? rotation : 0;
  if (s === 1 && r === 0) return undefined;
  return `translate(-50%, -50%)${r ? ` rotate(${Math.round(r * 1000) / 1000}deg)` : ""}${s !== 1 ? ` scale(${Math.round(s * 10000) / 10000})` : ""}`;
}
