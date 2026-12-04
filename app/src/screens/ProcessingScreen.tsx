/**
 * S3 Processing: stage rows with live progress, time left, moments found so far, the "close your
 * game" pause, cancel (with confirm), resume after a crash / cancel, retry after a failure.
 * job.status carries no percentages: live numbers come from job.progress events (engineSync).
 */
import {
  Circle,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleStop,
  CircleX,
  Clapperboard,
  FileArchive,
  House,
  RotateCcw,
  ScanSearch,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Banner, Bar, Bdi, Button, CodeLine, Icon, SkeletonRows, Spinner, cx } from "../components/ui";
import { devOnce } from "../dev/deepLink";
import { APP_STAGES, type JobStatus, type JobStatusReply, type VodRow } from "../engine/types";
import { baseName, etaMsg, fmtPct, fmtStageTime } from "../i18n/format";
import { codeMsg, errMsg, hasKey } from "../i18n/i18n";
import { useT } from "../i18n/useT";
import { call, cancelJob, exportLogs, openVod, resumeJob } from "../state/actions";
import { useApp, type LiveJob } from "../state/store";
import { useQuery } from "../state/useQuery";
import { gameKey } from "./HomeScreen";

/** notStarted: a stage after the one that failed or stopped; it will not run until Resume. */
type StageState = "waiting" | "notStarted" | "running" | "done" | "skipped" | "failed" | "cancelled";

/** Below this overall percentage the engine's estimate (elapsed × rest ÷ done) is still a guess. */
const ETA_FROM_PCT = 10;

interface Loaded {
  job: JobStatusReply;
  vod: VodRow | null;
  clips: number | null;
  at: number;
}

function effectiveStatus(d: Loaded, live: LiveJob | undefined): JobStatus {
  if (live && live.t > d.at) {
    if (live.done) return "done";
    if (live.failed) return live.failed.code === "CANCELLED" ? "cancelled" : "failed";
    if (live.stage) return "running";
  }
  return d.job.status;
}

const STAGE_ICON = {
  waiting: CircleDashed,
  notStarted: CircleDashed,
  done: CircleCheck,
  skipped: CircleMinus,
  failed: CircleX,
  cancelled: CircleStop,
} as const;

export function ProcessingScreen() {
  const { t, tx } = useT();
  const jobId = useApp((s) => s.jobId);
  const live = useApp((s) => (s.jobId ? s.jobs[s.jobId] : undefined));
  const go = useApp((s) => s.go);
  const ask = useApp((s) => s.ask);
  const setJobStatus = useApp((s) => s.setJobStatus);
  const [busy, setBusy] = useState(false);

  const q = useQuery<Loaded>(
    jobId
      ? async () => {
          const [job, v] = await Promise.all([call("job.status", { job_id: jobId }), call("vod.list", {})]);
          const clips = job.status === "done" ? (await call("clips.list", { job_id: jobId })).clips.length : null;
          setJobStatus(jobId, job.status);
          return { job, vod: v.vods.find((x) => x.id === job.vod_id) ?? null, clips, at: Date.now() };
        }
      : null,
    [jobId],
  );

  const d = q.data;
  const status = d ? effectiveStatus(d, live) : null;
  const paused = status === "running" && live?.paused ? live.paused : null;

  const confirmCancel = () => {
    if (!jobId) return;
    ask({
      title: { key: "proc.cancelTitle" },
      body: { key: "proc.cancelBody" },
      confirmLabel: { key: "proc.cancel" },
      cancelLabel: { key: "proc.keepGoing" },
      danger: true,
      onConfirm: async () => {
        const r = await cancelJob(jobId);
        if (r === "cancelled") q.reload();
      },
    });
  };

  // Dev deep link: ?screen=processing&state=cancel opens the confirm dialog.
  useEffect(() => {
    if (!d) return;
    if (devOnce("processing") === "cancel") confirmCancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d]);

  const resume = async () => {
    if (!jobId) return;
    setBusy(true);
    if (await resumeJob(jobId)) q.reload();
    setBusy(false);
  };

  if (!jobId) return null;

  if (q.loading || !d || !status) {
    return (
      <Page>
        {q.error ? (
          <Banner
            tone="error"
            actions={
              <Button icon={RotateCcw} onClick={q.reload}>
                {t("action.retry")}
              </Button>
            }
          >
            <p>{tx(q.error.code === "NOT_FOUND" ? errMsg(q.error) : { key: "proc.loadFailed" })}</p>
            <CodeLine code={q.error.code} />
          </Banner>
        ) : (
          <>
            <div className="skel h-[124px]" />
            <SkeletonRows rows={7} thumb={false} height={48} />
          </>
        )}
      </Page>
    );
  }

  const job = d.job;
  const curStage = live && live.t > d.at && live.stage ? live.stage : job.stage;
  const failed = status === "failed" ? (live?.failed && live.t > d.at ? live.failed : null) : null;
  const failMsg = status === "failed" ? (failed ? errMsg(failed) : codeMsg(job.error_code)) : null;
  const failCode = failed?.code ?? job.error_code;
  const doneStages = new Set([
    ...job.stages.filter((s) => s.status === "done").map((s) => s.stage),
    ...Object.keys(live?.stageDone ?? {}),
  ]);
  const stopStage = curStage ?? APP_STAGES.find((s) => !doneStages.has(s)) ?? null;

  const stageState = (s: string): { state: StageState; dur: number | null; pct: number | null } => {
    const fetched = job.stages.find((r) => r.stage === s);
    const liveDur = live?.stageDone[s];
    if (status === "failed" && (failed?.stage ?? stopStage) === s) return { state: "failed", dur: null, pct: null };
    if ((status === "cancelled" || status === "interrupted") && stopStage === s && !doneStages.has(s)) {
      return { state: "cancelled", dur: null, pct: null };
    }
    if (liveDur !== undefined) return { state: "done", dur: liveDur, pct: null };
    if (fetched?.status === "done") return { state: "done", dur: fetched.duration_s, pct: null };
    if (status === "done") return { state: fetched?.status === "skipped" ? "skipped" : "done", dur: fetched?.duration_s ?? null, pct: null };
    if (status === "running" && curStage === s) {
      return { state: "running", dur: null, pct: live?.stage === s && live.t > d.at ? (live.stagePct ?? null) : null };
    }
    if (fetched?.status === "skipped") return { state: "skipped", dur: null, pct: null };
    const stopped = status === "failed" || status === "cancelled" || status === "interrupted";
    return { state: stopped ? "notStarted" : "waiting", dur: null, pct: null };
  };

  const clipsFound = live?.done && live.t > d.at ? live.done.clips : d.clips;
  const overall = status === "done" ? 100 : live && live.t > d.at ? (live.overallPct ?? null) : null;
  const titleKey =
    paused ? "proc.title.paused" : `proc.title.${status === "paused" ? "paused" : status}`;
  const vodName = d.vod ? baseName(d.vod.path) : "";
  // Real numbers only (docs/03 §7): no bar until the engine has sent an overall percentage.
  const showBar = (status === "running" || status === "paused" || status === "done") && overall !== null;
  // While paused for memory the banner below says what to do; the header does not repeat it.
  // "Working out the time left…" until the estimate means something (an early "About 40 minutes" at 3 % is noise).
  const etaLine =
    status === "running" && !paused ? tx(etaMsg(overall !== null && overall >= ETA_FROM_PCT ? live?.etaS : null)) : null;
  const zeroTips = [
    ...(d.job.mode !== "both" ? ["proc.zero.tip1"] : []),
    ...(d.vod?.mic_track == null ? ["proc.zero.tip2"] : []),
  ];

  return (
    <Page>
      <section className="panel grid gap-3" aria-live="polite">
        <div className="grid gap-0.5">
          <h1 className="t-title">{t(hasKey(titleKey) ? titleKey : "proc.title.running")}</h1>
          <p className="text-text-2">
            <Bdi>{vodName}</Bdi>
            {d.vod ? (
              <>
                {" – "}
                <Bdi>{t(gameKey(d.vod.game_id))}</Bdi>
              </>
            ) : null}
          </p>
        </div>
        {showBar && overall !== null ? (
          <div className="grid gap-2">
            <Bar pct={overall} label={t("proc.title.running")} />
            <p className="flex flex-wrap items-baseline gap-x-3 text-text-2">
              <span className="num text-[16px] font-semibold text-text ltr">{fmtPct(overall)}</span>
              {etaLine ? <span>{etaLine}</span> : null}
              {status === "done" && clipsFound !== null ? <span>{t("proc.done", { n: clipsFound })}</span> : null}
            </p>
          </div>
        ) : etaLine ? (
          <p className="text-text-2">{etaLine}</p>
        ) : status === "queued" ? (
          <p className="flex items-center gap-2 text-text-2">
            <Icon as={CircleDashed} size={18} />
            {t("proc.queue", { n: Math.max(1, job.queue_position) })}
          </p>
        ) : null}
      </section>

      {paused ? (
        <Banner tone="warn" live>
          <p className="font-semibold">{tx({ key: hasKey(paused.key) ? paused.key : "err.gpu_busy", params: paused.params })}</p>
          <p className="text-text-2">{t("proc.waitHint")}</p>
        </Banner>
      ) : null}

      {status === "failed" && failMsg ? (
        <Banner
          tone="error"
          actions={
            <>
              <Button icon={RotateCcw} busy={busy} onClick={() => void resume()}>
                {t("proc.retryHere")}
              </Button>
              <Button variant="ghost" icon={FileArchive} onClick={() => void exportLogs()}>
                {t("action.exportLogs")}
              </Button>
            </>
          }
        >
          <p>{tx(failMsg)}</p>
          <CodeLine code={failCode} />
        </Banner>
      ) : null}

      {status === "interrupted" || status === "cancelled" ? (
        <Banner
          tone={status === "interrupted" ? "warn" : "info"}
          actions={
            <Button variant="primary" icon={RotateCcw} busy={busy} onClick={() => void resume()}>
              {t("action.resume")}
            </Button>
          }
        >
          <p>{t(status === "interrupted" ? "proc.interrupted" : "proc.cancelled")}</p>
        </Banner>
      ) : null}

      {status === "done" && clipsFound === 0 ? (
        <section className="panel grid gap-3">
          <h2 className="t-section">{t("proc.zero.title")}</h2>
          {/* Only tips that apply: "Try Both" after a one-sided scan, the mic tip when no mic track was found. */}
          {zeroTips.length ? (
            <ul className="grid list-disc gap-1 ps-5 text-text-2">
              {zeroTips.map((k) => (
                <li key={k}>{t(k)}</li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {d.vod ? (
              <Button variant="primary" icon={ScanSearch} onClick={() => d.vod && void openVod(d.vod.path)}>
                {t("proc.scanAgain")}
              </Button>
            ) : null}
            <Button variant="ghost" icon={House} onClick={() => go("home")}>
              {t("nav.home")}
            </Button>
          </div>
        </section>
      ) : null}

      <ol className="grid gap-1" aria-label={t("nav.scan")}>
        {APP_STAGES.map((s) => {
          const st = stageState(s);
          const lineKey = `stage.line.${s}`;
          return (
            <li key={s} className={cx("stg", st.state === "failed" && "stg-fail")}>
              <span className="grid place-items-center">
                {st.state === "running" ? (
                  paused ? (
                    <Icon as={Circle} className="text-warn" />
                  ) : (
                    <Spinner />
                  )
                ) : (
                  <Icon
                    as={STAGE_ICON[st.state]}
                    className={cx(
                      st.state === "done" && "text-ok",
                      st.state === "failed" && "text-error",
                      (st.state === "waiting" || st.state === "notStarted" || st.state === "skipped" || st.state === "cancelled") &&
                        "text-text-3",
                    )}
                  />
                )}
              </span>
              <div className="grid min-w-0">
                <span className={cx("font-medium", (st.state === "waiting" || st.state === "notStarted") && "text-text-2")}>
                  {t(`stage.${s}`)}
                </span>
                {hasKey(lineKey) ? <span className="t-meta text-text-2">{t(lineKey)}</span> : null}
              </div>
              <span
                className={cx(
                  "t-meta num text-end",
                  st.state === "done" && "text-ok",
                  st.state === "failed" && "text-error-text",
                  st.state === "running" && "text-text",
                  (st.state === "waiting" || st.state === "notStarted" || st.state === "skipped" || st.state === "cancelled") &&
                    "text-text-3",
                )}
              >
                {st.state === "done" && st.dur !== null ? (
                  <StageTime sec={st.dur} />
                ) : st.state === "running" ? (
                  paused ? (
                    t("status.paused")
                  ) : st.pct !== null ? (
                    <span className="ltr">{fmtPct(st.pct)}</span>
                  ) : (
                    t("stage.state.running")
                  )
                ) : (
                  t(`stage.state.${st.state}`)
                )}
              </span>
            </li>
          );
        })}
      </ol>

      {(status === "running" || status === "paused") && live?.candidates ? (
        <p className="panel flex items-center gap-2 py-3">
          <Icon as={Clapperboard} size={18} className="text-playhead" />
          {t("proc.found", { n: live.candidates })}
        </p>
      ) : null}

      <footer className="flex flex-wrap items-center gap-3">
        {status === "done" && clipsFound !== 0 ? (
          <Button variant="primary" icon={Clapperboard} onClick={() => go("review")}>
            {t("action.review")}
          </Button>
        ) : null}
        <div className="flex-1" />
        {status === "running" || status === "queued" || status === "paused" ? (
          live?.cancelling ? (
            <span className="flex items-center gap-2 text-text-2">
              <Spinner />
              {t("proc.cancelling")}
            </span>
          ) : (
            <Button variant="ghost" icon={CircleStop} onClick={confirmCancel}>
              {t("proc.cancel")}
            </Button>
          )
        ) : null}
      </footer>
    </Page>
  );
}

function Page({ children }: { children: ReactNode }) {
  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto grid max-w-[760px] gap-4 px-4 pb-10 pt-6 min-[1600px]:max-w-[920px]">{children}</div>
    </div>
  );
}

/** How long a finished stage took: "1:12" (LTR), or words for a sub-second stage ("under 1 s"). */
function StageTime({ sec }: { sec: number }) {
  const { tx } = useT();
  const v = fmtStageTime(sec);
  return typeof v === "string" ? <span className="ltr">{v}</span> : <>{tx(v)}</>;
}
