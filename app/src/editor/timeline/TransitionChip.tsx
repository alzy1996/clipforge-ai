/**
 * A transition chip on MEDIA 1 (docs/05 §8.7): centred on its cut in the 22 px band at the bottom of
 * the lane, drawn at least 24 px wide (the window's own width when wider) and pressed over at least
 * 32 px. Its kind's line icon sits in it. Selected: the white 2 px outline of T2's selection and two
 * 10 px stretch handles. An edge fade is a half-chip at frame 0 or at MEDIA 1's end with one handle.
 * Locked MEDIA 1: greyed, no handles.
 *
 * Pointer and key handling live in Timeline.tsx (one delegated handler, like the blocks): the chip
 * carries `data-trans` (its id) and each handle `data-stretch` ("start" / "end"). Each chip is a
 * Tab stop right after its clip (role="button"; Enter selects, Delete removes).
 */
import type { LucideIcon } from "lucide-react";
import {
  Blend,
  ChevronsRight,
  CircleDot,
  Clock,
  Contrast,
  Droplet,
  Grid3x3,
  Moon,
  PanelLeftOpen,
  Spline,
  SquareSplitHorizontal,
  Sun,
  Sunrise,
  Sunset,
  Wind,
  Zap,
  ZoomIn,
} from "lucide-react";
import { memo } from "react";
import { transitionKind } from "../model/catalog";
import { EDGE_IN, EDGE_OUT } from "../model/transitions";
import { CHIP_BAND_H, CHIP_MIN_PX, CHIP_TOP, HANDLE_PX, type ChipBox } from "./geometry";

/** The line icon of each Transitions-pane family (lucide; never emoji). */
const FAMILY_ICON: Record<string, LucideIcon> = {
  fade: Blend,
  dipBlack: Moon,
  edgeIn: Sunrise,
  edgeOut: Sunset,
  dipWhite: Sun,
  fadegrays: Contrast,
  whip: Wind,
  zoom: ZoomIn,
  flash: Zap,
  wipe: SquareSplitHorizontal,
  push: ChevronsRight,
  slide: PanelLeftOpen,
  softWipe: Spline,
  circle: CircleDot,
  clock: Clock,
  pixelate: Grid3x3,
  blur: Droplet,
};

/** The family (Transitions-pane tile) of a kind id or an edge id. */
export function familyOf(kind: string): string {
  if (kind === EDGE_IN) return "edgeIn";
  if (kind === EDGE_OUT) return "edgeOut";
  return transitionKind(kind)?.family ?? "fade";
}

/** The icon of a family. */
export function familyIcon(family: string): LucideIcon {
  return FAMILY_ICON[family] ?? Blend;
}

export interface TransitionChipProps {
  id: string;
  /** Catalog kind, or EDGE_IN / EDGE_OUT. */
  kind: string;
  /** Drawn box and press area (px on the lane's content; timeline/geometry chipBox / edgeChipBox). */
  box: ChipBox;
  /** "Crossfade 0.5 s between Skill_01 and Funny_02". */
  label: string;
  selected: boolean;
  locked: boolean;
  /** A clip on either side is being dragged: the chip steps back. */
  dim?: boolean;
  /** The live length while stretching ("0.6 s"), drawn above the chip. */
  live?: string | null;
  /** Edge half-chips: which side; transitions: none. */
  edge?: "in" | "out";
  /** Not drawn (the effective fade is under the minimum): greyed. */
  inert?: boolean;
}

export const TransitionChip = memo(function TransitionChip({ id, kind, box, label, selected, locked, dim, live, edge, inert }: TransitionChipProps) {
  const C = familyIcon(familyOf(kind));
  const handles = selected && !locked;
  // The press area covers the drawn chip, its 32 px minimum and, when selected, the handles outside it.
  const left = Math.min(box.hitLeft, handles && edge !== "in" ? box.left - HANDLE_PX : box.hitLeft);
  const right = Math.max(box.hitLeft + box.hitWidth, handles && edge !== "out" ? box.left + box.width + HANDLE_PX : 0);
  const cls = ["tc-chip", selected && "is-sel", locked && "is-locked", dim && "is-dim", edge && `tc-edge tc-edge-${edge}`, inert && "is-inert"].filter(Boolean).join(" ");
  return (
    <div
      className={cls}
      data-trans={id}
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-pressed={selected}
      title={label}
      style={{ left, width: right - left, top: CHIP_TOP, height: CHIP_BAND_H }}
    >
      <span className="tc-body" style={{ left: box.left - left, width: box.width }}>
        {box.width >= CHIP_MIN_PX ? <C size={14} strokeWidth={1.75} aria-hidden="true" focusable="false" /> : null}
      </span>
      {handles && edge !== "in" ? <span className="tc-handle tc-handle-start" data-stretch="start" style={{ left: box.left - left - HANDLE_PX }} aria-hidden="true" /> : null}
      {handles && edge !== "out" ? <span className="tc-handle tc-handle-end" data-stretch="end" style={{ left: box.left - left + box.width }} aria-hidden="true" /> : null}
      {live ? (
        <span className="tc-live" dir="ltr" style={{ left: box.left - left + box.width / 2 }} aria-live="polite">
          {live}
        </span>
      ) : null}
    </div>
  );
});
