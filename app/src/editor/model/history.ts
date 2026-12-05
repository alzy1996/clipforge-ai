/**
 * Undo / redo (docs/05 §7.4): snapshots of whole values (projects are immutable, so a step is a
 * reference, not a copy). Pure: every function returns a new history.
 */

/** Past values (oldest first) and undone values (the next redo last). */
export interface History<T> {
  past: T[];
  future: T[];
  /** Most past steps kept; the oldest are dropped beyond it. */
  limit: number;
}

/** Steps kept in memory. */
export const HISTORY_LIMIT = 100;
/**
 * Steps saved with the project, and the most bytes of a save line, project and history together
 * (docs/05 §7.4: "fewer steps if the line would pass 600 KB"; the engine takes up to 900 000).
 */
export const SAVE_STEPS = 50;
export const SAVE_BYTES = 600_000;

/** A history with nothing to undo or redo, keeping at most `limit` past steps. */
export function emptyHistory<T>(limit = HISTORY_LIMIT): History<T> {
  return { past: [], future: [], limit: Math.max(0, Math.floor(limit)) };
}

/** Records `prev` (the value before a change): it becomes the newest undo step; redo is cleared. */
export function record<T>(h: History<T>, prev: T): History<T> {
  const past = [...h.past, prev];
  return { past: past.slice(Math.max(0, past.length - h.limit)), future: [], limit: h.limit };
}

/** Steps back: returns the value to show and the history with `current` ready to redo. Null when there is nothing to undo. */
export function undo<T>(h: History<T>, current: T): { history: History<T>; value: T } | null {
  if (!h.past.length) return null;
  return {
    history: { past: h.past.slice(0, -1), future: [...h.future, current], limit: h.limit },
    value: h.past[h.past.length - 1],
  };
}

/** Steps forward again: returns the value to show and the history with `current` ready to undo. Null when there is nothing to redo. */
export function redo<T>(h: History<T>, current: T): { history: History<T>; value: T } | null {
  if (!h.future.length) return null;
  const past = [...h.past, current];
  return {
    history: { past: past.slice(Math.max(0, past.length - h.limit)), future: h.future.slice(0, -1), limit: h.limit },
    value: h.future[h.future.length - 1],
  };
}

/** UTF-8 length of a string (Arabic text is two bytes a letter). */
function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** UTF-8 bytes of a value's JSON, as the engine counts them. */
export function jsonBytes(v: unknown): number {
  return utf8Bytes(JSON.stringify(v) ?? "null");
}

/** Bytes a project.save line takes besides the project and the history (ids, command name, keys). */
export const SAVE_LINE_OVERHEAD = 256;

/**
 * The history to save with `value` (docs/05 §7.4): the newest past steps (at most `maxSteps`) that fit,
 * together with the value itself, in `maxBytes` of request line. A big project leaves less room for its
 * history (none when it alone takes the budget), so the save never fails for its history.
 */
export function historyForSave<T>(h: History<T>, value: T, maxSteps = SAVE_STEPS, maxBytes = SAVE_BYTES): History<T> {
  return trimForSave(h, maxSteps, maxBytes - jsonBytes(value) - SAVE_LINE_OVERHEAD);
}

/**
 * The history to save with the project: the newest past steps (at most `maxSteps`) whose JSON,
 * as a whole, fits in `maxBytes` (UTF-8); redo steps are dropped.
 */
export function trimForSave<T>(h: History<T>, maxSteps = SAVE_STEPS, maxBytes = SAVE_BYTES): History<T> {
  let total = utf8Bytes(JSON.stringify({ past: [], future: [], limit: h.limit }));
  let keep = 0;
  for (let i = h.past.length - 1; i >= 0 && keep < maxSteps; i--) {
    const add = utf8Bytes(JSON.stringify(h.past[i]) ?? "null") + (keep > 0 ? 1 : 0);
    if (total + add > maxBytes) break;
    total += add;
    keep++;
  }
  return { past: keep ? h.past.slice(-keep) : [], future: [], limit: h.limit };
}
