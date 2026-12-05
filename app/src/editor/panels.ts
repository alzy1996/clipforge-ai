/**
 * Pure helpers of the panels around the timeline (docs/05 §7.5): what the media panel lists and
 * where its "+" puts a sound, how the inspector reads typed numbers and colours, and when it has
 * more to scroll.
 */
import type { ClipRow } from "../engine/types";
import { isKept } from "../review/why";
import { addTrack, canPlace, compareTracks, insertClip } from "./model/ops";
import type { Ctx, Project, Track } from "./model/types";

/**
 * The scan's clips as the media panel lists them: the kept ones first, then the rest, each part
 * in rank order (no rank last); deleted clips are left out.
 */
export function libraryClips(clips: readonly ClipRow[]): ClipRow[] {
  const rank = (c: ClipRow) => c.rank ?? Number.POSITIVE_INFINITY;
  return clips
    .filter((c) => c.status !== "deleted")
    .sort((a, b) => Number(isKept(b)) - Number(isKept(a)) || rank(a) - rank(b) || a.id.localeCompare(b.id));
}

/** Clip ids that have an item of this kind on the timeline (the tiles' "on the timeline" mark). */
export function usedClips(p: Project, kind: "media" | "audio"): Set<string> {
  const out = new Set<string>();
  for (const it of p.items) if (it.kind === kind) out.add(it.clipId);
  return out;
}

/**
 * The audio tracks a sound tile's "+" may use on its own, in display order (AUDIO 1 first): unlocked
 * and visible (docs/05 §7.2: a hidden track is not heard, so a new sound never goes there).
 */
export function soundTracks(p: Project): Track[] {
  return p.tracks.filter((t) => canPlace(t, "audio")).sort(compareTracks);
}

/** The first audio track a sound tile's "+" may use (see {@link soundTracks}). */
export function soundTrack(p: Project): Track | undefined {
  return soundTracks(p)[0];
}

/**
 * A clip's game sound at a frame, as one change: on the first unlocked, visible audio track where
 * it fits right at that frame, else on a new AUDIO track (so it starts where the user asked and is
 * heard). `id` is null when it cannot be added (an unknown clip).
 */
export function addSoundAt(p: Project, ctx: Ctx, clipId: string, frame: number): { project: Project; id: string | null } {
  const at = Math.max(0, Math.round(Number.isFinite(frame) ? frame : 0));
  for (const track of soundTracks(p)) {
    const r = insertClip(p, ctx, clipId, track.id, at);
    if (r.id === null) return { project: p, id: null };
    if (r.project.items.find((it) => it.id === r.id)?.start === at) return r;
  }
  const { project: q, id: trackId } = addTrack(p, "audio");
  const r = insertClip(q, ctx, clipId, trackId, at);
  return r.id === null ? { project: p, id: null } : r;
}

/**
 * The words a text edit may save: what was typed, or null when it is empty or only spaces and
 * line breaks. An emptied text would be an invisible box on the picture and a nameless block on
 * the timeline, so the last words stay until something is typed (Delete removes a text).
 */
export function wordsToCommit(typed: string): string | null {
  return typed.trim() === "" ? null : typed;
}

const ARABIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;

/**
 * A typed number: Latin or Arabic-Indic digits, a dot or a comma (or the Arabic decimal mark) as
 * the decimal point, an optional sign and a trailing "%" or "\u00D7". Null when it is not a number.
 */
export function parseNumber(text: string): number | null {
  const s = text
    .trim()
    .replace(ARABIC_DIGITS, (d) => String(d.charCodeAt(0) & 0xf))
    .replace(/[,\u066B]/g, ".")
    .replace(/\u2212/g, "-")
    .replace(/\s*[%\u00D7xX]$/, "");
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** A typed colour ("5bff93", "#5BFF93") → "#5BFF93", or null. */
export function parseHex(text: string): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(text.trim());
  return m ? `#${m[1].toUpperCase()}` : null;
}

/** A number as a field shows it: at most `decimals` places, no trailing zeros ("1.5", "100"). */
export function fmtNumber(n: number, decimals = 2): string {
  const f = 10 ** decimals;
  return String(Math.round(n * f) / f);
}

/**
 * Whether a scroll box has content past its top and past its bottom (the inspector's fades and its
 * "more below" button: DESIGN-6). One pixel of slack absorbs fractional sizes; an empty or
 * unmeasured box has neither.
 */
export function scrollEdges(scrollTop: number, scrollHeight: number, clientHeight: number): { above: boolean; below: boolean } {
  if (!(clientHeight > 0) || !(scrollHeight > 0)) return { above: false, below: false };
  return { above: scrollTop > 1, below: scrollTop + clientHeight < scrollHeight - 1 };
}

/** How deep the inspector's top fade is (px; panels.css `.in-body.is-more-above`). */
export const FADE_TOP_PX = 22;
/** How deep the inspector's bottom fade is (px; panels.css `.in-body.is-more-below`). */
export const FADE_BOTTOM_PX = 40;

/**
 * How far to scroll a scroll box so a field reached with the keys sits clear of its faded edges
 * (V2-D1). `top` and `bottom` are the field's edges measured from the box's visible top, `height`
 * the box's visible height. Negative: scroll up. 0: it is already clear. A field taller than the room
 * between the fades gets its top shown. The browser keeps the scroll in range.
 */
export function revealBy(top: number, bottom: number, height: number, padTop = FADE_TOP_PX + 2, padBottom = FADE_BOTTOM_PX + 4): number {
  if (top < padTop) return top - padTop;
  const over = bottom - (height - padBottom);
  if (over > 0) return Math.min(over, top - padTop);
  return 0;
}
