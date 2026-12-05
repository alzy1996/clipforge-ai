/**
 * In-app updates (docs/04 §8): the UI's whole view of tauri-plugin-updater.
 *
 * - A pure state machine (`reduceUpdate`): idle → checking → upToDate | available → downloading →
 *   downloaded → installing, or error {kind: "offline" | "other"} from any working step.
 * - `checkForUpdate()` asks the endpoint in tauri.conf.json (GitHub's latest release, latest.json)
 *   and remembers the update it found; `downloadUpdate(onProgress)` downloads it (the plugin keeps
 *   the bytes); `installDownloaded()` stops the engine, then installs it. The two are separate so
 *   the caller (store.ts) can look again for running work between them: a scan, an export or a
 *   model download started during the download is never stopped by the install.
 * - Everything is a no-op (state "idle", nothing called) unless this is the Tauri app AND the build
 *   was made with VITE_UPDATER=1 (windows-build.yml sets it only when it signed the build). The
 *   browser demo, the tests and unsigned builds never touch the plugins. Importing this file never
 *   throws: the plugin modules only call into Tauri when a function runs.
 *
 * The plugin, not this file, decides what may be installed: only an installer whose signature
 * matches plugins.updater.pubkey and whose signed version is the announced one. Anything else is
 * refused and shows here as error {kind: "other"}.
 */
import { isTauri } from "@tauri-apps/api/core";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { engine } from "../engine";
import type { ClientSnapshot } from "../engine/client";

/** Where the update flow is. `pct` is 0–100, or null while the size is unknown. */
export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "upToDate" }
  | { status: "available"; version: string; notes: string }
  | { status: "downloading"; pct: number | null }
  /** Downloaded and verified; waits for a click (or for nothing to run) to stop the engine and install. */
  | { status: "downloaded" }
  | { status: "installing" }
  | { status: "error"; kind: UpdateErrorKind };

/** offline: the update server could not be reached. other: anything else (a refused signature too). */
export type UpdateErrorKind = "offline" | "other";

/** What happened; `reduceUpdate` turns it into the next state. */
export type UpdateEvent =
  | { type: "check" }
  | { type: "checked"; update: { version: string; notes: string } | null }
  | { type: "progress"; pct: number | null }
  | { type: "downloaded" }
  | { type: "install" }
  | { type: "fail"; kind: UpdateErrorKind }
  | { type: "reset" };

/** The state before anything ran (and the only state when updates are off). */
export const IDLE: UpdateState = { status: "idle" };

/**
 * The state machine, pure: an event that does not fit the current state leaves it unchanged
 * (a second Check while one runs, progress after an error, ...).
 */
export function reduceUpdate(s: UpdateState, e: UpdateEvent): UpdateState {
  switch (e.type) {
    case "check":
      // Never while a download, a finished download or an install is in hand (a check would drop it).
      return s.status === "checking" || s.status === "downloading" || s.status === "downloaded" || s.status === "installing"
        ? s
        : { status: "checking" };
    case "checked":
      if (s.status !== "checking") return s;
      return e.update ? { status: "available", version: e.update.version, notes: e.update.notes } : { status: "upToDate" };
    case "progress":
      if (s.status !== "available" && s.status !== "downloading") return s;
      {
        const pct = e.pct === null ? null : clampPct(e.pct);
        // The same whole percent again: the same object, so nothing re-renders.
        return s.status === "downloading" && s.pct === pct ? s : { status: "downloading", pct };
      }
    case "downloaded":
      return s.status === "available" || s.status === "downloading" ? { status: "downloaded" } : s;
    case "install":
      return s.status === "downloaded" ? { status: "installing" } : s;
    case "fail":
      return s.status === "checking" ||
        s.status === "available" ||
        s.status === "downloading" ||
        s.status === "downloaded" ||
        s.status === "installing"
        ? { status: "error", kind: e.kind }
        : s;
    case "reset":
      return s.status === "downloading" || s.status === "installing" ? s : IDLE;
  }
}

function clampPct(p: number): number {
  return Number.isFinite(p) ? Math.max(0, Math.min(100, Math.floor(p))) : 0;
}

/** True only in the Tauri app built with VITE_UPDATER=1. Everything below is a no-op otherwise. */
export function updatesEnabled(): boolean {
  if (import.meta.env.VITE_UPDATER !== "1") return false;
  try {
    return isTauri();
  } catch {
    return false;
  }
}

// The plugin's errors arrive as text (tauri-plugin-updater 2.14.1 error.rs). A request that never
// reached the server (no network, DNS, refused, timed out, cut off) is "offline".
const OFFLINE = /error sending request|dns error|failed to lookup|tcp connect|connection (?:refused|reset|closed|aborted)|connect error|timed out|network is unreachable|no route to host|request or response body error|error decoding response body|offline/i;
// Every endpoint answered, but not with a release (e.g. 404 before the first GO LIVE: no published
// release has a latest.json yet). Nothing is published that is newer, so that is "up to date".
const NO_RELEASE = /could not fetch a valid release JSON/i;

/** offline or other, from whatever the plugin threw. */
export function classifyUpdateError(e: unknown): UpdateErrorKind {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  const text = e instanceof Error ? e.message : String(e);
  return OFFLINE.test(text) ? "offline" : "other";
}

let pending: Update | null = null;
/** `pending` has been downloaded (and its signature verified by the plugin). */
let downloaded = false;

/**
 * Ask the update server once. Resolves to upToDate, available {version, notes} or error; to idle
 * when updates are off. The update found is kept for `downloadUpdate`. Never throws.
 */
export async function checkForUpdate(): Promise<UpdateState> {
  if (!updatesEnabled()) return IDLE;
  const previous = pending;
  pending = null;
  downloaded = false;
  if (previous) await previous.close().catch(() => undefined);
  try {
    const update = await check();
    if (!update) return { status: "upToDate" };
    pending = update;
    return { status: "available", version: update.version, notes: update.body ?? "" };
  } catch (e) {
    console.warn("update check failed", e);
    if (NO_RELEASE.test(e instanceof Error ? e.message : String(e))) return { status: "upToDate" };
    return { status: "error", kind: classifyUpdateError(e) };
  }
}

/** The engine operations the install step needs (EngineClient has them). */
export interface EngineForUpdate {
  readonly state: ClientSnapshot["state"];
  call(cmd: "shutdown", args: Record<string, never>): Promise<unknown>;
  onState(cb: (s: ClientSnapshot) => void): () => void;
  restart(): Promise<void>;
}

/** How long the engine gets to stop by itself before the install goes ahead anyway. */
export const ENGINE_STOP_TIMEOUT_MS = 8000;

/**
 * Stop the engine cleanly before the installer runs, and wait until it has exited.
 *
 * Why: on Windows, Update.install() starts the NSIS installer and the plugin ends the app with
 * std::process::exit(0), so the app's normal exit path (RunEvent::Exit → engine shutdown) never
 * runs. The installer then overwrites <install dir>\engine\ (python.exe, its DLLs, ffmpeg), which
 * Windows will not let it do while the engine or an ffmpeg it started still runs. The engine's own
 * `shutdown` command finishes its writes, marks a running job "interrupted" (it can be resumed
 * after the update), stops its children and exits 0, which the shell treats as "stopped on
 * purpose" (no restart). If it does not exit within `timeoutMs`, the install goes ahead anyway:
 * the engine's Job Object (KILL_ON_JOB_CLOSE, src-tauri/src/winjob.rs) kills it and every ffmpeg
 * when the app process ends. That is the backstop, not the plan.
 */
export async function stopEngineForUpdate(client: EngineForUpdate, timeoutMs = ENGINE_STOP_TIMEOUT_MS): Promise<void> {
  // A function, not a narrowed property: the state changes while this awaits.
  const isStopped = () => client.state === "stopped";
  if (isStopped()) return;
  let off: () => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<void>((resolve) => {
    off = client.onState((s) => {
      if (s.state === "stopped") resolve();
    });
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    // Mismatch or a dead pipe: the call fails at once; waiting below still covers a stopping engine.
    await client.call("shutdown", {}).catch(() => undefined);
    if (!isStopped()) await stopped;
  } finally {
    off();
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Download the update `checkForUpdate` found; the engine keeps running (it can take minutes).
 * `onProgress` gets 0 first, then each whole percent once (null while the size is unknown).
 * The plugin checks the signature (plugins.updater.pubkey, and the signed version) as part of the
 * download, so a refused file ends here as error {kind: "other"}. Resolves to downloaded or error;
 * to idle when updates are off or nothing was found. Never throws.
 */
export async function downloadUpdate(onProgress: (pct: number | null) => void): Promise<UpdateState> {
  if (!updatesEnabled() || !pending) return IDLE;
  const update = pending;
  let total: number | null = null;
  let got = 0;
  let lastPct: number | null | undefined;
  const report = (pct: number | null) => {
    if (pct === lastPct) return; // one call per whole percent, not per network chunk
    lastPct = pct;
    onProgress(pct);
  };
  try {
    report(0);
    await update.download((ev: DownloadEvent) => {
      if (ev.event === "Started") {
        total = ev.data.contentLength && ev.data.contentLength > 0 ? ev.data.contentLength : null;
        report(total === null ? null : 0);
      } else if (ev.event === "Progress") {
        got += ev.data.chunkLength;
        report(total === null ? null : clampPct((got / total) * 100));
      } else {
        report(100);
      }
    });
  } catch (e) {
    console.warn("update download failed", e);
    return { status: "error", kind: classifyUpdateError(e) };
  }
  if (pending !== update) return IDLE; // a new check replaced it meanwhile
  downloaded = true;
  return { status: "downloaded" };
}

/** What `installDownloaded` does around the install; the defaults use the app's engine. */
export interface InstallHooks {
  /** Stop the engine before the installer replaces its files. Default: stopEngineForUpdate. */
  stopEngine?: () => Promise<void>;
  /** The install did not happen: bring the engine back. Default: client.restart(). */
  restartEngine?: () => Promise<void>;
}

/**
 * Stop the engine, then install the downloaded update. The caller has made sure that nothing is
 * running (store.ts); this does not look again.
 *
 * - Windows: the plugin starts the installer (passive: a progress bar, no questions; it starts
 *   ClipForge again when it is done) and ends this app, so on success the promise never settles.
 * - Elsewhere (never shipped: updates are on only in the signed Windows build) it resolves to
 *   installing and the new version runs from the next start.
 * - Failure: resolves to error, and the engine is started again.
 * Resolves to idle when updates are off or nothing was downloaded. Never throws.
 *
 * The AI models live in the data folder (%LOCALAPPDATA%\com.tendigital.clipforge), which the
 * update installer does not touch, so they are not downloaded again.
 */
export async function installDownloaded(hooks: InstallHooks = {}): Promise<UpdateState> {
  if (!updatesEnabled() || !pending || !downloaded) return IDLE;
  const update = pending;
  const stopEngine = hooks.stopEngine ?? (() => stopEngineForUpdate(engine().client));
  const restartEngine = hooks.restartEngine ?? (() => engine().client.restart());
  let engineStopped = false;
  try {
    await stopEngine();
    engineStopped = true;
    await update.install(); // Windows: the app ends inside this call
    pending = null;
    downloaded = false;
    return { status: "installing" };
  } catch (e) {
    console.warn("update install failed", e);
    if (engineStopped) await restartEngine().catch((err) => console.warn("engine restart failed", err));
    return { status: "error", kind: classifyUpdateError(e) };
  }
}

/** Tests only: forget the remembered update. */
export function _resetForTests(): void {
  pending = null;
  downloaded = false;
}
