/**
 * The montage export's state (docs/05 §8.8 "App side"): one export at a time, app-wide, so the chip
 * on the Export button keeps its percentage while Sam edits on, and the card reopens on a click.
 *
 * Phases: idle → preparing (sprites: "Preparing the text… 42 %") → staging (export.stage / put) →
 * queued | running (the engine's export.timeline.* events) → done | failed | cancelled.
 *
 * The engine's events are wired by {@link watchMontage} (once, on the first export): they carry the
 * batch id, so T2's per-clip export rows (state/engineSync.ts) never see them, and these never see T2's.
 */
import { create } from "zustand";
import type { EngineClient } from "../../engine/client";
import type { Format, TimelineExportStage, TimelineFileEvent, WireError } from "../../engine/types";

export type MontagePhase = "idle" | "preparing" | "staging" | "queued" | "running" | "done" | "failed" | "cancelled";

export interface MontageState {
  /** The card is showing (the chip stays while an export runs, card closed or not). */
  open: boolean;
  phase: MontagePhase;
  jobId: string | null;
  batchId: string | null;
  formats: Format[];
  outDir: string | null;
  /** Preparing: sprites drawn and bytes sent, 0 … 100. */
  prepPct: number;
  /** The engine's step and the format it is on (null while the shared sound is mixed). */
  stage: TimelineExportStage | null;
  format: Format | null;
  filePct: number;
  /** T6: each format's own progress, 0 … 100 (the card's per-format rows); a finished format is 100. */
  formatPct: Partial<Record<Format, number>>;
  /** T6: the chunk under way and how many (a long montage renders in parts); null when in one part. */
  chunk: number | null;
  chunks: number | null;
  /** The whole batch, 0 … 100 (the chip's number). */
  overallPct: number;
  files: TimelineFileEvent[];
  error: WireError | null;
  /** The fake engine runs (browser demo): the done card says no file was made. */
  demo: boolean;
  /** Heartbeats in a row that did not name the running batch (engine lost it: see watchMontage). */
  missedBeats: number;
  /** Cancel pressed while preparing (the app side stops before it stages anything more). */
  abort: AbortController | null;
}

export interface MontageActions {
  setOpen(open: boolean): void;
  patch(p: Partial<MontageState>): void;
  /** Back to idle (closing a finished card). Refused while an export is under way. */
  reset(): void;
}

const IDLE: MontageState = {
  open: false,
  phase: "idle",
  jobId: null,
  batchId: null,
  formats: [],
  outDir: null,
  prepPct: 0,
  stage: null,
  format: null,
  filePct: 0,
  formatPct: {},
  chunk: null,
  chunks: null,
  overallPct: 0,
  files: [],
  error: null,
  demo: false,
  missedBeats: 0,
  abort: null,
};

export const useMontage = create<MontageState & MontageActions>()((set, get) => ({
  ...IDLE,
  setOpen: (open) => set({ open }),
  patch: (p) => set(p),
  reset: () => {
    if (isBusy(get().phase)) return;
    set({ ...IDLE });
  },
}));

/** An export is under way (the chip shows; a second Start is refused). */
export function isBusy(phase: MontagePhase): boolean {
  return phase === "preparing" || phase === "staging" || phase === "queued" || phase === "running";
}

/** The chip's percentage: preparing counts as the first 5 %, then the engine's own overall_pct. */
export function chipPct(s: Pick<MontageState, "phase" | "prepPct" | "overallPct">): number {
  if (s.phase === "preparing" || s.phase === "staging") return Math.round(s.prepPct * 0.05);
  if (s.phase === "queued") return 5;
  return Math.max(5, Math.round(5 + s.overallPct * 0.95));
}

/** Two heartbeats in a row (≈ 10 s) without the running batch and no end event: it is gone. */
export const MISSED_BEATS_LIMIT = 2;

let watched: EngineClient | null = null;

/**
 * Subscribes the store to the engine's montage events (idempotent per client). Called by the
 * export flow before its first command, so no event of its batch can be missed.
 */
export function watchMontage(client: EngineClient): void {
  if (watched === client) return;
  watched = client;
  const st = useMontage.getState;
  const mine = (id: string) => st().batchId === id;
  client.on("export.timeline.progress", (e) => {
    if (!mine(e.batch_id)) return;
    const many = e.format && e.stage === "video" && (e.chunks ?? 0) > 1;
    st().patch({
      phase: "running",
      stage: e.stage,
      format: e.format,
      filePct: e.file_pct,
      formatPct: e.format ? { ...st().formatPct, [e.format]: Math.max(st().formatPct[e.format] ?? 0, e.stage === "video" ? e.file_pct : 0) } : st().formatPct,
      chunk: many ? (e.chunk ?? null) : null,
      chunks: many ? (e.chunks ?? null) : null,
      overallPct: Math.max(st().overallPct, e.overall_pct),
      missedBeats: 0,
    });
  });
  client.on("export.timeline.file", (e) => {
    if (!mine(e.batch_id)) return;
    st().patch({ files: [...st().files.filter((f) => f.format !== e.format), e], formatPct: { ...st().formatPct, [e.format]: 100 } });
  });
  client.on("export.timeline.done", (e) => {
    if (!mine(e.batch_id)) return;
    const failed = st().files.find((f) => f.error);
    st().patch({
      phase: e.files_failed > 0 ? "failed" : "done",
      overallPct: 100,
      outDir: e.out_dir || st().outDir,
      error: e.files_failed > 0 ? (failed?.error ?? null) : null,
      open: true,
    });
  });
  client.on("export.timeline.failed", (e) => {
    if (!mine(e.batch_id)) return;
    const { code, key, params } = e;
    st().patch({ phase: code === "CANCELLED" ? "cancelled" : "failed", error: { code, key, params: params ?? {} }, open: true });
  });
  // Heartbeat guard: the engine names its heavy-lane batch every 5 s. A running montage that two
  // beats in a row do not name (and that sent no end event) was lost: say so, never spin forever.
  client.on("engine.heartbeat", (e) => {
    const s = st();
    if (s.phase !== "running" || !s.batchId) return;
    if (e.batch_id === s.batchId) {
      if (s.missedBeats) s.patch({ missedBeats: 0 });
      return;
    }
    const missed = s.missedBeats + 1;
    if (missed < MISSED_BEATS_LIMIT) s.patch({ missedBeats: missed });
    else s.patch({ missedBeats: missed, ...interrupted() });
  });
}

/** The state of an export the engine stopped under (engine restart, a lost batch). */
export function interrupted(): Partial<MontageState> {
  return {
    phase: "failed",
    error: { code: "INTERRUPTED", key: "editor.export.interrupted", params: {} },
    open: true,
  };
}

/** The engine stopped (state/engineSync.ts): a montage under way on the engine side is over. */
export function montageEngineStopped(): void {
  const s = useMontage.getState();
  if (s.phase === "queued" || s.phase === "running" || s.phase === "staging") s.patch(interrupted());
}
