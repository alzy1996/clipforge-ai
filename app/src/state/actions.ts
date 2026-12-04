/**
 * App actions shared by screens. Each one talks to the engine and updates the store;
 * engine errors become a toast with the message and a small "code: X" line.
 */
import { engine } from "../engine";
import { EngineErr } from "../engine/client";
import { isVideoPath } from "../engine/transport";
import type { CaptionLang, Format, Layout916, Mode, ReplyOf, CommandName, ArgsOf } from "../engine/types";
import { SETTINGS_KEYS } from "../engine/types";
import { baseName, type Lang } from "../i18n/format";
import { applyDocumentLang } from "../i18n/i18n";
import { toastError } from "./engineSync";
import { rowKey, useApp, type ExportRow } from "./store";

const S = useApp;

export function call<C extends CommandName>(cmd: C, args: ArgsOf<C>): Promise<ReplyOf<C>> {
  return engine().client.call(cmd, args);
}

/** Read a setting; unset keys come back with their default (is_default: true). */
export async function getSetting<T>(key: string): Promise<{ value: T | null; isDefault: boolean }> {
  const r = await call("settings.get", { key });
  return { value: (r.value as T | null) ?? null, isDefault: r.is_default };
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await call("settings.set", { key, value });
}

export function setLang(lang: Lang, persist = true): void {
  S.getState().setLang(lang);
  applyDocumentLang(lang);
  if (persist) setSetting(SETTINGS_KEYS.lang, lang).catch(() => undefined);
}

export async function restartEngine(): Promise<void> {
  S.setState((s) => ({ engine: { ...s.engine, restarting: true } }));
  try {
    await engine().client.restart();
  } catch (e) {
    S.setState((s) => ({ engine: { ...s.engine, restarting: false } }));
    toastError(e);
  }
}

/** A file was dropped or picked: open the job sheet and read it (vod.add). */
export async function openVod(path: string): Promise<void> {
  const st = S.getState();
  if (!isVideoPath(path)) return;
  st.setSheet({ path, phase: "reading" });
  try {
    const reply = await call("vod.add", { path });
    if (S.getState().sheet?.path !== path) return; // closed or replaced meanwhile
    S.getState().setSheet({ path, phase: "ready", reply });
  } catch (e) {
    if (S.getState().sheet?.path !== path) return;
    const err = EngineErr.from(e);
    S.getState().setSheet({ path, phase: "error", error: { code: err.code, key: err.key, params: err.params } });
  }
}

export interface ScanOptions {
  mode: Mode;
  formats: Format[];
  captionLang: CaptionLang;
  layout: Layout916;
}

/** Start a scan; what the user set stays for the next one. */
export async function startScan(vodId: string, o: ScanOptions): Promise<string | null> {
  try {
    const r = await call("job.start", { vod_id: vodId, mode: o.mode, formats: o.formats, caption_lang: o.captionLang });
    const st = S.getState();
    st.resetJob(r.job_id);
    st.markActive(r.job_id, true);
    st.setJobStatus(r.job_id, r.queue_position > 0 ? "queued" : "running");
    st.setSheet(null);
    st.go("processing", r.job_id);
    void Promise.all([
      setSetting(SETTINGS_KEYS.mode, o.mode),
      setSetting(SETTINGS_KEYS.formats, o.formats),
      setSetting(SETTINGS_KEYS.captionLang, o.captionLang),
      setSetting(SETTINGS_KEYS.layout, o.layout),
    ]).catch(() => undefined);
    return r.job_id;
  } catch (e) {
    toastError(e);
    return null;
  }
}

export async function resumeJob(jobId: string): Promise<boolean> {
  try {
    const r = await call("job.resume", { job_id: jobId });
    const st = S.getState();
    st.resetJob(jobId);
    st.markActive(jobId, true);
    st.setJobStatus(jobId, r.queue_position > 0 ? "queued" : "running");
    return true;
  } catch (e) {
    toastError(e);
    return false;
  }
}

export async function cancelJob(jobId: string): Promise<"cancelled" | "cancelling" | null> {
  S.getState().patchJob(jobId, { cancelling: true });
  try {
    const r = await call("job.cancel", { job_id: jobId });
    if (r.status === "cancelled") {
      S.getState().patchJob(jobId, { cancelling: false });
      S.getState().markActive(jobId, false);
      S.getState().setJobStatus(jobId, "cancelled");
    }
    return r.status;
  } catch (e) {
    S.getState().patchJob(jobId, { cancelling: false });
    toastError(e);
    return null;
  }
}

export async function exportLogs(): Promise<void> {
  try {
    const r = await call("logs.export", {});
    S.getState().toastShow({
      tone: "ok",
      msg: { key: "proc.logsSaved", params: { name: baseName(r.zip_path) } },
      action: {
        label: { key: "action.showInFolder" },
        run: () => void showInFolder(r.zip_path),
      },
    });
  } catch (e) {
    toastError(e);
  }
}

/** Explorer opens the folder with this file (or folder) selected; nothing is launched. */
export async function showInFolder(path: string): Promise<void> {
  try {
    await engine().transport.showInFolder(path);
  } catch (e) {
    toastError(e);
  }
}

/** Start an export batch for these files; rows show its progress (engineSync). */
export async function startExport(
  jobId: string,
  clipIds: string[],
  formats: Format[],
  layout: Layout916,
  outDir: string,
): Promise<boolean> {
  if (!clipIds.length || !formats.length) return false;
  try {
    const r = await call("export.start", { clip_ids: clipIds, formats, layout, out_dir: outDir });
    const st = S.getState();
    st.linkBatch(r.batch_id, jobId);
    const keys: string[] = [];
    st.patchExport(jobId, (s) => {
      const rows: Record<string, ExportRow> = { ...s.rows };
      for (const clipId of clipIds) {
        for (const format of formats) {
          const k = rowKey(clipId, format);
          keys.push(k);
          rows[k] = { clipId, format, state: "queued", pct: 0, batchId: r.batch_id, error: null };
        }
      }
      return {
        rows,
        error: null,
        cancelled: false,
        stopped: false,
        active: {
          ...s.active,
          [r.batch_id]: {
            state: r.queue_position > 0 ? "queued" : "running",
            queuePos: r.queue_position,
            filesDone: 0,
            filesTotal: keys.length,
            overallPct: 0,
            keys,
          },
        },
      };
    });
    return true;
  } catch (e) {
    toastError(e);
    return false;
  }
}

export async function cancelExport(jobId: string): Promise<void> {
  const session = S.getState().exports[jobId];
  if (!session) return;
  const ids = Object.keys(session.active);
  S.getState().patchExport(jobId, (s) => {
    const active = { ...s.active };
    for (const id of ids) if (active[id]) active[id] = { ...active[id], state: "cancelling" };
    return { active };
  });
  for (const id of ids) {
    try {
      const r = await call("export.cancel", { batch_id: id });
      if (r.status === "cancelled") {
        // export.failed {CANCELLED} normally follows; if the batch had already ended, tidy up here.
        setTimeout(() => {
          const s = S.getState().exports[jobId];
          if (!s?.active[id]) return;
          S.getState().patchExport(jobId, (x) => {
            const active = { ...x.active };
            delete active[id];
            const rows: Record<string, ExportRow> = {};
            for (const [k, row] of Object.entries(x.rows)) {
              if (!(row.batchId === id && (row.state === "queued" || row.state === "running"))) rows[k] = row;
            }
            return { active, rows, cancelled: true };
          });
        }, 1000);
      }
    } catch (e) {
      toastError(e);
    }
  }
}
