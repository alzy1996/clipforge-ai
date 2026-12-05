/**
 * The real app: the Rust core owns the engine process and relays JSON lines.
 *
 * Contract with src-tauri (written to match this file exactly):
 * - invoke("engine_send", { line })      one protocol line, no trailing \n
 * - invoke("engine_restart")             stop + start the engine (a fresh Job Object)
 * - event "engine-line"     payload: string (one JSON line)
 * - event "engine-exit"     payload: { code: number | null }
 * - event "engine-started"  (no payload) → the client sends hello again
 * Media goes through the asset protocol (convertFileSrc, scoped to the app data folder),
 * pickers through plugin-dialog, drops through the webview, and "Show in folder" through
 * plugin-opener revealItemInDir (capability `opener:allow-reveal-item-in-dir` only: it opens
 * Explorer with the item selected and never runs anything; open_path is not granted).
 */
import { appLocalDataDir, join } from "@tauri-apps/api/path";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { IMPORT_EXTENSIONS, Listeners, MUSIC_EXTENSIONS, VIDEO_EXTENSIONS, type Transport } from "./transport";

/** Subscribe to a Tauri event; the returned function also works before `listen` resolves. */
function tauriListen<T>(name: string, cb: (payload: T) => void): () => void {
  let un: UnlistenFn | null = null;
  let dead = false;
  listen<T>(name, (e) => cb(e.payload))
    .then((fn) => {
      if (dead) fn();
      else un = fn;
    })
    .catch((e) => console.error(`listen ${name} failed`, e));
  return () => {
    dead = true;
    un?.();
  };
}

export function createTauriTransport(): Transport {
  const lines = new Listeners<[string]>();
  const exits = new Listeners<[{ code: number | null }]>();
  const starts = new Listeners<[]>();
  const drops = new Listeners<[string[]]>();
  const hovers = new Listeners<[boolean]>();

  // One native subscription each, fanned out to any number of app listeners.
  tauriListen<string>("engine-line", (payload) => lines.emit(payload));
  tauriListen<{ code: number | null }>("engine-exit", (payload) =>
    exits.emit({ code: typeof payload?.code === "number" ? payload.code : null }),
  );
  tauriListen<unknown>("engine-started", () => starts.emit());

  getCurrentWebview()
    .onDragDropEvent((event) => {
      const p = event.payload;
      if (p.type === "enter" || p.type === "over") hovers.emit(true);
      else if (p.type === "leave") hovers.emit(false);
      else if (p.type === "drop") {
        hovers.emit(false);
        drops.emit(p.paths);
      }
    })
    .catch((e) => console.error("drag-drop listener failed", e));

  return {
    kind: "tauri",
    send: (line) => invoke<void>("engine_send", { line }),
    onLine: (cb) => lines.add(cb),
    onExit: (cb) => exits.add(cb),
    onStarted: (cb) => starts.add(cb),
    restartEngine: () => invoke<void>("engine_restart"),
    mediaUrl: (absPath) => convertFileSrc(absPath),
    async pickVideo() {
      const r = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "Video", extensions: [...VIDEO_EXTENSIONS] }],
      });
      return typeof r === "string" ? r : null;
    },
    async pickFolder() {
      const r = await open({ directory: true, multiple: false });
      return typeof r === "string" ? r : null;
    },
    async pickMedia(kind) {
      const r = await open({
        multiple: true,
        directory: false,
        filters: [kind === "music" ? { name: "Music", extensions: [...MUSIC_EXTENSIONS] } : { name: "Media", extensions: [...IMPORT_EXTENSIONS] }],
      });
      return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : typeof r === "string" ? [r] : [];
    },
    showInFolder: (absPath) => revealItemInDir(absPath),
    // The Rust core and the engine both write their logs to <app local data>\\logs (src-tauri/src/main.rs).
    logsFolder: async () => join(await appLocalDataDir(), "logs"),
    onFileDrop: (cb) => drops.add(cb),
    onDragHover: (cb) => hovers.add(cb),
  };
}
