/**
 * The update UI's state and actions (Settings > Updates, the top-bar button), over updater.ts.
 *
 * - `checkForUpdates()`: the Check button. `autoCheck()` is the same check run once per app start,
 *   about 5 s after the app has booted (`scheduleAutoCheck`); it is silent: an error or no network
 *   leaves the state idle. An update it finds shows as the small top-bar button, which never moves
 *   anything on the screen.
 * - `installUpdate()`: Install update <v>. Refused while a scan, an export or an AI-model download
 *   runs (installing stops the engine). Downloads with the engine running, then LOOKS AGAIN: if
 *   work started during the download (or the editor is open), the update waits as "downloaded"
 *   and installs only on a later click of Restart and install (`restartAndInstall`) when nothing
 *   runs. Running work is never stopped by an update.
 * - `retryUpdate()`: Try again. After a failed download / install it checks and installs in one
 *   click; after a failed check it checks.
 *
 * With updates off (the browser demo, tests, builds CI did not sign) every action is a no-op.
 */
import { getVersion } from "@tauri-apps/api/app";
import { isTauri } from "@tauri-apps/api/core";
import { create } from "zustand";
import { useApp } from "../state/store";
import * as updater from "./updater";
import { IDLE, reduceUpdate, type UpdateState } from "./updater";
import { busyReason, type BusyReason, type UpdatesUiState } from "./view";
import { isBusy as isMontageBusy, useMontage } from "../editor/export/exportStore";

export type { UpdatesUiState } from "./view";

/** The three calls the UI makes into updater.ts (a dev/demo build may put a fake in their place). */
export interface UpdatesDriver {
  checkForUpdate(): Promise<UpdateState>;
  downloadUpdate(onProgress: (pct: number | null) => void): Promise<UpdateState>;
  installDownloaded(): Promise<UpdateState>;
}

let fake: UpdatesDriver | null = null;

/** Dev and demo builds only (dev.ts): a fake updater behind the forced states. null: the real one. */
export function setUpdatesDriver(d: UpdatesDriver | null): void {
  fake = d;
}

const driver = (): UpdatesDriver => fake ?? updater;

/** The state at app start. */
export function initialUpdatesUi(): UpdatesUiState {
  return {
    enabled: updater.updatesEnabled(),
    state: IDLE,
    failedAt: null,
    target: null,
    version: null,
    autoChecked: false,
  };
}

export const useUpdates = create<UpdatesUiState>()(() => initialUpdatesUi());

const S = useUpdates;

/** updater.ts never throws; a dev fake might. */
async function safely(run: () => Promise<UpdateState>): Promise<UpdateState> {
  try {
    return await run();
  } catch {
    return { status: "error", kind: "other" };
  }
}

/** Returning the same state object (not {}) tells zustand nothing changed: no re-render. */
const step = (u: UpdatesUiState, next: UpdateState): UpdatesUiState => (next === u.state ? u : { ...u, state: next });

/** What runs right now, read from the app store at the moment of the call (no engine call). */
const busyNow = (): BusyReason =>
  busyReason(useApp.getState()) ?? (isMontageBusy(useMontage.getState().phase) ? "export" : null);

/**
 * After the download: wait instead of installing when work runs, or when the editor is open (its
 * last changes may not be saved yet). Settings, where Restart and install is clicked, is never the
 * editor, so there only `busyNow` counts.
 */
function mustWait(): boolean {
  return busyNow() !== null || useApp.getState().screen === "editor";
}

/** How long after the app has booted the automatic check runs. */
export const AUTO_CHECK_DELAY_MS = 5000;

/**
 * Ask the update server once. "auto": the automatic check (silent on any error). A second call
 * while one runs, downloads, waits to install or installs does nothing.
 */
export async function checkForUpdates(origin: "user" | "auto" = "user"): Promise<void> {
  const s = S.getState();
  if (!s.enabled) return;
  const next = reduceUpdate(s.state, { type: "check" });
  if (next === s.state) return;
  S.setState({ state: next, failedAt: null });
  const r = await safely(() => driver().checkForUpdate());
  const cur = S.getState().state;
  if (cur.status !== "checking") return;
  if (r.status === "available") {
    S.setState({ state: reduceUpdate(cur, { type: "checked", update: { version: r.version, notes: r.notes } }), target: r.version });
  } else if (r.status === "upToDate") {
    S.setState({ state: reduceUpdate(cur, { type: "checked", update: null }) });
  } else if (r.status === "error" && origin === "user") {
    S.setState({ state: reduceUpdate(cur, { type: "fail", kind: r.kind }), failedAt: "check" });
  } else {
    S.setState({ state: IDLE }); // the automatic check's error, or updates turned out to be off
  }
}

/** The automatic check, once per app start; skipped when the user already checked. */
export async function autoCheck(): Promise<void> {
  const s = S.getState();
  if (!s.enabled || s.autoChecked) return;
  S.setState({ autoChecked: true });
  if (s.state.status !== "idle") return;
  await checkForUpdates("auto");
}

/** The app calls this once it has booted: the automatic check after `delayMs`. Returns the cleanup. */
export function scheduleAutoCheck(delayMs = AUTO_CHECK_DELAY_MS): () => void {
  const s = S.getState();
  if (!s.enabled || s.autoChecked) return () => undefined;
  const timer = setTimeout(() => void autoCheck(), delayMs);
  return () => clearTimeout(timer);
}

/**
 * Install update <v>: download it (the engine keeps working), then stop the engine and install,
 * unless work started meanwhile: then it waits as "downloaded" (see the file comment). With a
 * downloaded update it is the same as `restartAndInstall`. Refused while anything runs.
 * On Windows the app ends during the install and the installer starts the new version.
 */
export async function installUpdate(): Promise<void> {
  const s = S.getState();
  if (!s.enabled) return;
  if (s.state.status === "downloaded") return restartAndInstall();
  if (s.state.status !== "available" || busyNow() !== null) return;
  S.setState((u) => step(u, reduceUpdate(u.state, { type: "progress", pct: 0 })));
  const r = await safely(() => driver().downloadUpdate((pct) => S.setState((u) => step(u, reduceUpdate(u.state, { type: "progress", pct })))));
  if (r.status === "error") {
    S.setState((u) => ({ state: reduceUpdate(u.state, { type: "fail", kind: r.kind }), failedAt: "install" }));
    return;
  }
  if (r.status !== "downloaded") {
    S.setState({ state: IDLE }); // nothing was downloaded after all: Check finds it again
    return;
  }
  S.setState((u) => step(u, reduceUpdate(u.state, { type: "downloaded" })));
  // A scan, an export or a model download may have started during the download: never stop it.
  if (mustWait()) return;
  await restartAndInstall();
}

/** Restart and install: stop the engine and install the downloaded update. Refused while anything runs. */
export async function restartAndInstall(): Promise<void> {
  const s = S.getState();
  if (!s.enabled || s.state.status !== "downloaded" || busyNow() !== null) return;
  S.setState((u) => step(u, reduceUpdate(u.state, { type: "install" })));
  const r = await safely(() => driver().installDownloaded());
  S.setState((u) => {
    if (r.status === "error") return { state: reduceUpdate(u.state, { type: "fail", kind: r.kind }), failedAt: "install" };
    // installing: stays until the app ends; idle: nothing was downloaded after all.
    return r.status === "installing" ? u : { ...u, state: IDLE };
  });
}

/**
 * Try again. After a failed check: check. After a failed download or install: check, and install
 * what it finds in the same click (one click, as the first Install was).
 */
export async function retryUpdate(): Promise<void> {
  const again = S.getState().failedAt === "install";
  await checkForUpdates("user");
  if (again && S.getState().state.status === "available") await installUpdate();
}

/** The running app's version: Tauri's (tauri.conf.json), else package.json's (the browser demo). */
export async function loadVersion(): Promise<void> {
  if (S.getState().version) return;
  let version = __APP_VERSION__;
  try {
    if (isTauri()) version = await getVersion();
  } catch {
    /* keep package.json's version: CI writes the same number into both */
  }
  S.setState({ version });
}
