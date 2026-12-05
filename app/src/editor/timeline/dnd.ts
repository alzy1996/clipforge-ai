/**
 * Dragging a scanned clip from the media panel onto the timeline (HTML5 drag and drop).
 * The data is CLIP_MIME with JSON {clipId, as}: "media" puts the clip's video on a media track,
 * "audio" its game sound on an audio track. Browsers hide the data until the drop, so the panel
 * also notes the drag here (startClipDrag) and the timeline can show "not allowed" while hovering.
 */

export const CLIP_MIME = "application/x-clipforge-clip";

/** What a dragged media panel tile carries. */
export interface ClipDrag {
  clipId: string;
  as: "media" | "audio";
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
    return { clipId: x.clipId, as: x.as };
  } catch {
    return null;
  }
}
