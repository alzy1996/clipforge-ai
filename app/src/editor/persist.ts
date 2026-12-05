/**
 * Editor autosave (docs/05 §7.4): `project.save` SAVE_DELAY_MS after the last change, with the
 * undo history trimmed for saving (model/history.ts trimForSave). The newest change is never lost:
 * a flush takes its snapshot at once, and a save that is still running is followed by another one
 * with the newer state. Nothing is saved while the editor is not ready (`read` returns null).
 *
 * The saver itself has no engine or React in it (the caller injects `save`), so the debounce,
 * flush and in-flight rules are unit-tested with fake timers.
 */
import { useEffect } from "react";
import { EngineErr } from "../engine/client";
import { useApp } from "../state/store";
import type { History } from "./model/history";
import type { Project } from "./model/types";

/** Quiet time after the last change before it is saved (docs/05 §7.4). */
export const SAVE_DELAY_MS = 600;

/** What the top bar shows: Saved / Saving… / not saved yet / Not saved, Retry. */
export type SaveState = "saved" | "dirty" | "saving" | "error";

/** Everything one project.save sends. */
export interface SaveSnapshot {
  jobId: string;
  project: Project;
  history: History<Project>;
}

export interface AutosaverOptions {
  /** The newest state to save, or null when nothing may be saved now (the editor is not ready). */
  read(): SaveSnapshot | null;
  /** Sends one snapshot (project.save) and resolves with the engine's new rev. */
  save(snapshot: SaveSnapshot): Promise<{ rev: number }>;
  /** The save state changed; `rev` is set when a save of the open project just succeeded. */
  onState(state: SaveState, rev?: number, error?: EngineErr): void;
  /** A save failed. `retry` sends that project's newest state again. */
  onError?(error: EngineErr, retry: () => void): void;
  /** A snapshot reached the engine: of the open project, or of one opened before (its save, or its Retry). */
  onSaved?(snapshot: SaveSnapshot): void;
  delayMs?: number;
}

export interface Autosaver {
  /** The open project changed: it is saved after the quiet time. */
  changed(): void;
  /** Saves the newest change now (its snapshot is taken at once); resolves when every save has ended. */
  flush(): Promise<void>;
  /** Another project opens: changes start from zero. Saves already taken still go out. */
  reset(): void;
  /** Stops the timer; results that arrive later change nothing. */
  dispose(): void;
  /** The current save state (tests). */
  state(): SaveState;
}

interface Pending {
  snapshot: SaveSnapshot;
  version: number;
  gen: number;
}

/**
 * Creates the autosaver of one editor. Versions count changes of the open project: a save carries
 * the version it was taken at, and the project is "saved" once the engine confirmed the newest one.
 */
export function createAutosaver(o: AutosaverOptions): Autosaver {
  const delay = o.delayMs ?? SAVE_DELAY_MS;
  // `gen` changes when another project opens (reset) so late results of the old one change nothing.
  let gen = 0;
  let version = 0;
  let savedVersion = 0;
  // The newest version handed to `save` (running or queued) for the open project.
  let sentVersion = 0;
  let failed: EngineErr | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Pending | null = null;
  const queue: Pending[] = [];
  let idleWaiters: (() => void)[] = [];
  let current: SaveState = "saved";
  let disposed = false;

  const compute = (): SaveState => {
    if ((running && running.gen === gen) || queue.some((q) => q.gen === gen)) return "saving";
    if (failed) return "error";
    return version > savedVersion ? "dirty" : "saved";
  };

  const report = (rev?: number) => {
    if (disposed) return;
    const next = compute();
    if (next === current && rev === undefined) return;
    current = next;
    o.onState(next, rev, next === "error" ? (failed ?? undefined) : undefined);
  };

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const settleIdle = () => {
    if (running || queue.length) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  };

  const start = (job: Pending) => {
    running = job;
    if (job.gen === gen) failed = null;
    report();
    let rev: number | undefined;
    const ok = (r: { rev: number }) => {
      if (!disposed) o.onSaved?.(job.snapshot);
      if (job.gen !== gen) return;
      savedVersion = Math.max(savedVersion, job.version);
      rev = r.rev;
    };
    const fail = (e: unknown) => {
      const err = EngineErr.from(e);
      if (job.gen === gen) {
        failed = err;
        // That version did not reach the engine: the next flush sends the newest state again.
        if (sentVersion <= job.version) sentVersion = savedVersion;
      }
      if (!disposed) o.onError?.(err, job.gen === gen ? () => void flush() : () => enqueue({ ...job }));
    };
    Promise.resolve()
      .then(() => o.save(job.snapshot))
      .then(ok, fail)
      .finally(() => {
        running = null;
        const next = queue.shift();
        if (next) start(next);
        report(rev);
        settleIdle();
      });
  };

  const enqueue = (job: Pending) => {
    // A newer snapshot of the same project replaces the queued one; older projects keep theirs.
    const i = queue.findIndex((q) => q.gen === job.gen);
    if (i >= 0) queue.splice(i, 1);
    if (running) {
      queue.push(job);
      report();
    } else start(job);
  };

  const idle = (): Promise<void> =>
    running || queue.length ? new Promise<void>((resolve) => idleWaiters.push(resolve)) : Promise.resolve();

  function flush(): Promise<void> {
    clearTimer();
    if (!disposed && (version > sentVersion || (failed && version > savedVersion))) {
      const snapshot = o.read();
      if (snapshot) {
        sentVersion = version;
        enqueue({ snapshot, version, gen });
      }
    }
    return idle();
  }

  return {
    changed() {
      if (disposed) return;
      version++;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, delay);
      report();
    },
    flush,
    reset() {
      clearTimer();
      gen++;
      version = 0;
      savedVersion = 0;
      sentVersion = 0;
      failed = null;
      current = "saved";
    },
    dispose() {
      clearTimer();
      gen++;
      disposed = true;
    },
    state: () => current,
  };
}

/** The app's toast for a failed save: the message, the code line and Retry. */
export function saveFailedToast(error: EngineErr, retry: () => void): void {
  useApp.getState().toastShow({
    tone: "error",
    msg: { key: "editor.save.failed" },
    detail: { key: "err.code", params: { code: error.code } },
    action: { label: { key: "action.retry" }, run: retry },
  });
}

/**
 * While the editor is mounted: saves when the window closes or the page goes away (best effort,
 * the engine may not answer in time), and once more when the editor unmounts.
 */
export function useSaveOnExit(flush: () => void): void {
  useEffect(() => {
    const exit = () => flush();
    window.addEventListener("beforeunload", exit);
    window.addEventListener("pagehide", exit);
    return () => {
      window.removeEventListener("beforeunload", exit);
      window.removeEventListener("pagehide", exit);
      flush();
    };
  }, [flush]);
}
