/**
 * Wires the EngineClient into the store:
 * - engine state (ready / stopped / mismatch / not responding) → `engine`;
 * - live events → per-job, per-model and per-export state;
 * - after an engine restart: `epoch` is bumped (screens reload), jobs this app knew were running
 *   are resumed (the engine marks them "interrupted" when it starts), and a toast says what happened.
 */
import { EngineErr, type EngineClient } from "../engine/client";
import type { WireError } from "../engine/types";
import { codeMsg, errMsg } from "../i18n/i18n";
import { montageEngineStopped } from "../editor/export/exportStore";
import { rowKey, useApp, type ExportRow, type ExportSession } from "./store";

const S = useApp;

/** Toast for an engine error: the message, plus a small "code: X" line. */
export function toastError(e: unknown): void {
  const err = EngineErr.from(e);
  S.getState().toastShow({
    tone: "error",
    msg: errMsg(err),
    detail: { key: "err.code", params: { code: err.code } },
  });
}

/** Message for a job that only carries `error_code` (job.status / job.list). */
export const jobErrorMsg = codeMsg;

let readyCount = 0;
let lastProgressJob: string | null = null;

function viewing(screen: string, jobId: string): boolean {
  const s = S.getState();
  return s.screen === screen && s.jobId === jobId;
}

function onStopped(): void {
  const s = S.getState();
  // Export batches die with the engine: unfinished rows become failed (Retry), the rest stay.
  for (const [jobId, session] of Object.entries(s.exports)) {
    const ids = Object.keys(session.active);
    if (!ids.length) continue;
    s.patchExport(jobId, (x) => {
      const rows: Record<string, ExportRow> = { ...x.rows };
      for (const [k, r] of Object.entries(rows)) {
        if (ids.includes(r.batchId) && (r.state === "queued" || r.state === "running")) {
          rows[k] = { ...r, state: "failed", error: null, pct: 0 };
        }
      }
      return { rows, active: {}, stopped: true };
    });
  }
  // Downloads stop too; the next models.status says what is on disk (a partial file resumes).
  for (const [name, m] of Object.entries(s.models)) {
    if (m.phase === "downloading" || m.phase === "cancelling") s.patchModel(name, null);
  }
  for (const id of Object.keys(s.activeJobs)) s.patchJob(id, { paused: null, cancelling: false });
  // The montage export (docs/05 §8.8) dies with the engine too: its card says "interrupted".
  montageEngineStopped();
}

async function onRestarted(client: EngineClient): Promise<void> {
  S.setState((s) => ({ epoch: s.epoch + 1 }));
  const known = Object.keys(S.getState().activeJobs);
  let resumed = 0;
  if (known.length) {
    try {
      const { jobs } = await client.call("job.list", { limit: 50 });
      for (const j of jobs) {
        if (!known.includes(j.job_id)) continue;
        if (j.status === "interrupted") {
          try {
            await client.call("job.resume", { job_id: j.job_id });
            S.getState().resetJob(j.job_id);
            resumed += 1;
          } catch {
            S.getState().markActive(j.job_id, false);
          }
        } else if (j.status !== "running" && j.status !== "queued") {
          S.getState().markActive(j.job_id, false);
        }
      }
    } catch {
      /* the screens reload anyway and show what the engine has */
    }
    if (resumed) S.setState((s) => ({ epoch: s.epoch + 1 }));
  }
  S.getState().toastShow(
    resumed ? { tone: "warn", msg: { key: "err.engine_restarted" } } : { tone: "info", msg: { key: "engine.restarted" } },
  );
}

function finishRows(session: ExportSession, batchId: string, to: (r: ExportRow) => ExportRow | null): Record<string, ExportRow> {
  const rows: Record<string, ExportRow> = {};
  for (const [k, r] of Object.entries(session.rows)) {
    if (r.batchId === batchId && (r.state === "queued" || r.state === "running")) {
      const n = to(r);
      if (n) rows[k] = n;
    } else rows[k] = r;
  }
  return rows;
}

function withoutBatch(session: ExportSession, batchId: string) {
  const active = { ...session.active };
  delete active[batchId];
  return active;
}

export function startEngineSync(client: EngineClient): () => void {
  const unsubs: (() => void)[] = [];
  const st = () => S.getState();

  unsubs.push(
    client.onState((snap) => {
      S.setState((s) => ({
        engine: {
          state: snap.state,
          responsive: snap.responsive,
          hello: snap.hello,
          exitCode: snap.exitCode,
          restarting: snap.state === "starting" ? s.engine.restarting : false,
        },
      }));
      if (snap.state === "mismatch") st().go("reinstall");
      if (snap.state === "stopped") onStopped();
    }),
  );

  unsubs.push(
    client.onReady(() => {
      if (readyCount++ > 0) void onRestarted(client);
    }),
  );

  // --- jobs ----------------------------------------------------------------------
  unsubs.push(
    client.on("job.progress", (e) => {
      lastProgressJob = e.job_id;
      st().patchJob(e.job_id, {
        stage: e.stage,
        stagePct: e.stage_pct,
        overallPct: e.overall_pct,
        etaS: e.eta_s,
        paused: null,
        failed: null,
        done: null,
      });
      st().markActive(e.job_id, true);
      st().setJobStatus(e.job_id, "running");
    }),
  );
  unsubs.push(
    client.on("job.paused", (e) => {
      st().patchJob(e.job_id, { paused: { key: e.key, params: e.params ?? {}, stage: e.stage ?? null } });
      st().markActive(e.job_id, true);
      st().setJobStatus(e.job_id, "running");
    }),
  );
  unsubs.push(
    client.on("job.stage_done", (e) => {
      st().patchJob(e.job_id, (j) => ({ stageDone: { ...j.stageDone, [e.stage]: e.duration_s } }));
    }),
  );
  unsubs.push(
    client.on("job.candidates", (e) => {
      const id = e.job_id ?? lastProgressJob;
      if (id) st().patchJob(id, { candidates: e.count });
    }),
  );
  unsubs.push(
    client.on("job.done", (e) => {
      st().patchJob(e.job_id, { done: { clips: e.clips }, paused: null, failed: null, overallPct: 100, cancelling: false });
      st().markActive(e.job_id, false);
      st().setJobStatus(e.job_id, "done");
      if (viewing("processing", e.job_id)) {
        // A short beat on "Scan finished", then Review (zero clips stay here with tips).
        if (e.clips > 0) {
          setTimeout(() => {
            if (viewing("processing", e.job_id)) st().go("review", e.job_id);
          }, 700);
        }
      } else {
        st().toastShow({
          tone: "ok",
          msg: { key: "proc.done", params: { n: e.clips } },
          action: e.clips > 0 ? { label: { key: "action.review" }, run: () => st().go("review", e.job_id) } : undefined,
        });
      }
    }),
  );
  unsubs.push(
    client.on("job.failed", (e) => {
      const { job_id, stage, code, key, params } = e;
      st().patchJob(job_id, { failed: { code, key, params: params ?? {}, stage }, paused: null, cancelling: false });
      st().markActive(job_id, false);
      st().setJobStatus(job_id, code === "CANCELLED" ? "cancelled" : "failed");
      if (code !== "CANCELLED" && !viewing("processing", job_id)) {
        st().toastShow({
          tone: "error",
          msg: errMsg({ key, params }),
          detail: { key: "err.code", params: { code } },
          action: { label: { key: "action.open" }, run: () => st().go("processing", job_id) },
        });
      }
    }),
  );

  // --- models --------------------------------------------------------------------
  // Download speed: bytes between progress events at least 0.5 s apart, smoothed (EMA 0.3), so the
  // "12 MB/s – about 3 minutes left" line moves calmly. A restart from fewer bytes measures afresh.
  const speed = new Map<string, { t: number; bytes: number; rate: number | null }>();
  unsubs.push(
    client.on("models.progress", (e) => {
      const prev = st().models[e.name];
      const now = performance.now();
      let s = speed.get(e.name);
      if (!s || e.done_bytes < s.bytes || prev?.phase !== "downloading") {
        s = { t: now, bytes: e.done_bytes, rate: null };
        speed.set(e.name, s);
      } else if (now - s.t >= 500) {
        const inst = (e.done_bytes - s.bytes) / ((now - s.t) / 1000);
        s.rate = s.rate === null ? inst : s.rate * 0.7 + inst * 0.3;
        s.t = now;
        s.bytes = e.done_bytes;
      }
      const rate = s.rate !== null && s.rate > 0 ? s.rate : undefined;
      st().patchModel(e.name, {
        doneBytes: e.done_bytes,
        totalBytes: e.total_bytes,
        pct: e.pct,
        phase: prev?.phase === "cancelling" ? "cancelling" : "downloading",
        error: undefined,
        rateBps: rate,
        etaS: rate ? Math.max(0, (e.total_bytes - e.done_bytes) / rate) : undefined,
      });
    }),
  );
  unsubs.push(
    client.on("models.done", (e) => {
      const prev = st().models[e.name];
      speed.delete(e.name);
      st().patchModel(e.name, { phase: "done", pct: 100, doneBytes: prev?.totalBytes ?? 0, rateBps: undefined, etaS: undefined });
    }),
  );
  unsubs.push(
    client.on("models.failed", (e) => {
      speed.delete(e.name);
      if (e.code === "CANCELLED") st().patchModel(e.name, { phase: "paused", error: undefined });
      else st().patchModel(e.name, { phase: "failed", error: { code: e.code, key: e.key, params: e.params ?? {} } });
    }),
  );

  // --- export --------------------------------------------------------------------
  const jobOf = (batchId: string) => st().batchJob[batchId];

  unsubs.push(
    client.on("export.progress", (e) => {
      const jobId = jobOf(e.batch_id);
      if (!jobId) return;
      st().patchExport(jobId, (s) => {
        const prev = s.active[e.batch_id];
        if (!prev) return {};
        const key = rowKey(e.clip_id, e.format);
        const rows = { ...s.rows };
        const r = rows[key];
        // One export.progress per file, as it starts (docs/02 §7): there is no percent inside a file.
        if (r && r.batchId === e.batch_id && (r.state === "queued" || r.state === "running")) {
          rows[key] = { ...r, state: "running", pct: 0 };
        }
        return {
          rows,
          active: {
            ...s.active,
            [e.batch_id]: {
              ...prev,
              state: prev.state === "cancelling" ? "cancelling" : "running",
              filesDone: e.files_done,
              filesTotal: e.files_total,
              overallPct: e.overall_pct,
            },
          },
        };
      });
    }),
  );
  unsubs.push(
    client.on("export.file", (e) => {
      const jobId = jobOf(e.batch_id);
      if (!jobId) return;
      st().patchExport(jobId, (s) => {
        const key = rowKey(e.clip_id, e.format);
        const r = s.rows[key];
        if (!r || r.batchId !== e.batch_id) return {};
        const failed = !e.path;
        const error: WireError | null = failed ? (e.error ?? { code: "INTERNAL", key: "err.internal", params: {} }) : null;
        return { rows: { ...s.rows, [key]: { ...r, state: failed ? "failed" : "saved", pct: 100, file: e, error } } };
      });
    }),
  );
  unsubs.push(
    client.on("export.done", (e) => {
      const jobId = jobOf(e.batch_id);
      if (!jobId) return;
      st().patchExport(jobId, (s) => ({
        rows: finishRows(s, e.batch_id, (r) => ({ ...r, state: "failed", error: null })),
        active: withoutBatch(s, e.batch_id),
        outDir: e.out_dir || s.outDir,
      }));
    }),
  );
  unsubs.push(
    client.on("export.failed", (e) => {
      const jobId = jobOf(e.batch_id);
      if (!jobId) return;
      const cancelled = e.code === "CANCELLED";
      st().patchExport(jobId, (s) => ({
        // Cancelled: unfinished files go back to "not exported". Other failures: Retry per row.
        rows: finishRows(s, e.batch_id, (r) => (cancelled ? null : { ...r, state: "failed", error: null })),
        active: withoutBatch(s, e.batch_id),
        error: cancelled ? s.error : { code: e.code, key: e.key, params: e.params ?? {} },
        cancelled,
      }));
    }),
  );

  return () => {
    for (const u of unsubs.splice(0)) u();
  };
}
