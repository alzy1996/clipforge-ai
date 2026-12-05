/**
 * S1 Home: drop a recording (or Choose file) → the job sheet; recent recordings below with their
 * scan status and one action each (docs/03 S1).
 */
import { CircleX, Film, FolderOpen, RotateCcw, Trash, Upload } from "lucide-react";
import { useEffect, useMemo, useState, type DragEvent } from "react";
import { MenuButton } from "../components/Menu";
import { StatusChip, type RowStatus } from "../components/StatusChip";
import { Banner, Bdi, Button, CodeLine, Empty, Icon, SkeletonRows } from "../components/ui";
import { VodThumb } from "../components/VodThumb";
import { devOnce } from "../dev/deepLink";
import { engine } from "../engine";
import { isVideoPath } from "../engine/transport";
import type { JobListRow, VodRow } from "../engine/types";
import { baseName, dateMsgOrText, fmtClock, middleEllipsis } from "../i18n/format";
import { hasKey } from "../i18n/i18n";
import { useT } from "../i18n/useT";
import { call, openVod, resumeJob } from "../state/actions";
import { toastError } from "../state/engineSync";
import { useApp } from "../state/store";
import { useQuery } from "../state/useQuery";

interface RecentRow {
  vod: VodRow;
  job: JobListRow | null;
  at: string;
}

export function gameKey(id: string | null | undefined): string {
  return id && hasKey(`game.${id}`) ? `game.${id}` : "game.generic";
}

function buildRows(jobs: JobListRow[], vods: VodRow[]): RecentRow[] {
  const latest = new Map<string, JobListRow>();
  for (const j of jobs) if (!latest.has(j.vod_id)) latest.set(j.vod_id, j); // job.list is newest first
  return vods
    .map((vod) => {
      const job = latest.get(vod.id) ?? null;
      return { vod, job, at: job?.created_at ?? vod.created_at };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** Browsers don't expose the dropped file's folder; the fake engine gets a plausible path. */
function pathOfDropped(f: File): string | null {
  const p = (f as File & { path?: string }).path;
  if (p) return p;
  return engine().transport.kind === "mock" ? `C:\\Users\\Player\\Videos\\${f.name}` : null;
}

export function HomeScreen() {
  const { t, tx, lang } = useT();
  const toastShow = useApp((s) => s.toastShow);
  const ask = useApp((s) => s.ask);
  const go = useApp((s) => s.go);
  const liveStatus = useApp((s) => s.jobStatus);
  const liveJobs = useApp((s) => s.jobs);
  const setJobStatus = useApp((s) => s.setJobStatus);

  const [dev] = useState(() => devOnce("home"));
  const [over, setOver] = useState(dev === "over");
  const [bad, setBad] = useState(dev === "bad");

  const q = useQuery(
    () =>
      Promise.all([call("job.list", { limit: 20 }), call("vod.list", {})]).then(([j, v]) => {
        for (const row of j.jobs) setJobStatus(row.job_id, row.status);
        return buildRows(j.jobs, v.vods);
      }),
    [],
  );

  const handlePaths = (paths: string[]) => {
    const videos = paths.filter(isVideoPath);
    if (!videos.length) {
      setBad(true);
      return;
    }
    setBad(false);
    if (paths.length > 1) toastShow({ tone: "info", msg: { key: "home.oneAtATime" } });
    void openVod(videos[0]);
  };

  // Native drops (Tauri) come through the transport; the browser's own drag events below.
  useEffect(() => {
    const tr = engine().transport;
    const offDrop = tr.onFileDrop((paths) => {
      setOver(false);
      if (useApp.getState().sheet) return;
      handlePaths(paths);
    });
    const offHover = tr.onDragHover?.((h) => setOver(h));
    return () => {
      offDrop();
      offHover?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!bad) return;
    const timer = setTimeout(() => setBad(false), 6000);
    return () => clearTimeout(timer);
  }, [bad]);

  const choose = async () => {
    try {
      const p = await engine().transport.pickVideo();
      if (p) handlePaths([p]);
    } catch (e) {
      toastError(e);
    }
  };

  const onDragOver = (e: DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!over) setOver(true);
    if (bad) setBad(false);
  };
  const onDragLeave = (e: DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (!files.length) return;
    const paths = files.map(pathOfDropped).filter((p): p is string => !!p);
    if (!paths.length) {
      // Not a video at all → the "not supported" state; a video without a path (browser dev) → the picker.
      if (files.some((f) => isVideoPath(f.name))) void choose();
      else setBad(true);
      return;
    }
    handlePaths(paths);
  };

  const remove = (row: RecentRow) =>
    ask({
      title: { key: "home.removeTitle" },
      body: { key: "home.removeBody" },
      checkbox: { key: "home.removeCache" },
      confirmLabel: { key: "action.remove" },
      danger: true,
      onConfirm: async (deleteCache) => {
        try {
          await call("vod.remove", { vod_id: row.vod.id, delete_cache: deleteCache });
          toastShow({ tone: "ok", msg: { key: "home.removed" } });
          q.setData((d) => d?.filter((r) => r.vod.id !== row.vod.id));
          q.reload();
        } catch (e) {
          toastError(e);
        }
      },
    });

  const rows = q.data;
  const now = useMemo(() => new Date(), [rows]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto grid max-w-[1000px] gap-4 px-4 pb-10 pt-6 min-[1600px]:max-w-[1160px]">
        <div
          className="drop cursor-pointer"
          data-over={over}
          data-bad={bad}
          onDragEnter={onDragOver}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          onClick={() => void choose()}
        >
          <Icon as={Upload} size={40} className="text-text-2" />
          <p className="t-title">{over ? t("home.dropOver") : t("home.drop")}</p>
          <Button
            variant="primary"
            icon={FolderOpen}
            onClick={(e) => {
              e.stopPropagation();
              void choose();
            }}
          >
            {t("home.choose")}
          </Button>
          <p className="t-meta text-text-2">{t("home.dropSub")}</p>
          {bad ? (
            <p className="flex items-center gap-2 font-semibold text-error-text" role="alert">
              <Icon as={CircleX} size={18} />
              {t("home.badType")}
            </p>
          ) : null}
        </div>

        <section className="grid gap-2" aria-labelledby="recent-h">
          <h2 id="recent-h" className="t-section mt-2">
            {t("home.recent")}
          </h2>
          {q.loading ? (
            <SkeletonRows rows={3} />
          ) : q.error ? (
            <Banner
              tone="error"
              actions={
                <Button icon={RotateCcw} onClick={q.reload}>
                  {t("action.retry")}
                </Button>
              }
            >
              <p>{t("home.loadFailed")}</p>
              <CodeLine code={q.error.code} />
            </Banner>
          ) : !rows?.length ? (
            <Empty icon={Film} title={t("home.empty")} />
          ) : (
            <ul className="grid gap-2">
              {rows.map((row) => {
                const job = row.job;
                const status: RowStatus =
                  row.vod.status === "missing" ? "missing" : job ? (liveStatus[job.job_id] ?? job.status) : "new";
                const live = job ? liveJobs[job.job_id] : undefined;
                const name = baseName(row.vod.path);
                const meta = [
                  t(gameKey(row.vod.game_id)),
                  fmtClock(row.vod.duration_s),
                  tx(dateMsgOrText(row.at, lang, now)),
                ].filter(Boolean);
                const clipsLine =
                  status === "done" && job && job.clips > 0
                    ? `${t("home.clips", { n: job.clips })} – ${t("home.kept", { n: job.kept })}`
                    : null;
                return (
                  <li key={row.vod.id} className="rrow">
                    <VodThumb path={row.vod.thumb_path} />
                    <div className="grid min-w-0">
                      <p className="truncate-1 font-semibold" title={name}>
                        <Bdi>{middleEllipsis(name, 56)}</Bdi>
                      </p>
                      <p className="t-meta text-text-2">
                        {meta.map((m, i) => (
                          <span key={i}>
                            {i > 0 ? " – " : null}
                            {i === 0 ? <Bdi>{m}</Bdi> : <span className="num">{m}</span>}
                          </span>
                        ))}
                        {clipsLine ? <span className="text-text-3"> – {clipsLine}</span> : null}
                      </p>
                    </div>
                    <StatusChip status={status} pct={status === "running" ? (live?.overallPct ?? null) : null} />
                    {/* Remove sits behind "…", away from the row's main button (owner review MUST-FIX 1). */}
                    <div className="flex items-center gap-2">
                      <RowAction row={row} status={status} onGo={go} onScan={() => void openVod(row.vod.path)} />
                      <MenuButton
                        label={t("home.more")}
                        disabled={status === "running" || status === "queued"}
                        items={[
                          {
                            label: t("home.remove"),
                            icon: Trash,
                            danger: true,
                            disabled: status === "running" || status === "queued",
                            onSelect: () => remove(row),
                          },
                        ]}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function RowAction({
  row,
  status,
  onGo,
  onScan,
}: {
  row: RecentRow;
  status: RowStatus;
  onGo: (screen: "processing" | "review", jobId: string) => void;
  onScan: () => void;
}) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const job = row.job;
  if (status === "missing") return null;
  if (!job) return <Button onClick={onScan}>{t("action.scan")}</Button>;
  if (status === "done" && job.clips > 0) {
    return <Button onClick={() => onGo("review", job.job_id)}>{t("action.review")}</Button>;
  }
  if (status === "interrupted" || status === "cancelled") {
    return (
      <Button
        busy={busy}
        onClick={async () => {
          setBusy(true);
          const ok = await resumeJob(job.job_id);
          setBusy(false);
          if (ok) onGo("processing", job.job_id);
        }}
      >
        {t("action.resume")}
      </Button>
    );
  }
  return <Button onClick={() => onGo("processing", job.job_id)}>{t("action.open")}</Button>;
}
