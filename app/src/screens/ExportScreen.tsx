/**
 * S5 Export: the kept clips × the chosen formats (16:9, 9:16 with layout A / C), the output folder,
 * per-file progress, the sound check result per file (−14 LUFS, true peak), Retry per failed file,
 * Open folder when done. The batch waits behind a running scan (one heavy job at a time).
 */
import {
  CircleCheck,
  CircleX,
  Clapperboard,
  FolderOpen,
  RotateCcw,
  TriangleExclamationPoint,
  CircleStop,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Banner, Bar, Button, CodeLine, DelayedSpinner, Empty, Icon, Segmented, Spinner, cx } from "../components/ui";
import { devOnce } from "../dev/deepLink";
import { engine } from "../engine";
import { SETTINGS_KEYS, type ClipRow, type Format, type Layout916 } from "../engine/types";
import { fmtClock, fmtLength, fmtPct, fmtSigned1 } from "../i18n/format";
import { errMsg, translate } from "../i18n/i18n";
import { useT } from "../i18n/useT";
import { KIND_CLASS, KIND_ICON } from "../review/ClipCard";
import { clipIn, clipLength, isKept } from "../review/why";
import { call, cancelExport, getSetting, setSetting, showInFolder, startExport } from "../state/actions";
import { toastError } from "../state/engineSync";
import { emptyExport, rowKey, useApp, type ExportRow } from "../state/store";
import { useQuery } from "../state/useQuery";
import { gameKey } from "./HomeScreen";

const FORMATS: Format[] = ["16x9", "9x16"];
const KIND_WORD = { skill: "Skill", funny: "Funny", mark: "Marked" } as const;

type Pair = { clipId: string; format: Format };
/** A file to do again: it failed, or it was saved but failed the sound check. */
const isFailed = (r: ExportRow | undefined) => r?.state === "failed" || (r?.state === "saved" && r.file?.qc_pass === false);

/** Game part of a file name: the profile title without spaces or symbols, "Clip" for any game (docs/02 §12). */
function fileGame(gameId: string | null | undefined): string {
  const k = gameKey(gameId);
  return k === "game.generic" ? "Clip" : translate("en", k).replace(/[^A-Za-z0-9]/g, "") || "Clip";
}

/** The engine's file-name pattern (docs/02 §12): <Game>_<Kind>_<rank>_<start>_<format>.mp4 */
function exampleName(slug: string, c: ClipRow, f: Format): string {
  const s = Math.max(0, Math.round(clipIn(c)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const t = h ? `${h}h${String(m).padStart(2, "0")}m${String(sec).padStart(2, "0")}s` : `${m}m${String(sec).padStart(2, "0")}s`;
  return `${slug}_${KIND_WORD[c.kind]}_${String(c.rank ?? 0).padStart(2, "0")}_${t}_${f}.mp4`;
}

export function ExportScreen() {
  const { t, tx } = useT();
  const jobId = useApp((s) => s.jobId);
  const session = useApp((s) => (s.jobId ? (s.exports[s.jobId] ?? null) : null));
  const go = useApp((s) => s.go);
  const setJobStatus = useApp((s) => s.setJobStatus);

  const q = useQuery(
    jobId
      ? async () => {
          const [c, job, v, out, layout] = await Promise.all([
            call("clips.list", { job_id: jobId }),
            call("job.status", { job_id: jobId }),
            call("vod.list", {}),
            getSetting<string>(SETTINGS_KEYS.outDir),
            getSetting<string>(SETTINGS_KEYS.layout),
          ]);
          setJobStatus(jobId, job.status);
          return {
            clips: c.clips.filter(isKept).sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99)),
            job,
            vod: v.vods.find((x) => x.id === job.vod_id) ?? null,
            outDir: out.value ?? "",
            layout: (layout.value === "C" ? "C" : "A") as Layout916,
          };
        }
      : null,
    [jobId],
  );

  const [formats, setFormats] = useState<Format[] | null>(null);
  const [layout, setLayout] = useState<Layout916 | null>(null);
  const [outDir, setOutDir] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const d = q.data;
  const formatsV = formats ?? (d?.job.formats?.length ? d.job.formats : FORMATS);
  const layoutV = layout ?? d?.layout ?? "A";
  const outV = outDir ?? d?.outDir ?? "";
  const s = session ?? (jobId ? emptyExport(jobId) : null);
  const active = s ? Object.values(s.active) : [];
  const running = active.length > 0;
  const allQueued = running && active.every((b) => b.state === "queued");
  const cancelling = running && active.every((b) => b.state === "cancelling");
  const slug = fileGame(d?.vod?.game_id);

  const rows = useMemo(() => Object.values(s?.rows ?? {}), [s?.rows]);
  const savedOk = rows.filter((r) => r.state === "saved" && r.file?.qc_pass !== false).length;

  // Left to do after a batch: files that failed (or failed the sound check) in any format, and files
  // in the chosen formats that were never made (after a cancel, or a format added afterwards).
  const { failedPairs, newPairs } = useMemo(() => {
    const failed: Pair[] = [];
    const fresh: Pair[] = [];
    for (const c of d?.clips ?? []) {
      for (const f of FORMATS) {
        const r = s?.rows[rowKey(c.id, f)];
        if (isFailed(r)) failed.push({ clipId: c.id, format: f });
        else if (!r && formatsV.includes(f)) fresh.push({ clipId: c.id, format: f });
      }
    }
    return { failedPairs: failed, newPairs: fresh };
  }, [d, formatsV, s?.rows]);
  const failedCount = failedPairs.length;
  const allDone = !failedCount && !newPairs.length;

  const runExport = async (pairs: Pair[]) => {
    if (!jobId || !pairs.length || !outV) return;
    setStarting(true);
    // One batch per format keeps clip_ids × formats exact when only some files are left.
    for (const f of FORMATS) {
      const ids = pairs.filter((p) => p.format === f).map((p) => p.clipId);
      if (ids.length) await startExport(jobId, ids, [f], layoutV, outV);
    }
    setStarting(false);
  };
  /** Every kept clip in every chosen format: one batch, in the engine's own order. */
  const exportAll = () => {
    if (!d || !jobId || !formatsV.length || !outV) return;
    setStarting(true);
    void startExport(jobId, d.clips.map((c) => c.id), formatsV, layoutV, outV).finally(() => setStarting(false));
  };

  // Dev deep link: ?screen=export&state=run starts the export at once.
  useEffect(() => {
    if (!d) return;
    const dev = devOnce("export");
    if (dev === "run" && d.clips.length) exportAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d]);

  const changeFolder = async () => {
    try {
      const picked = await engine().transport.pickFolder();
      if (!picked) return;
      await setSetting(SETTINGS_KEYS.outDir, picked);
      setOutDir(picked);
    } catch (e) {
      toastError(e);
    }
  };

  if (!jobId) return null;

  if (q.error) {
    return (
      <Page>
        <Banner
          tone="error"
          actions={
            <Button icon={RotateCcw} onClick={q.reload}>
              {t("action.retry")}
            </Button>
          }
        >
          <p>{t("review.loadFailed")}</p>
          <CodeLine code={q.error.code} />
        </Banner>
      </Page>
    );
  }

  if (!d) {
    return (
      <Page>
        <div className="skel h-[148px]" />
        <div className="grid gap-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skel h-[70px]" />
          ))}
        </div>
      </Page>
    );
  }

  if (!d.clips.length) {
    return (
      <Page>
        <h1 className="t-title">{t("nav.export")}</h1>
        <Empty
          icon={Upload}
          title={t("export.empty.title")}
          body={t("export.empty.body")}
          action={
            <Button icon={Clapperboard} onClick={() => go("review")}>
              {t("action.backToReview")}
            </Button>
          }
        />
        {/* docs/03 S5: Export stays in view but disabled; the empty state above already says why. */}
        <div className="flex items-center gap-3">
          <span title={t("review.keepOne")}>
            <Button variant="primary" icon={Upload} disabled>
              {t("export.start")}
            </Button>
          </span>
        </div>
      </Page>
    );
  }

  const soft = formatsV.includes("9x16") && (d.vod?.height ?? 1080) < 1080;
  const totalFiles = active.reduce((a, b) => a + b.filesTotal, 0);
  const doneFiles = active.reduce((a, b) => a + b.filesDone, 0);
  const overall = totalFiles ? active.reduce((a, b) => a + b.overallPct * b.filesTotal, 0) / totalFiles : 0;
  const finished = !running && rows.length > 0;
  // "Show in folder" selects the first file written (Explorer opens inside the folder).
  const firstFile =
    d.clips.flatMap((c) => FORMATS.map((f) => s?.rows[rowKey(c.id, f)]?.file?.path ?? null)).find((x) => !!x) ?? null;

  return (
    <Page>
      <section className="panel grid gap-3">
        <h1 className="t-title">{t("export.title", { n: d.clips.length })}</h1>

        <div className="grid gap-1">
          <p className="t-meta font-semibold text-text-2">{t("export.folder")}</p>
          <div className="flex flex-wrap items-center gap-2">
            {/* The path reads left to right but sits at the reading start (right in Arabic). */}
            <p className="min-w-0 flex-1 text-[13px]">
              <span className="path">{outV}</span>
            </p>
            <Button icon={FolderOpen} disabled={running} onClick={() => void changeFolder()}>
              {t("action.change")}
            </Button>
          </div>
        </div>

        <div className="grid gap-1">
          <p className="t-meta font-semibold text-text-2">{t("export.names")}</p>
          <div className="grid justify-items-start gap-0.5">
            {formatsV.map((f) => (
              <p key={f} className="path text-[12px] text-text-2">
                {exampleName(slug, d.clips[0], f)}
              </p>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <div className="flex items-center gap-2" role="group" aria-label={t("export.formats")}>
            <span className="t-meta font-semibold text-text-2">{t("export.formats")}</span>
            {FORMATS.map((f) => (
              <button
                key={f}
                type="button"
                className="fchip ltr"
                aria-pressed={formatsV.includes(f)}
                disabled={running}
                onClick={() => {
                  const next = formatsV.includes(f) ? formatsV.filter((x) => x !== f) : [...formatsV, f];
                  setFormats(FORMATS.filter((x) => next.includes(x)));
                }}
              >
                {t(`format.${f}`)}
              </button>
            ))}
          </div>
          {formatsV.includes("9x16") ? (
            <div className="flex items-center gap-2">
              <span className="t-meta font-semibold text-text-2">{t("sheet.layout")}</span>
              <Segmented
                label={t("sheet.layout")}
                value={layoutV}
                disabled={running}
                onChange={(v) => {
                  setLayout(v);
                  void setSetting(SETTINGS_KEYS.layout, v).catch(() => undefined);
                }}
                options={(["A", "C"] as Layout916[]).map((l) => ({ value: l, label: t(`layout.${l}`) }))}
              />
            </div>
          ) : null}
        </div>
        {!formatsV.length ? <p className="font-semibold text-error-text">{t("sheet.formatsNone")}</p> : null}
        {soft ? (
          <p className="flex items-center gap-2 text-text-2">
            <Icon as={TriangleExclamationPoint} size={18} className="text-warn" />
            {t("warn.soft916", { res: `${d.vod?.height ?? 0}p` })}
          </p>
        ) : null}
      </section>

      {s?.error ? (
        <Banner tone="error">
          <p>{tx(errMsg(s.error))}</p>
          <CodeLine code={s.error.code} />
        </Banner>
      ) : null}
      {s?.cancelled && !running ? (
        <Banner tone="info">
          <p>{t("export.cancelled")}</p>
        </Banner>
      ) : null}
      {s?.stopped && !running ? (
        <Banner tone="warn">
          <p>{t("export.engineStopped")}</p>
        </Banner>
      ) : null}

      <ul className="grid gap-2">
        {d.clips.map((c) => (
          <ExportClipRow
            key={c.id}
            clip={c}
            formats={formatsV}
            rows={s?.rows ?? {}}
            busy={running}
            onRetry={(f) => void runExport([{ clipId: c.id, format: f }])}
          />
        ))}
      </ul>

      {/* Sticky: the progress and the main action stay in view however long the list is. */}
      <div className="export-foot">
      <footer className="panel flex flex-wrap items-center gap-3 py-3" aria-live="polite">
        {running ? (
          <>
            <div className="grid min-w-[240px] flex-1 gap-2">
              {allQueued ? (
                <p className="flex items-center gap-2 text-text-2">
                  <Spinner size={16} />
                  {t("export.waiting")}
                </p>
              ) : (
                <>
                  <p className="flex items-baseline gap-3">
                    <span className="num font-semibold ltr">{fmtPct(overall)}</span>
                    <span className="text-text-2">{t("export.progress", { done: doneFiles, total: totalFiles })}</span>
                  </p>
                  <Bar pct={overall} label={t("export.progress", { done: doneFiles, total: totalFiles })} />
                </>
              )}
            </div>
            {cancelling ? (
              <span className="flex items-center gap-2 text-text-2">
                <Spinner size={16} />
                {t("proc.cancelling")}
              </span>
            ) : (
              <Button variant="ghost" icon={CircleStop} onClick={() => jobId && void cancelExport(jobId)}>
                {t("export.cancel")}
              </Button>
            )}
          </>
        ) : finished ? (
          <>
            {/* "Export again" makes every file again, so it sits at the far start, away from the main button. */}
            {allDone ? (
              <>
                <Button variant="ghost" icon={RotateCcw} busy={starting} disabled={!formatsV.length} onClick={exportAll}>
                  {t("export.again")}
                </Button>
                <span className="h-6 w-px flex-none bg-line" aria-hidden="true" />
              </>
            ) : null}
            <div className="grid min-w-0 flex-1 gap-0.5">
              {savedOk ? (
                <p className="flex items-center gap-2 font-semibold">
                  <Icon as={CircleCheck} size={18} className="text-ok" />
                  {/* After a cancel or an engine stop the batch is not "done": just say what was saved. */}
                  {s?.cancelled || s?.stopped ? t("export.saved", { ok: savedOk }) : t("export.done", { ok: savedOk })}
                </p>
              ) : null}
              {failedCount ? (
                <p className={cx("flex items-center gap-2 text-error-text", !savedOk && "font-semibold")}>
                  {!savedOk ? <Icon as={CircleX} size={18} /> : null}
                  {t("export.someFailed", { n: failedCount })}
                </p>
              ) : null}
            </div>
            {/* One way to finish the rest: the footer button (the rows keep their own Retry). */}
            {newPairs.length ? (
              <Button variant="primary" icon={Upload} busy={starting} onClick={() => void runExport([...failedPairs, ...newPairs])}>
                {t("action.export", { n: failedPairs.length + newPairs.length })}
              </Button>
            ) : failedCount ? (
              <Button variant="primary" icon={RotateCcw} busy={starting} onClick={() => void runExport(failedPairs)}>
                {t("export.retryFailed", { n: failedCount })}
              </Button>
            ) : null}
            {firstFile || s?.outDir ? (
              <Button
                variant={allDone ? "primary" : "default"}
                icon={FolderOpen}
                onClick={() => void showInFolder(firstFile ?? s?.outDir ?? outV)}
              >
                {t("action.showInFolder")}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            <Button variant="primary" icon={Upload} busy={starting} disabled={!formatsV.length || !outV} onClick={exportAll}>
              {t("export.start")}
            </Button>
            <span className="t-meta num text-text-2">
              {t("export.progress", { done: 0, total: d.clips.length * formatsV.length })}
            </span>
          </>
        )}
      </footer>
      </div>
    </Page>
  );
}

function ExportClipRow({
  clip,
  formats,
  rows,
  busy,
  onRetry,
}: {
  clip: ClipRow;
  formats: Format[];
  rows: Record<string, ExportRow>;
  busy: boolean;
  onRetry: (f: Format) => void;
}) {
  const { t } = useT();
  const thumb = clip.thumb_path ? engine().transport.mediaUrl(clip.thumb_path) : null;
  const shown = FORMATS.filter((f) => formats.includes(f) || rows[rowKey(clip.id, f)]);
  return (
    <li className="erow">
      <div className="tile">{thumb ? <img src={thumb} alt="" loading="lazy" /> : null}</div>
      <div className="grid min-w-0 gap-0.5">
        <p className="flex items-center gap-1.5">
          <Icon as={KIND_ICON[clip.kind]} size={14} className={KIND_CLASS[clip.kind]} />
          <span className="font-semibold">{t(`review.kind.${clip.kind}`)}</span>
          {clip.rank !== null ? <span className="num ltr text-text-2">{t("review.rank", { n: clip.rank })}</span> : null}
        </p>
        <p className="t-meta num text-text-2">
          {t("review.at", { t: fmtClock(clipIn(clip)) })} – {t("review.length", { t: fmtLength(clipLength(clip)) })}
        </p>
        {clip.status === "exported" ? <p className="t-meta text-text-3">{t("review.exported")}</p> : null}
      </div>
      <div className="grid gap-1.5">
        {shown.map((f) => (
          <FileStatus key={f} format={f} row={rows[rowKey(clip.id, f)]} busy={busy} onRetry={() => onRetry(f)} />
        ))}
      </div>
    </li>
  );
}

function FileStatus({ format, row, busy, onRetry }: { format: Format; row: ExportRow | undefined; busy: boolean; onRetry: () => void }) {
  const { t, tx } = useT();
  const chip = <span className="chip ltr h-6 min-w-[48px] justify-center px-2 font-semibold text-text">{t(`format.${format}`)}</span>;
  let body: ReactNode = <span className="t-meta text-text-3">{t("export.file.notExported")}</span>;
  if (row?.state === "queued") body = <span className="t-meta text-text-2">{t("export.queued")}</span>;
  else if (row?.state === "running") {
    // The engine reports a file as it starts and once it is saved, with no percent in between
    // (docs/02 §7), so a running file shows a word, plus a spinner after 1 s (docs/03 §7: real numbers only).
    body = (
      <span className="t-meta flex min-h-6 items-center gap-2 text-text">
        <DelayedSpinner size={16} />
        {t("export.running")}
      </span>
    );
  } else if (row?.state === "saved" && row.file) {
    const qcOk = row.file.qc_pass !== false;
    body = (
      <span className="grid gap-0.5">
        {/* The status stays on one line; when space runs out, Retry moves under it instead. */}
        <span className={cx("flex flex-wrap items-center gap-x-1.5 gap-y-1 font-semibold", qcOk ? "text-ok" : "text-warn")}>
          <Icon as={qcOk ? CircleCheck : TriangleExclamationPoint} size={16} />
          <span className="whitespace-nowrap">{qcOk ? t("export.file.saved") : t("export.file.qcFail")}</span>
          {!qcOk ? (
            <Button className="ms-1" icon={RotateCcw} disabled={busy} onClick={onRetry}>
              {t("action.retry")}
            </Button>
          ) : null}
        </span>
        {/* Each measure is one unit ("−11.6 LUFS"), kept left to right inside Arabic too. */}
        {row.file.lufs !== null && row.file.true_peak_db !== null ? (
          <span className="t-meta num text-text-2">
            {t("export.file.loudness", {
              lufs: t("unit.lufs", { n: fmtSigned1(row.file.lufs) }),
              tp: t("unit.dbtp", { n: fmtSigned1(row.file.true_peak_db) }),
            })}
          </span>
        ) : null}
        {/* The engine's own targets (export.file), shown under a failed sound check (plan §1). */}
        {!qcOk && row.file.target_lufs != null && row.file.tp_max_db != null ? (
          <span className="t-meta num text-text-2">
            {t("export.file.target", {
              lufs: t("unit.lufs", { n: fmtSigned1(row.file.target_lufs) }),
              tp: t("unit.dbtp", { n: fmtSigned1(row.file.tp_max_db) }),
            })}
          </span>
        ) : null}
        <span className="t-meta text-text-3">{t(`export.captions.${row.file.captions}`)}</span>
      </span>
    );
  } else if (row?.state === "failed") {
    body = (
      <span className="grid gap-0.5">
        <span className="flex items-center gap-1.5 font-semibold text-error-text">
          <Icon as={CircleX} size={16} />
          {t("export.file.failed")}
          <Button className="ms-1" icon={RotateCcw} disabled={busy} onClick={onRetry}>
            {t("action.retry")}
          </Button>
        </span>
        {row.error ? (
          <>
            <span className="t-meta text-text-2">{tx(errMsg(row.error))}</span>
            <CodeLine code={row.error.code} />
          </>
        ) : null}
      </span>
    );
  }
  return (
    <div className="flex items-start gap-3">
      {chip}
      <div className="min-w-0 flex-1">{body}</div>
    </div>
  );
}

function Page({ children }: { children: ReactNode }) {
  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto grid max-w-[960px] gap-4 px-4 pb-10 pt-6 min-[1600px]:max-w-[1160px]">{children}</div>
    </div>
  );
}
