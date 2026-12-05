/**
 * The editor's top bar (docs/05 §7.5) in the T1 look: brand · Home, Undo, Redo, Open, Duplicate ·
 * "Projects / <recording> ▾" and the save chip · Auto Montage, Settings, Export.
 *
 * Auto Montage (T6, docs/05 §9.3) opens its options sheet (MontageSheet.tsx).
 *
 * Open and the crumb open the same menu: the other finished scans to switch to (the project is
 * saved first) and "Start over" (asks first). Export lists "Export each kept clip" (the Export
 * screen) and "Export the montage" (the montage card, docs/05 §8.8). While a montage export runs the
 * Export button is a chip, "Exporting 42 %", that reopens its card.
 */
import {
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Copy,
  FolderOpen,
  LayoutGrid,
  Redo2,
  RotateCcw,
  Settings,
  Sparkles,
  Undo2,
  Upload,
} from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { Logo } from "../components/Logo";
import { Spinner, noMouseFocus } from "../components/ui";
import type { JobListRow } from "../engine/types";
import { baseName, dateMsgOrText, fmtPct } from "../i18n/format";
import { useT } from "../i18n/useT";
import { call } from "../state/actions";
import { toastError } from "../state/engineSync";
import { useApp } from "../state/store";
import { ExportSheet } from "./export/ExportSheet";
import { chipPct, isBusy, useMontage } from "./export/exportStore";
import { MontageSheet } from "./MontageSheet";
import { I, Tool, askStartOver, useMenu } from "./parts";
import { useEditor } from "./state";
import type { MenuEntry } from "./timeline/ContextMenu";

const ed = useEditor.getState;

/**
 * Saves the open project, then opens another scan's project. When the save keeps failing, asks
 * first: the unsaved changes stay with that scan in memory (the store's stash, PERSIST-2) and are
 * saved once the engine takes them, but closing the app before then loses them.
 */
async function switchTo(jobId: string): Promise<void> {
  await ed().flushSave();
  const go = () => useApp.getState().go("editor", jobId);
  if (ed().save.state !== "error") {
    go();
    return;
  }
  useApp.getState().ask({
    title: { key: "editor.switchUnsaved.title" },
    body: { key: "editor.switchUnsaved.body" },
    confirmLabel: { key: "editor.switchUnsaved.confirm" },
    onConfirm: go,
  });
}

/** The editor's top bar (see the file comment). */
export function TopBar() {
  const { t, tx, lang } = useT();
  const go = useApp((s) => s.go);
  const openSettings = useApp((s) => s.openSettings);
  const ready = useEditor((s) => s.status === "ready");
  const canUndo = useEditor((s) => s.status === "ready" && s.history.past.length > 0);
  const canRedo = useEditor((s) => s.status === "ready" && s.history.future.length > 0);
  const canDuplicate = useEditor((s) => s.status === "ready" && s.selection.length > 0);
  const vodPath = useEditor((s) => s.vod?.path ?? null);
  const jobId = useEditor((s) => s.jobId);
  const projects = useMenu();
  const exportMenu = useMenu();
  const asking = useRef(false);
  const name = vodPath ? baseName(vodPath) : "";
  const montageBusy = useMontage((s) => isBusy(s.phase));
  const montagePct = useMontage(chipPct);
  const [montageOpen, setMontageOpen] = useState(false);
  const closeMontage = useCallback(() => setMontageOpen(false), []);
  const openMontage = () => {
    const m = useMontage.getState();
    if (!isBusy(m.phase) && m.phase !== "idle") m.reset();
    useMontage.getState().setOpen(true);
  };

  const openProjects = async (el: HTMLElement) => {
    if (asking.current) return;
    asking.current = true;
    let jobs: JobListRow[] = [];
    try {
      jobs = (await call("job.list", {})).jobs;
    } catch (e) {
      toastError(e);
    } finally {
      asking.current = false;
    }
    const items: MenuEntry[] = jobs
      .filter((j) => j.status === "done")
      .map((j) => ({
        id: j.job_id,
        // Two scans of one recording differ by when they ran and what was kept.
        label: t("editor.project.entry", { name: j.vod_name, date: tx(dateMsgOrText(j.created_at, lang)), kept: t("home.kept", { n: j.kept }) }),
        icon: j.job_id === jobId ? Check : FolderOpen,
        disabled: j.job_id === jobId,
        onSelect: () => void switchTo(j.job_id),
      }));
    items.push({ id: "start-over", label: t("editor.startOver"), icon: RotateCcw, danger: true, disabled: !ready, onSelect: askStartOver });
    projects.open(el, t("editor.projects"), items);
  };

  const openExport = (el: HTMLElement) =>
    exportMenu.open(el, t("editor.export"), [
      { label: t("editor.export.clips"), icon: Upload, onSelect: () => go("export") },
      { label: t("editor.export.montage"), icon: Sparkles, disabled: !ready, onSelect: openMontage },
    ]);

  return (
    <header className="ed-top">
      <div className="ed-brand">
        <Logo size={30} />
        <div>
          <b>{t("app.name")}</b>
          <small>{t("editor.subtitle")}</small>
        </div>
      </div>
      <div className="ed-tools" role="toolbar" aria-label={t("editor.toolbar")}>
        <Tool icon={LayoutGrid} label={t("editor.home")} size={17} onClick={() => go("review")} />
        <Tool icon={Undo2} label={t("editor.undo")} size={17} disabled={!canUndo} onClick={() => ed().undo()} />
        <Tool icon={Redo2} label={t("editor.redo")} size={17} disabled={!canRedo} onClick={() => ed().redo()} />
        <Tool icon={FolderOpen} label={t("editor.open")} size={17} popup onClick={(el) => void openProjects(el)} />
        <Tool icon={Copy} label={t("editor.duplicate")} size={17} disabled={!canDuplicate} onClick={() => ed().duplicate()} />
      </div>
      <div className="ed-crumb">
        <span>{t("editor.projects")} /</span>
        <button type="button" aria-haspopup="menu" aria-label={`${t("editor.projects")}: ${name}`} title={name} onClick={(e) => void openProjects(e.currentTarget)}>
          <bdi>{name}</bdi>
          <I as={ChevronDown} size={16} />
        </button>
        {ready ? <SaveChip /> : null}
      </div>
      <div className="ed-right">
        <button
          type="button"
          className="ed-circle"
          aria-label={t("editor.autoMontage")}
          aria-haspopup="dialog"
          aria-expanded={montageOpen}
          title={t("editor.autoMontage")}
          disabled={!ready}
          onClick={() => setMontageOpen(true)}
          {...noMouseFocus}
        >
          <I as={Sparkles} size={19} />
        </button>
        <button
          type="button"
          className="ed-circle"
          aria-label={t("editor.settings")}
          title={t("editor.settings")}
          onClick={() => openSettings()}
          {...noMouseFocus}
        >
          <I as={Settings} size={19} />
        </button>
        {montageBusy ? (
          <button type="button" className="ed-export is-exporting" aria-haspopup="dialog" onClick={openMontage}>
            <Spinner size={16} />
            {t("editor.export.chip", { pct: fmtPct(montagePct) })}
          </button>
        ) : (
          <button type="button" className="ed-export" aria-haspopup="menu" onClick={(e) => openExport(e.currentTarget)}>
            <I as={Upload} size={18} />
            {t("editor.export")}
          </button>
        )}
      </div>
      {projects.node}
      {exportMenu.node}
      <ExportSheet />
      <MontageSheet open={montageOpen && ready} onClose={closeMontage} />
    </header>
  );
}

/** Saved / Saving… / Not saved + Retry, after the crumb. */
function SaveChip() {
  const { t } = useT();
  const state = useEditor((s) => s.save.state);
  if (state === "error") {
    return (
      <span className="tb-save is-error" role="status">
        <I as={CircleAlert} size={14} />
        {t("editor.save.error")}
        <button type="button" className="tb-retry" onClick={() => void ed().flushSave()}>
          {t("action.retry")}
        </button>
      </span>
    );
  }
  const saving = state === "saving" || state === "dirty";
  return (
    <span className="tb-save" role="status">
      {saving ? <Spinner size={12} /> : <I as={CircleCheck} size={14} />}
      {saving ? t("editor.save.saving") : t("editor.save.saved")}
    </span>
  );
}
