/**
 * Editor screen (docs/05): Sam's reference editor layout. Top bar · media panel (tool rail +
 * library) · preview · inspector · timeline (MEDIA / AUDIO / TEXT tracks, ruler, orange playhead).
 * T2: the project of the open scan is loaded, saved and edited; every panel works on it
 * (TopBar.tsx, MediaPanel.tsx, Preview.tsx, Inspector.tsx, Timeline.tsx; the store is state.ts).
 * Arabic mirrors the top bar and the three panels; the timeline and the video controls stay left
 * to right (docs/03 §RTL).
 * T3: X / [ ] say what a transition add did (TransitionPane.tsx), and transitions an edit leaves
 * without a cut are counted in one toast, with Undo for 5 s when the edit can be undone.
 */
import { Folder, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { EngineBanner } from "../components/Overlays";
import { Banner, Button, CodeLine, Empty, cx } from "../components/ui";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { refreshAudioCtx } from "./audioLibrary";
import { Inspector } from "./Inspector";
import { useEditorKeys } from "./keys";
import { MediaPanel } from "./MediaPanel";
import { useSaveOnExit } from "./persist";
import { Preview } from "./Preview";
import { useEditor } from "./state";
import { TIMELINE_ID, Timeline } from "./Timeline";
import { TopBar } from "./TopBar";
import { transitionAdded, transitionRefused } from "./TransitionPane";
import "./editor.css";
import "./panels.css";

/** While the project loads: the T1 panels as pulsing shapes. */
function Skeleton() {
  const { t } = useT();
  return (
    <>
      <div className="ed-row" role="status" aria-label={t("editor.loading")}>
        <div className="ed-panel ed-skel" />
        <div className="ed-panel ed-skel" />
        <div className="ed-panel ed-skel" />
      </div>
      <div className="ed-timeline ed-skel" />
    </>
  );
}

/** The project could not be loaded: the message, Retry and the code line. */
function LoadError({ code, onRetry }: { code: string; onRetry: () => void }) {
  const { t } = useT();
  return (
    <div className="ed-state">
      <Banner
        tone="error"
        actions={
          <Button icon={RotateCcw} onClick={onRetry}>
            {t("action.retry")}
          </Button>
        }
      >
        <p>{t("editor.loadFailed")}</p>
        <CodeLine code={code} />
      </Banner>
    </div>
  );
}

/** No kept clips and no saved project: the editor starts from the clips kept in Review. */
function NothingKept() {
  const { t } = useT();
  const go = useApp((s) => s.go);
  return (
    <div className="ed-state">
      <Empty
        icon={Folder}
        title={t("editor.empty.title")}
        body={t("editor.empty.body")}
        action={
          <Button variant="primary" onClick={() => go("review")}>
            {t("editor.empty.action")}
          </Button>
        }
      />
    </div>
  );
}

/** An info toast (the editor's quiet notes: nothing to split, the project was rebuilt). */
function info(key: string): void {
  useApp.getState().toastShow({ tone: "info", msg: { key } });
}

/**
 * The editor screen: loads the open scan's project and lays out the panels around the timeline.
 * While the engine is stopped or starting, the app's engine banner (with Restart) shows over the
 * editor and the editor is greyed out and inert, as on every other screen (App.tsx Frame).
 */
export function EditorScreen() {
  const { t, lang } = useT();
  const jobId = useApp((s) => s.jobId);
  const epoch = useApp((s) => s.epoch);
  const down = useApp((s) => s.booted && (s.engine.state === "stopped" || s.engine.state === "starting"));
  const status = useEditor((s) => s.status);
  const error = useEditor((s) => s.error);
  const notice = useEditor((s) => s.notice);
  const root = useRef<HTMLDivElement>(null);
  const flush = useCallback(() => {
    void useEditor.getState().flushSave();
  }, []);

  useEffect(() => {
    if (root.current) root.current.inert = down;
    if (down) useEditor.getState().pause();
  }, [down]);

  // The saved project could not be read and was rebuilt from the kept clips (a backup was kept):
  // say so once.
  useEffect(() => {
    if (notice !== "rebuilt") return;
    info("editor.notice.rebuilt");
    useEditor.getState().clearNotice();
  }, [notice]);

  // Open the scan's project; again when the engine is back after a stop (epoch).
  useEffect(() => {
    if (jobId) void useEditor.getState().load(jobId);
  }, [jobId, epoch]);
  // T5: imported files, SFX, speech and loudness once the project is ready (again after a restart).
  useEffect(() => {
    if (jobId && status === "ready") void refreshAudioCtx(jobId);
  }, [jobId, epoch, status]);
  // Playback stops when the editor closes.
  useEffect(() => () => useEditor.getState().pause(), []);
  useSaveOnExit(flush);
  useEditorKeys({ onNoSplit: () => info("editor.split.none"), off: down, onTransitionAdded: transitionAdded, onTransitionRefused: transitionRefused });

  // Transitions removed because their clips no longer touch (a delete, a move, a trim): one toast
  // that counts them, with Undo for 5 s when the edit that dropped them can be undone.
  const droppedSeq = useEditor((s) => s.dropped.seq);
  useEffect(() => {
    if (!droppedSeq) return;
    const d = useEditor.getState().dropped;
    if (d.n <= 0) return;
    useApp.getState().toastShow({
      tone: "info",
      msg: { key: "editor.trans.dropped", params: { n: d.n } },
      action: d.undo ? { label: { key: "editor.undo" }, run: () => useEditor.getState().undo() } : undefined,
      ms: 5000,
    });
  }, [droppedSeq]);

  let body: ReactNode;
  if (!jobId || status === "empty") body = <NothingKept />;
  else if (status === "error") body = <LoadError code={error?.code ?? "INTERNAL"} onRetry={() => void useEditor.getState().load(jobId)} />;
  else if (status !== "ready") body = <Skeleton />;
  else
    body = (
      <>
        <div className="ed-row">
          <MediaPanel />
          <Preview />
          <Inspector />
        </div>
        <Timeline />
      </>
    );

  // Keyboard users skip the top bar and the three panels (about 45 Tab stops) to the timeline.
  const skip = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    const el = document.getElementById(TIMELINE_ID);
    if (!el) return;
    // Marks the panel's focus as the skip link's (timeline.css draws its ring only then).
    el.dataset.skipped = "";
    const clear = () => {
      delete el.dataset.skipped;
      el.removeEventListener("blur", clear);
      el.removeEventListener("pointerdown", clear);
    };
    el.addEventListener("blur", clear);
    el.addEventListener("pointerdown", clear);
    el.focus();
  };

  return (
    <>
      <div ref={root} className={cx("ed", down && "is-down")} data-lang={lang}>
        {status === "ready" ? (
          <a className="ed-skip" href={`#${TIMELINE_ID}`} onClick={skip}>
            {t("editor.skipToTimeline")}
          </a>
        ) : null}
        <TopBar />
        {body}
      </div>
      <div className="ed-engine">
        <EngineBanner />
      </div>
    </>
  );
}
