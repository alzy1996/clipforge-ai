/**
 * App state (zustand). No router: `screen` + `jobId` say where we are.
 * Live engine events (job / model / export progress) are folded in by engineSync.ts.
 */
import { create } from "zustand";
import type { EngineState } from "../engine/client";
import type { ExportFileEvent, Format, HelloReply, JobStatus, VodAddReply, WireError } from "../engine/types";
import type { Lang, Msg } from "../i18n/format";

export type Screen = "boot" | "setup" | "home" | "processing" | "review" | "editor" | "export" | "settings" | "reinstall";
export type SettingsSection = "output" | "models" | "updates" | "about";

export interface EngineView {
  state: EngineState;
  responsive: boolean;
  hello: HelloReply | null;
  exitCode: number | null;
  /** The user pressed Restart and the engine is not ready yet. */
  restarting: boolean;
}

export interface Toast {
  id: number;
  tone: "info" | "ok" | "warn" | "error";
  msg: Msg | string;
  /** A small detail on one line (middle ellipsis): a file name, or "code: FFMPEG_FAILED". */
  detail?: Msg | string;
  action?: { label: Msg; run: () => void };
  ms: number;
}

export interface ConfirmRequest {
  title: Msg;
  body?: Msg;
  confirmLabel: Msg;
  cancelLabel?: Msg;
  danger?: boolean;
  checkbox?: Msg;
  onConfirm: (checked: boolean) => void;
}

export interface SheetState {
  path: string;
  phase: "reading" | "ready" | "error";
  reply?: VodAddReply;
  error?: WireError;
}

export interface LiveJob {
  stage?: string;
  stagePct?: number;
  overallPct?: number;
  etaS?: number | null;
  candidates?: number;
  /** Set by job.paused (repeats every 5 s); cleared by the next job.progress. */
  paused?: { key: string; params: Record<string, unknown>; stage?: string | null } | null;
  stageDone: Record<string, number>;
  done?: { clips: number } | null;
  failed?: (WireError & { stage: string | null }) | null;
  cancelling?: boolean;
  /** Local time of the last event for this job. */
  t: number;
}

export interface LiveModel {
  doneBytes: number;
  totalBytes: number;
  pct: number;
  phase: "downloading" | "cancelling" | "done" | "failed" | "paused";
  error?: WireError;
  /** Measured download speed (bytes/s, smoothed over the models.progress events); unset until measured. */
  rateBps?: number;
  /** Time left at that speed, seconds; unset until the speed is measured. */
  etaS?: number;
}

export type ExportRowState = "queued" | "running" | "saved" | "failed";

/** One file of an export (a clip in one format). Rows exist once the user pressed Export. */
export interface ExportRow {
  clipId: string;
  format: Format;
  state: ExportRowState;
  /** 0–100, this file only. */
  pct: number;
  batchId: string;
  file?: ExportFileEvent;
  error?: WireError | null;
}

export interface ActiveBatch {
  state: "queued" | "running" | "cancelling";
  queuePos: number;
  filesDone: number;
  filesTotal: number;
  overallPct: number;
  keys: string[];
}

export interface ExportSession {
  jobId: string;
  rows: Record<string, ExportRow>;
  active: Record<string, ActiveBatch>;
  /** Folder of the last finished batch (export.done.out_dir). */
  outDir: string | null;
  /** A whole-batch failure (e.g. DISK_LOW); cleared by the next Export. */
  error: WireError | null;
  cancelled: boolean;
  /** The engine stopped while this export ran. */
  stopped: boolean;
}

export const rowKey = (clipId: string, format: Format | string) => `${clipId}:${format}`;

interface State {
  lang: Lang;
  screen: Screen;
  jobId: string | null;
  settingsBack: Screen;
  settingsSection: SettingsSection;
  engine: EngineView;
  /** Bumped when the engine is ready again after a stop: screens reload their data. */
  epoch: number;
  booted: boolean;
  toast: Toast | null;
  confirm: ConfirmRequest | null;
  sheet: SheetState | null;
  jobs: Record<string, LiveJob>;
  /** Jobs this app knows are queued or running (resumed after an engine restart). */
  activeJobs: Record<string, true>;
  /** Last known status per job (top bar: Review / Export need a finished scan). */
  jobStatus: Record<string, JobStatus>;
  models: Record<string, LiveModel>;
  exports: Record<string, ExportSession>;
  batchJob: Record<string, string>;
  /** Kept clips of the job open in Review (the top bar's "Export (n)"); null elsewhere. */
  exportCount: number | null;
}

interface Actions {
  setLang(lang: Lang): void;
  go(screen: Screen, jobId?: string | null): void;
  openSettings(section?: SettingsSection): void;
  closeSettings(): void;
  toastShow(t: Omit<Toast, "id" | "ms"> & { ms?: number }): void;
  toastHide(id?: number): void;
  ask(c: ConfirmRequest): void;
  closeConfirm(): void;
  setSheet(s: SheetState | null): void;
  patchJob(jobId: string, patch: Partial<LiveJob> | ((j: LiveJob) => Partial<LiveJob>)): void;
  resetJob(jobId: string): void;
  markActive(jobId: string, on: boolean): void;
  setJobStatus(jobId: string, status: JobStatus): void;
  patchModel(name: string, patch: Partial<LiveModel> | null): void;
  patchExport(jobId: string, patch: Partial<ExportSession> | ((s: ExportSession) => Partial<ExportSession>)): void;
  linkBatch(batchId: string, jobId: string): void;
  setExportCount(n: number | null): void;
}

const LANG_KEY = "clipforge.lang";

export function cachedLang(): Lang | null {
  try {
    const v = window.localStorage.getItem(LANG_KEY);
    return v === "ar" || v === "en" ? v : null;
  } catch {
    return null;
  }
}

function rememberLang(lang: Lang): void {
  try {
    window.localStorage.setItem(LANG_KEY, lang);
  } catch {
    /* private window or blocked storage: the engine setting still holds it */
  }
}

let toastSeq = 0;

export function emptyExport(jobId: string): ExportSession {
  return { jobId, rows: {}, active: {}, outDir: null, error: null, cancelled: false, stopped: false };
}

const emptyJob = (): LiveJob => ({ stageDone: {}, t: 0 });

export const useApp = create<State & Actions>()((set) => ({
  lang: "en",
  screen: "boot",
  jobId: null,
  settingsBack: "home",
  settingsSection: "output",
  engine: { state: "starting", responsive: true, hello: null, exitCode: null, restarting: false },
  epoch: 0,
  booted: false,
  toast: null,
  confirm: null,
  sheet: null,
  jobs: {},
  activeJobs: {},
  jobStatus: {},
  models: {},
  exports: {},
  batchJob: {},
  exportCount: null,

  setLang(lang) {
    rememberLang(lang);
    set({ lang });
  },
  go(screen, jobId) {
    set((s) => ({ screen, jobId: jobId === undefined ? s.jobId : jobId }));
  },
  openSettings(section) {
    set((s) => ({
      screen: "settings",
      settingsBack: s.screen === "settings" ? s.settingsBack : s.screen,
      settingsSection: section ?? s.settingsSection,
    }));
  },
  closeSettings() {
    set((s) => ({ screen: s.settingsBack === "settings" ? "home" : s.settingsBack }));
  },
  toastShow(t) {
    const ms = t.ms ?? (t.action ? 5000 : 4000);
    set({ toast: { ...t, id: ++toastSeq, ms } });
  },
  toastHide(id) {
    set((s) => (id === undefined || s.toast?.id === id ? { toast: null } : {}));
  },
  ask(c) {
    set({ confirm: c });
  },
  closeConfirm() {
    set({ confirm: null });
  },
  setSheet(sheet) {
    set({ sheet });
  },
  patchJob(jobId, patch) {
    set((s) => {
      const prev: LiveJob = s.jobs[jobId] ?? emptyJob();
      const p = typeof patch === "function" ? patch(prev) : patch;
      return { jobs: { ...s.jobs, [jobId]: { ...prev, ...p, t: Date.now() } } };
    });
  },
  resetJob(jobId) {
    set((s) => ({ jobs: { ...s.jobs, [jobId]: { ...emptyJob(), t: Date.now() } } }));
  },
  markActive(jobId, on) {
    set((s) => {
      if (!!s.activeJobs[jobId] === on) return {};
      const next = { ...s.activeJobs };
      if (on) next[jobId] = true;
      else delete next[jobId];
      return { activeJobs: next };
    });
  },
  setJobStatus(jobId, status) {
    set((s) => (s.jobStatus[jobId] === status ? {} : { jobStatus: { ...s.jobStatus, [jobId]: status } }));
  },
  patchModel(name, patch) {
    set((s) => {
      if (patch === null) {
        if (!(name in s.models)) return {};
        const next = { ...s.models };
        delete next[name];
        return { models: next };
      }
      const prev: LiveModel = s.models[name] ?? { doneBytes: 0, totalBytes: 0, pct: 0, phase: "downloading" };
      return { models: { ...s.models, [name]: { ...prev, ...patch } } };
    });
  },
  patchExport(jobId, patch) {
    set((s) => {
      const prev = s.exports[jobId] ?? emptyExport(jobId);
      const p = typeof patch === "function" ? patch(prev) : patch;
      return { exports: { ...s.exports, [jobId]: { ...prev, ...p } } };
    });
  },
  linkBatch(batchId, jobId) {
    set((s) => ({ batchJob: { ...s.batchJob, [batchId]: jobId } }));
  },
  setExportCount(n) {
    set((s) => (s.exportCount === n ? {} : { exportCount: n }));
  },
}));
