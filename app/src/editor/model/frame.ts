/**
 * What the preview shows and plays at a frame (docs/05 §7.2 "Layers in the preview").
 * Pure: the player asks these and drives its video / audio elements from the answer.
 */
import { compareTracks, itemEnd } from "./ops";
import type { AudioItem, MediaItem, Project, TextItem, Track } from "./types";

/** The video frame to show: a media item and the VOD second inside its clip. */
export interface Picture {
  item: MediaItem;
  srcTime: number;
}

/** A sound to play: a clip's sound (media at speed 1, or an audio item) and its VOD second. */
export interface Sound {
  item: MediaItem | AudioItem;
  srcTime: number;
}

/** Everything the preview needs at one frame. */
export interface FrameView {
  /** The highest-numbered visible media track's item at the frame, or null (black). */
  picture: Picture | null;
  /** Text items at the frame, TEXT 1 first, so later ones draw on top. */
  texts: TextItem[];
  /** Audible items at the frame: not muted, volume > 0, track not hidden, media only at speed 1. */
  sounds: Sound[];
}

const covers = (it: { start: number; dur: number }, frame: number) => it.start <= frame && frame < itemEnd(it);

/** VOD second shown at `frame` by a clip item. */
function srcTimeAt(p: Project, it: MediaItem | AudioItem, frame: number): number {
  return it.srcIn + ((frame - it.start) / p.fps) * it.speed;
}

/** Visible tracks of a kind, in display order. */
function visible(p: Project, kind: Track["kind"]): Track[] {
  return p.tracks.filter((t) => t.kind === kind && !t.hidden).sort(compareTracks);
}

/** The picture, texts and sounds at `frame`. */
export function resolveFrame(p: Project, frame: number): FrameView {
  let picture: Picture | null = null;
  for (const t of visible(p, "media").reverse()) {
    const it = p.items.find((x): x is MediaItem => x.kind === "media" && x.trackId === t.id && covers(x, frame));
    if (it) {
      picture = { item: it, srcTime: srcTimeAt(p, it, frame) };
      break;
    }
  }
  const texts: TextItem[] = [];
  for (const t of visible(p, "text")) {
    for (const it of p.items) if (it.kind === "text" && it.trackId === t.id && covers(it, frame)) texts.push(it);
  }
  const sounds: Sound[] = [];
  for (const t of [...visible(p, "media"), ...visible(p, "audio")]) {
    for (const it of p.items) {
      if (it.kind === "text" || it.trackId !== t.id || !covers(it, frame)) continue;
      if (it.muted || !(it.volume > 0) || (it.kind === "media" && it.speed !== 1)) continue;
      sounds.push({ item: it, srcTime: srcTimeAt(p, it, frame) });
    }
  }
  return { picture, texts, sounds };
}

/** The next change of picture: the item that becomes the picture, at which frame, showing which VOD second. */
export interface NextPicture {
  item: MediaItem;
  frame: number;
  srcTime: number;
}

/**
 * The first picture after `frame` that differs from the one shown at `frame` (the one to preload).
 * The picture can only change where a visible media item starts or where the current picture item
 * ends, so those frames are tried in order: a MEDIA 2 overlay that starts during the current clip
 * is next, and so is the clip under it again once the overlay ends (`srcTime` says where it then
 * resumes). Null when the picture never changes again (black frames are skipped over).
 */
export function nextPictureAt(p: Project, frame: number): NextPicture | null {
  const current = resolveFrame(p, frame).picture?.item ?? null;
  const shown = new Set(visible(p, "media").map((t) => t.id));
  const candidates = new Set<number>();
  for (const x of p.items) if (x.kind === "media" && shown.has(x.trackId) && x.start > frame) candidates.add(x.start);
  if (current) candidates.add(itemEnd(current));
  for (const at of [...candidates].sort((a, b) => a - b)) {
    const pic = resolveFrame(p, at).picture;
    if (pic && pic.item.id !== current?.id) return { item: pic.item, frame: at, srcTime: pic.srcTime };
  }
  return null;
}

/** The next picture item to preload (nextPictureAt's item), or null. */
export function nextPicture(p: Project, frame: number): MediaItem | null {
  return nextPictureAt(p, frame)?.item ?? null;
}
