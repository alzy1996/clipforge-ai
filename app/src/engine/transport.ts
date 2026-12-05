/**
 * How the app talks to the engine. Three implementations:
 * - tauri: the real Windows app (Rust core pipes JSON lines to the engine process),
 * - ws:    dev only, the browser + the Python bridge on the cloud computer,
 * - mock:  an in-browser fake engine for screenshots and tests.
 */
export interface Transport {
  kind: "tauri" | "ws" | "mock";
  /** One JSON line, no trailing \n. */
  send(line: string): Promise<void>;
  /** One JSON line from the engine. Returns an unsubscribe function. */
  onLine(cb: (line: string) => void): () => void;
  /** The engine process ended. */
  onExit(cb: (info: { code: number | null }) => void): () => void;
  /** The engine (re)started: the client must send `hello` again. */
  onStarted(cb: () => void): () => void;
  restartEngine(): Promise<void>;
  /** URL for <img>/<video> src from an absolute path. */
  mediaUrl(absPath: string): string;
  pickVideo(): Promise<string | null>;
  pickFolder(): Promise<string | null>;
  /**
   * Optional (T5): files to import (asset.import). "music" filters to sound files, "any" to every
   * format the engine imports (video, picture, sound). Empty when the dialog was closed.
   */
  pickMedia?(kind: "music" | "any"): Promise<string[]>;
  /**
   * "Show in folder": the OS file manager opens the item's folder with the item selected.
   * Never launches the file itself. Pass a file when there is one; a folder is shown inside its parent.
   */
  showInFolder(absPath: string): Promise<void>;
  /** Optional: the folder that holds the app's and the engine's log files ("Show the logs folder"). */
  logsFolder?(): Promise<string | null>;
  onFileDrop(cb: (paths: string[]) => void): () => void;
  /**
   * Optional: the OS drag is over the window (true) or left it (false).
   * Tauri delivers native drags only through its own events, so HTML5 drag
   * events never fire there; this lets the drop zone show its drag-over state.
   */
  onDragHover?(cb: (hovering: boolean) => void): () => void;
}

/** Video files the pickers and the drop zone accept. */
export const VIDEO_EXTENSIONS = ["mp4", "mkv", "mov", "flv", "avi", "webm", "ts", "m4v"] as const;

/** Sound files the Import music picker offers (engine assets.py imports these). */
export const MUSIC_EXTENSIONS = ["mp3", "wav", "flac", "ogg", "opus", "m4a"] as const;
/** Every file the Library Import picker offers: video, picture and sound (no WebP / GIF). */
export const IMPORT_EXTENSIONS = ["mp4", "mov", "mkv", "png", "jpg", "jpeg", ...MUSIC_EXTENSIONS] as const;

export function isVideoPath(path: string): boolean {
  const m = /\.([A-Za-z0-9]+)$/.exec(path.trim());
  return !!m && (VIDEO_EXTENSIONS as readonly string[]).includes(m[1].toLowerCase());
}

/** A tiny listener set used by every transport. */
export class Listeners<T extends unknown[]> {
  private set = new Set<(...args: T) => void>();

  add(cb: (...args: T) => void): () => void {
    this.set.add(cb);
    return () => {
      this.set.delete(cb);
    };
  }

  emit(...args: T): void {
    for (const cb of [...this.set]) {
      try {
        cb(...args);
      } catch (e) {
        console.error("listener failed", e);
      }
    }
  }

  get size(): number {
    return this.set.size;
  }
}
