/**
 * AI models (docs/03 S0 step 2 and S6): size, live progress, Pause / Resume, Retry, Repair.
 * models.status says what is on disk; models.* events (store.models) say what is happening now.
 * A paused or failed download resumes from where it stopped (the engine keeps the partial file).
 */
import { AudioLines, Box, CircleCheck, Download, Gpu, Pause, RotateCcw, TriangleExclamationPoint, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { ModelRow, WireError } from "../engine/types";
import { etaMsg, fmtPct, sizeMsg } from "../i18n/format";
import { errMsg, hasKey } from "../i18n/i18n";
import { useT } from "../i18n/useT";
import { call } from "../state/actions";
import { toastError } from "../state/engineSync";
import { useApp, type LiveModel } from "../state/store";
import { Bar, Button, CodeLine, Empty, Icon, Spinner, cx } from "./ui";

export type ModelViewState = "ready" | "missing" | "partial" | "downloading" | "cancelling" | "failed" | "broken";

export interface ModelView {
  row: ModelRow;
  state: ModelViewState;
  done: number;
  total: number;
  pct: number;
  error?: WireError;
  /** Measured speed (bytes/s) and time left (s) while downloading; unset until measured. */
  rateBps?: number;
  etaS?: number;
}

/** On-disk state (models.status) + what the events said since. */
export function modelView(row: ModelRow, live: LiveModel | undefined): ModelView {
  const total = live?.totalBytes || row.size_bytes;
  const base = { row, total };
  if (live) {
    const done = live.doneBytes || row.done_bytes;
    const pct = live.pct || (total ? (done / total) * 100 : 0);
    switch (live.phase) {
      case "downloading":
        return { ...base, state: "downloading", done, pct, rateBps: live.rateBps, etaS: live.etaS };
      case "cancelling":
        return { ...base, state: "cancelling", done, pct };
      case "paused":
        return { ...base, state: "partial", done, pct };
      case "failed":
        return { ...base, state: "failed", done, pct, error: live.error };
      case "done":
        return { ...base, state: "ready", done: total, pct: 100 };
    }
  }
  const pct = total ? (row.done_bytes / total) * 100 : 0;
  return { ...base, state: row.state, done: row.done_bytes, pct };
}

export function useModelViews(rows: ModelRow[] | undefined): ModelView[] {
  const live = useApp((s) => s.models);
  return (rows ?? []).map((r) => modelView(r, live[r.name]));
}

/** Every model this PC needs is on disk and checked. */
export function allReady(views: ModelView[]): boolean {
  return views.filter((v) => v.row.needed).every((v) => v.state === "ready");
}

/** Nothing downloaded and nothing going on: the "No AI models installed yet" state. */
export function noneStarted(views: ModelView[]): boolean {
  const needed = views.filter((v) => v.row.needed);
  return needed.length > 0 && needed.every((v) => v.state === "missing" && v.done === 0);
}

export async function downloadModel(v: ModelView): Promise<void> {
  const st = useApp.getState();
  const fresh = v.state === "broken" || v.state === "ready"; // Repair downloads it again
  st.patchModel(v.row.name, {
    phase: "downloading",
    doneBytes: fresh ? 0 : v.done,
    totalBytes: v.total,
    pct: fresh ? 0 : v.pct,
    error: undefined,
    rateBps: undefined,
    etaS: undefined,
  });
  try {
    await call("models.download", { name: v.row.name });
  } catch (e) {
    useApp.getState().patchModel(v.row.name, null);
    toastError(e);
  }
}

export async function pauseModel(v: ModelView): Promise<void> {
  const st = useApp.getState();
  st.patchModel(v.row.name, { phase: "cancelling" });
  try {
    const r = await call("models.cancel", { name: v.row.name });
    // "cancelling" → models.failed {CANCELLED} follows (engineSync marks it paused).
    if (r.state !== "cancelling") useApp.getState().patchModel(v.row.name, { phase: r.state === "ready" ? "done" : "paused" });
  } catch (e) {
    useApp.getState().patchModel(v.row.name, { phase: "downloading" });
    toastError(e);
  }
}

const ICONS: Record<string, LucideIcon> = { whisper: AudioLines, cuda: Gpu };

function nameKey(name: string, part: "name" | "desc"): string {
  return hasKey(`models.${part}.${name}`) ? `models.${part}.${name}` : `models.${part}.other`;
}

/** Total size of the models this PC needs. */
export function neededBytes(views: ModelView[]): number {
  return views.filter((v) => v.row.needed).reduce((a, v) => a + v.row.size_bytes, 0);
}

/**
 * The model block of Setup and Settings: the empty state with one Download button when nothing
 * is installed yet, otherwise one row per model.
 */
export function ModelList({ views, showUnneeded }: { views: ModelView[]; showUnneeded?: boolean }) {
  const { t, tx } = useT();
  const shown = views.filter((v) => showUnneeded || v.row.needed);
  if (noneStarted(views)) {
    const size = tx(sizeMsg(neededBytes(views)));
    return (
      <Empty
        icon={Download}
        title={t("models.none")}
        body={t("setup.models.total", { size })}
        action={
          <Button
            variant="primary"
            icon={Download}
            onClick={() => {
              for (const v of views) if (v.row.needed && v.state !== "ready") void downloadModel(v);
            }}
          >
            {t("models.download", { size })}
          </Button>
        }
      />
    );
  }
  return (
    <ul className="grid gap-2">
      {shown.map((v) => (
        <ModelItem key={v.row.name} v={v} />
      ))}
    </ul>
  );
}

function ModelItem({ v }: { v: ModelView }) {
  const { t, tx } = useT();
  const size = (b: number) => tx(sizeMsg(b));
  const off = !v.row.needed && v.state !== "ready";

  let status: ReactNode;
  let action: ReactNode = null;
  // One-line states sit at the end of the row, next to the button (or in its place when there is none).
  const short = off || v.state === "ready" || v.state === "missing" || v.state === "broken";
  if (off) {
    status = <span className="text-text-3">{t("models.state.notNeeded")}</span>;
  } else if (v.state === "ready") {
    status = (
      <span className="flex items-center gap-1.5 font-semibold text-ok">
        <Icon as={CircleCheck} size={16} />
        {t("models.state.ready")}
      </span>
    );
  } else if (v.state === "missing") {
    status = <span className="text-text-2">{t("models.state.missing")}</span>;
    action = (
      <Button icon={Download} onClick={() => void downloadModel(v)}>
        {t("action.download")}
      </Button>
    );
  } else if (v.state === "partial") {
    status = (
      <span className="grid gap-1.5">
        <Bar pct={v.pct} small label={t("models.state.partial", { done: size(v.done), total: size(v.total) })} />
        <span className="t-meta num text-text-2">{t("models.state.partial", { done: size(v.done), total: size(v.total) })}</span>
      </span>
    );
    action = (
      <Button icon={Download} onClick={() => void downloadModel(v)}>
        {t("action.resume")}
      </Button>
    );
  } else if (v.state === "downloading" || v.state === "cancelling") {
    const line = t("models.state.downloading", { done: size(v.done), total: size(v.total) });
    status = (
      <span className="grid gap-1.5">
        <Bar pct={v.pct} small label={line} />
        <span className="t-meta flex items-center gap-2 text-text-2">
          {v.state === "cancelling" ? (
            <>
              <Spinner size={12} />
              {t("models.state.cancelling")}
            </>
          ) : (
            <>
              <span className="num">{line}</span>
              <span className="ms-auto text-text">
                <span className="num ltr">{fmtPct(v.pct)}</span>
              </span>
            </>
          )}
        </span>
        {v.state === "downloading" ? (
          // "4.8 MB/s – about 3 minutes left" once the speed is measured (owner review SHOULD-FIX 1).
          <span className="t-meta flex flex-wrap gap-x-2 text-text-3" aria-live="off">
            {v.rateBps ? (
              <>
                <span className="num whitespace-nowrap">{t("models.rate", { size: size(v.rateBps) })}</span>
                <span aria-hidden="true">–</span>
              </>
            ) : null}
            <span className="whitespace-nowrap">{tx(etaMsg(v.rateBps ? v.etaS : null))}</span>
          </span>
        ) : null}
      </span>
    );
    action =
      v.state === "downloading" ? (
        <Button variant="ghost" icon={Pause} onClick={() => void pauseModel(v)}>
          {t("action.pause")}
        </Button>
      ) : null;
  } else if (v.state === "failed") {
    status = (
      <span className="grid gap-0.5">
        <span className="text-error-text">{tx(errMsg(v.error))}</span>
        <CodeLine code={v.error?.code} />
      </span>
    );
    action = (
      <Button icon={RotateCcw} onClick={() => void downloadModel(v)}>
        {t("action.retry")}
      </Button>
    );
  } else {
    status = (
      <span className="flex items-center gap-1.5 font-semibold text-warn">
        <Icon as={TriangleExclamationPoint} size={16} />
        {t("models.state.broken")}
      </span>
    );
    action = (
      <Button icon={Wrench} onClick={() => void downloadModel(v)}>
        {t("action.repair")}
      </Button>
    );
  }

  return (
    <li className={cx("mrow", off && "opacity-70")} aria-busy={v.state === "downloading" || undefined}>
      <span className="mrow-icon">
        <Icon as={ICONS[v.row.name] ?? Box} size={20} />
      </span>
      {/* Name on its own line; the size leads the line below, so it never wraps under the name. */}
      <span className="grid min-w-0 gap-0.5">
        <span className="font-semibold text-balance">{t(nameKey(v.row.name, "name"))}</span>
        <span className="t-meta text-text-2">
          <span className="num whitespace-nowrap">{size(v.row.size_bytes)}</span> – {t(nameKey(v.row.name, "desc"))}
        </span>
      </span>
      <span className={cx("min-w-0", !action && "col-span-2", short && "justify-self-end text-end")}>{status}</span>
      {action ? <span className="flex min-w-[112px] justify-end">{action}</span> : null}
    </li>
  );
}
