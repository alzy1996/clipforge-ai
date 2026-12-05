/**
 * What the update UI shows, as plain data (no React): the Settings "Updates" section
 * (`settingsView`) and the small update button in the top bar (`topBarView`). The components in
 * UpdatesUi.tsx only draw these, so every state is tested here and in ui.test.ts without a browser.
 */
import { fmtPct, type Msg } from "../i18n/format";
import type { UpdateState } from "./updater";

/** Why the update waits: a scan, an export or an AI-model download is running (installing stops the engine). */
export type BusyReason = "scan" | "export" | "models" | null;

/** The parts of the app store `busyReason` reads (state/store.ts). */
export interface JobsSnapshot {
  activeJobs: Record<string, true>;
  jobStatus: Record<string, string>;
  exports: Record<string, { active: Record<string, unknown> }>;
  models: Record<string, { phase: string }>;
}

/**
 * "scan" while a scan is queued or running, "export" while an export batch is, "models" while an
 * AI model downloads (or is being cancelled), else null. Read from the store only: no engine call.
 * A store selector (stable: a string or null).
 */
export function busyReason(s: JobsSnapshot): BusyReason {
  if (Object.keys(s.activeJobs).length > 0) return "scan";
  for (const status of Object.values(s.jobStatus)) if (status === "running" || status === "queued") return "scan";
  for (const e of Object.values(s.exports)) if (Object.keys(e.active).length > 0) return "export";
  for (const m of Object.values(s.models)) if (m.phase === "downloading" || m.phase === "cancelling") return "models";
  return null;
}

/** The update UI's own state (store.ts). */
export interface UpdatesUiState {
  /** Updates work in this build (Tauri + VITE_UPDATER=1), or a dev/demo hook forced them on. */
  enabled: boolean;
  state: UpdateState;
  /** Which step the error came from: the check, or the download / install. */
  failedAt: "check" | "install" | null;
  /** The version found by the last check (the state forgets it once the download starts). */
  target: string | null;
  /** The running app's version; null until loaded. */
  version: string | null;
  /** The automatic check ran (once per app start). */
  autoChecked: boolean;
}

/** Icon and colour of the status line. */
export type LineKind =
  | "off"
  | "idle"
  | "checking"
  | "upToDate"
  | "available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "offline"
  | "error";

export interface UpdateButton {
  /** check: Check for updates. retry: Try again. install: Install update <v>. restart: Restart and install. */
  kind: "check" | "retry" | "install" | "restart";
  label: Msg;
  /** Only Install and Restart and install are primary; Check and Try again are secondary. */
  primary: boolean;
  /**
   * Shown dimmed and does nothing, but keeps keyboard focus (aria-disabled, not the disabled
   * attribute): the same button turns into the next step, and focus stays on it.
   */
  disabled: boolean;
}

export interface SettingsView {
  kind: LineKind;
  line: Msg;
  /** A quiet second line: what happens next, or what to do when it keeps failing. */
  hint: Msg | null;
  /** The one button. Present in every state except "off", so keyboard focus is never lost. */
  button: UpdateButton | null;
  /** Why the button waits ("Waits for the scan to finish"). */
  reason: Msg | null;
  /** Download progress 0–100 for the bar; null: no bar (also while the size is unknown). */
  bar: number | null;
  /** "Checks github.com … Your videos never leave your PC." (only when updates are on). */
  privacy: boolean;
  /** Show the permanent installer address (SETUP_URL): updates are off, or an install failed. */
  setupUrl: boolean;
}

/** The small button in the top bar (opens Settings > Updates), or nothing. */
export interface TopBarView {
  kind: LineKind;
  label: Msg;
  tone: "default" | "error";
}

const BUSY_KEYS = { scan: "updates.busy.scan", export: "updates.busy.export", models: "updates.busy.models" } as const;
const busyMsg = (busy: BusyReason): Msg | null => (busy ? { key: BUSY_KEYS[busy] } : null);

/** The status line for a state. */
function line(u: UpdatesUiState): { kind: LineKind; line: Msg; bar: number | null } {
  const s = u.state;
  const version = u.target ?? "";
  if (!u.enabled) return { kind: "off", line: { key: "updates.off" }, bar: null };
  switch (s.status) {
    case "idle":
      return { kind: "idle", line: { key: "updates.idle" }, bar: null };
    case "checking":
      return { kind: "checking", line: { key: "updates.checking" }, bar: null };
    case "upToDate":
      return { kind: "upToDate", line: { key: "updates.upToDate" }, bar: null };
    case "available":
      return { kind: "available", line: { key: "updates.available", params: { version: s.version } }, bar: null };
    case "downloading":
      return s.pct === null
        ? { kind: "downloading", line: { key: "updates.downloadingNoSize", params: { version } }, bar: null }
        : { kind: "downloading", line: { key: "updates.downloading", params: { version, pct: fmtPct(s.pct) } }, bar: s.pct };
    case "downloaded":
      return { kind: "downloaded", line: { key: "updates.downloaded", params: { version } }, bar: null };
    case "installing":
      return { kind: "installing", line: { key: "updates.installing" }, bar: null };
    case "error": {
      const install = u.failedAt === "install";
      const key =
        s.kind === "offline"
          ? install
            ? "updates.err.downloadOffline"
            : "updates.err.checkOffline"
          : install
            ? "updates.err.install"
            : "updates.err.check";
      return { kind: s.kind === "offline" ? "offline" : "error", line: { key }, bar: null };
    }
  }
}

/** Settings > Updates: version, one status line, one button, the progress bar. */
export function settingsView(u: UpdatesUiState, busy: BusyReason): SettingsView {
  const l = line(u);
  const version = u.target ?? "";
  const check = (waiting: boolean): UpdateButton => ({ kind: "check", label: { key: "action.checkUpdates" }, primary: false, disabled: waiting });
  const install = (waiting: boolean): UpdateButton => ({
    kind: "install",
    label: { key: "action.installUpdate", params: { version } },
    primary: true,
    disabled: waiting,
  });
  const restart = (waiting: boolean): UpdateButton => ({ kind: "restart", label: { key: "action.restartInstall" }, primary: true, disabled: waiting });
  const view: SettingsView = { kind: l.kind, line: l.line, hint: null, button: null, reason: null, bar: l.bar, privacy: u.enabled, setupUrl: false };
  switch (l.kind) {
    case "off":
      return { ...view, setupUrl: true };
    case "idle":
    case "upToDate":
      return { ...view, button: check(false) };
    case "checking":
      // The status line has the spinner; the button only waits (one spinner on screen).
      return { ...view, button: check(true) };
    case "available":
      return { ...view, button: install(busy !== null), reason: busyMsg(busy) };
    case "downloading":
      // Cannot be stopped; the button waits so focus stays where it was.
      return { ...view, button: install(true), hint: { key: "updates.restartHint" } };
    case "downloaded":
      return { ...view, button: restart(busy !== null), reason: busyMsg(busy) };
    case "installing":
      return { ...view, button: restart(true) };
    case "offline":
    case "error": {
      const retry: UpdateButton = { kind: "retry", label: { key: "action.tryAgain" }, primary: false, disabled: false };
      return u.failedAt === "install"
        ? { ...view, button: retry, hint: { key: "updates.reinstallHint" }, setupUrl: true }
        : { ...view, button: retry };
    }
  }
}

/**
 * The top-bar button: shown while there is an update to act on or to follow (available,
 * downloading, downloaded, installing, or a failed download / install), on every screen with the
 * global top bar. It never moves anything else: it sits in the top bar's empty middle part.
 * Nothing shows for idle, checking, up to date or a failed check (Settings says those).
 */
export function topBarView(u: UpdatesUiState): TopBarView | null {
  if (!u.enabled) return null;
  const s = u.state;
  switch (s.status) {
    case "available":
      return { kind: "available", label: { key: "updates.top.available" }, tone: "default" };
    case "downloading":
      return s.pct === null
        ? { kind: "downloading", label: { key: "updates.top.downloadingNoSize" }, tone: "default" }
        : { kind: "downloading", label: { key: "updates.top.downloading", params: { pct: fmtPct(s.pct) } }, tone: "default" };
    case "downloaded":
      return { kind: "downloaded", label: { key: "updates.top.ready" }, tone: "default" };
    case "installing":
      return { kind: "installing", label: { key: "updates.top.installing" }, tone: "default" };
    case "error":
      return u.failedAt === "install" ? { kind: s.kind === "offline" ? "offline" : "error", label: { key: "updates.top.failed" }, tone: "error" } : null;
    default:
      return null;
  }
}
