/**
 * The montage export card (docs/05 §8.8 "App side"), opened from the editor's Export menu and from
 * the "Exporting 42 %" chip on the Export button.
 *
 * - Setup: a checkbox per format, each with a still of the current frame in that aspect (the clip's
 *   picture in the plan's crop, the texts at that format's size and place), the folder, the 9:16 fill
 *   note and one primary button, Start. T6: no length cap (a long montage renders in chunks).
 * - Under way: "Preparing the text… 42 %", "Mixing the sound…", "Making 9:16… 42 %" (T6: "· part 3 of
 *   8" while a long montage renders in chunks), "Checking the files…", the whole bar, then a row per
 *   format with its own bar (waiting / its % / done), Cancel. Closing the card keeps the export going.
 * - Done: "Montage saved." with each file (loudness, peak) and Show in folder; in the browser demo the
 *   demo line instead. Failed / cancelled: the message with its next step, Export again.
 *
 * States: LOADING (the folder setting), ERROR (it would not load: Retry), EMPTY (no clip on the
 * timeline). Panels mirror in Arabic; the stills are pictures, never mirrored.
 */
import { CircleAlert, CircleCheck, FolderOpen, Square, SquareCheck, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Bar, Button, Empty, IconButton, Spinner, cx } from "../../components/ui";
import { engine } from "../../engine";
import { SETTINGS_KEYS, type Format } from "../../engine/types";
import { baseName, fmtPct } from "../../i18n/format";
import { errMsg } from "../../i18n/i18n";
import { useT } from "../../i18n/useT";
import { getSetting, setSetting, showInFolder } from "../../state/actions";
import { toastError } from "../../state/engineSync";
import { resolveFrame } from "../model/frame";
import { projectFrames } from "../model/ops";
import { PLAN_OUT, renderPlan, spanIndexAt, spanLayers, type LayerAt } from "../model/plan";
import { currentColorOf } from "../model/textAnim";
import { srcRate } from "../model/time";
import type { Aspect, TextItem } from "../model/types";
import { drawGraphics } from "../preview/graphics";
import { ensureFonts, layoutText, styleFor } from "../preview/textLayout";
import { useEditor } from "../state";
import "./export.css";
import { cancelMontage, startMontage } from "./exportTimeline";
import { isBusy, useMontage } from "./exportStore";

const FORMATS: Format[] = ["16x9", "9x16"];
/** Still size (CSS px): the long side. */
const STILL_LONG = 152;

/** The card (rendered by the editor's TopBar; shows while `open`). */
export function ExportSheet() {
  const { t, tx } = useT();
  const s = useMontage();
  const close = () => {
    if (isBusy(s.phase)) s.setOpen(false);
    else s.reset();
  };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!s.open) return;
    const back = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      back?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.open]);
  if (!s.open) return null;
  return (
    <div className="mx-layer">
      <div className="scrim" onClick={close} />
      <div ref={ref} tabIndex={-1} className="mx-card" role="dialog" aria-modal="true" aria-labelledby="mx-title">
        <header className="mx-head">
          <h2 id="mx-title">{t("editor.export.montage")}</h2>
          <IconButton icon={X} label={t("action.close")} onClick={close} />
        </header>
        {s.phase === "idle" ? <Setup /> : <Progress />}
        {s.phase === "done" && s.demo ? <p className="mx-note">{tx({ key: "editor.export.demoDone" })}</p> : null}
      </div>
    </div>
  );
}

/** Setup: formats with stills, folder, notes, Start. */
function Setup() {
  const { t } = useT();
  const frames = useEditor((s) => (s.project ? projectFrames(s.project) : 0));
  const [formats, setFormats] = useState<Format[]>(["16x9", "9x16"]);
  const [outDir, setOutDir] = useState<string | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    setLoadErr(false);
    getSetting<string>(SETTINGS_KEYS.outDir)
      .then((r) => live && setOutDir(r.value ?? ""))
      .catch(() => live && setLoadErr(true));
    return () => {
      live = false;
    };
  }, [tries]);

  if (!frames) {
    return <Empty title={t("editor.empty.title")} body={t("editor.preview.empty")} />;
  }
  if (loadErr) {
    return (
      <div className="mx-state" role="alert">
        <CircleAlert size={20} aria-hidden="true" />
        <span>{t("err.internal")}</span>
        <Button onClick={() => setTries((n) => n + 1)}>{t("action.retry")}</Button>
      </div>
    );
  }
  if (outDir === null) {
    return (
      <div className="mx-state" aria-busy="true">
        <Spinner size={20} />
      </div>
    );
  }
  const toggle = (f: Format) => setFormats((cur) => (cur.includes(f) ? cur.filter((x) => x !== f) : FORMATS.filter((x) => x === f || cur.includes(x))));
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
  return (
    <>
      <fieldset className="mx-formats">
        <legend>{t("editor.export.sheet.formats")}</legend>
        <div className="mx-format-row">
          {FORMATS.map((f) => {
            const on = formats.includes(f);
            return (
              <button key={f} type="button" role="checkbox" aria-checked={on} className={cx("mx-format", on && "is-on")} onClick={() => toggle(f)}>
                <FormatStill aspect={f} />
                <span className="mx-format-label">
                  {on ? <SquareCheck size={18} aria-hidden="true" /> : <Square size={18} aria-hidden="true" />}
                  <span>{t(f === "16x9" ? "format.16x9" : "format.9x16")}</span>
                </span>
                <small>{t(f === "16x9" ? "format.16x9.hint" : "format.9x16.hint")}</small>
              </button>
            );
          })}
        </div>
      </fieldset>
      <div className="mx-folder">
        <span className="mx-label">{t("editor.export.sheet.folder")}</span>
        <bdi className="mx-path" title={outDir}>
          {outDir}
        </bdi>
        <Button icon={FolderOpen} onClick={() => void changeFolder()}>
          {t("action.change")}
        </Button>
      </div>
      <ul className="mx-notes">
        <li>{t("editor.export.sheet.blurSoon")}</li>
      </ul>
      <div className="mx-actions">
        <Button variant="primary" disabled={!formats.length || !outDir} onClick={() => void startMontage(formats, outDir)}>
          {t("editor.export.sheet.start")}
        </Button>
      </div>
    </>
  );
}

/** Under way, done, failed or cancelled. */
function Progress() {
  const { t, tx } = useT();
  const s = useMontage();
  const busy = isBusy(s.phase);
  const fmtName = (f: Format | null) => (f ? t(f === "16x9" ? "format.16x9" : "format.9x16") : "");
  let line = "";
  if (s.phase === "preparing" || s.phase === "staging") line = t("editor.export.prepText", { pct: fmtPct(s.prepPct) });
  else if (s.phase === "queued") line = t("export.waiting");
  else if (s.phase === "running") {
    if (s.stage === "audio") line = t("editor.export.audio");
    else if (s.stage === "qc") line = t("editor.export.qc");
    else line = t("editor.export.video", { fmt: fmtName(s.format), pct: fmtPct(s.filePct) });
    if (s.stage === "video" && s.chunk && s.chunks) line = `${line} · ${t("editor.export.part", { n: s.chunk, total: s.chunks })}`;
  }
  const pct = s.phase === "preparing" || s.phase === "staging" ? s.prepPct : s.overallPct;
  const firstPath = s.files.find((f) => f.path)?.path ?? null;
  const errText = s.error ? (s.error.key.startsWith("err.") ? tx(errMsg(s.error)) : t(s.error.key, s.error.params)) : "";
  return (
    <div className="mx-progress" aria-live="polite">
      {busy ? (
        <>
          <p className="mx-line">{line}</p>
          <Bar pct={pct} label={line} />
          {s.phase === "running" && s.formats.length > 1 ? <FormatRows /> : null}
          <div className="mx-actions">
            <Button onClick={() => void cancelMontage()}>{t("action.cancel")}</Button>
          </div>
        </>
      ) : null}
      {s.phase === "done" ? (
        <p className="mx-line is-ok">
          <CircleCheck size={18} aria-hidden="true" />
          {t("editor.export.done")}
        </p>
      ) : null}
      {s.phase === "cancelled" ? <p className="mx-line">{t("export.cancelled")}</p> : null}
      {s.phase === "failed" && s.error ? (
        <p className="mx-line is-error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />
          <span>{errText}</span>
          <code className="mx-code">{t("err.code", { code: s.error.code })}</code>
        </p>
      ) : null}
      {s.files.length && !busy ? (
        <ul className="mx-files">
          {s.files.map((f) => (
            <li key={f.format} className={cx(!f.qc_pass && "is-error")}>
              {f.qc_pass ? <CircleCheck size={16} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />}
              <bdi className="mx-path">{f.path ? baseName(f.path) : fmtName(f.format)}</bdi>
              {f.lufs != null && f.true_peak_db != null ? (
                <small>{t("export.file.loudness", { lufs: `${f.lufs.toFixed(1)} LUFS`, tp: `${f.true_peak_db.toFixed(1)} dBTP` })}</small>
              ) : null}
              {f.rerendered ? <small className="mx-redo">{t("editor.export.rerendered")}</small> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {!busy ? (
        <div className="mx-actions">
          {s.phase === "done" && firstPath && !s.demo ? (
            <Button variant="primary" icon={FolderOpen} onClick={() => void showInFolder(firstPath)}>
              {t("editor.export.showFolder")}
            </Button>
          ) : (
            <Button variant={s.phase === "done" ? "default" : "primary"} onClick={() => useMontage.getState().reset()}>
              {s.phase === "done" ? t("action.close") : t("export.again")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** T6: one row per format while the export runs: its name, its own bar, and waiting / % / done. */
function FormatRows() {
  const { t } = useT();
  const s = useMontage();
  return (
    <ul className="mx-fmt-rows">
      {s.formats.map((f) => {
        const done = s.files.some((x) => x.format === f);
        const pct = done ? 100 : (s.formatPct[f] ?? 0);
        const name = t(f === "16x9" ? "format.16x9" : "format.9x16");
        const state = done ? t("editor.export.fmt.done") : s.format === f ? fmtPct(pct) : pct > 0 ? fmtPct(pct) : t("editor.export.fmt.waiting");
        return (
          <li key={f} className={cx(s.format === f && !done && "is-now", done && "is-done")}>
            <span className="mx-fmt-name">{name}</span>
            <Bar pct={pct} small label={`${name}: ${state}`} />
            <small className="mx-fmt-state">
              {done ? <CircleCheck size={14} aria-hidden="true" /> : null}
              {state}
            </small>
          </li>
        );
      })}
    </ul>
  );
}

/** The current frame in one aspect: the clip's picture in the plan's crop, the texts on top. */
function FormatStill({ aspect }: { aspect: Aspect }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const project = useEditor((s) => s.project);
  const ctx = useEditor((s) => s.ctx);
  const clips = useEditor((s) => s.clips);
  const playhead = useEditor((s) => s.playhead);
  const out = PLAN_OUT[aspect];
  const w = out.w >= out.h ? STILL_LONG : Math.round((STILL_LONG * out.w) / out.h);
  const h = out.w >= out.h ? Math.round((STILL_LONG * out.h) / out.w) : STILL_LONG;

  useEffect(() => {
    const c = canvas.current;
    if (!c || !project) return;
    let live = true;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    const g = c.getContext("2d");
    if (!g) return;
    const plan = renderPlan(project, ctx, out);
    const f = Math.min(Math.max(0, playhead), Math.max(0, plan.frames - 1));
    const i = spanIndexAt(plan, f);
    const layer = i >= 0 ? spanLayers(plan.video[i], f, plan.rate).find((l): l is LayerAt => l !== "black") : undefined;
    const thumb = layer ? (clips.find((x) => x.id === layer.clip)?.thumb_path ?? null) : null;
    const drawTexts = async () => {
      const texts = resolveFrame(project, f).texts as TextItem[];
      if (!texts.length) return;
      const full = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(out.w, out.h) : null;
      const fg = full?.getContext("2d");
      if (!full || !fg) return;
      const rate = srcRate(project);
      for (const it of texts) {
        await ensureFonts(styleFor(it, aspect).style, it.text);
        const lay = layoutText(it, aspect, out.w, out.h);
        if (lay) drawGraphics(fg, it, lay, f - it.start, rate, 1, { currentColor: currentColorOf(project, ctx, it) });
      }
      if (live) g.drawImage(full, 0, 0, c.width, c.height);
    };
    g.fillStyle = "#000";
    g.fillRect(0, 0, c.width, c.height);
    if (thumb && layer) {
      const img = new Image();
      img.onload = () => {
        if (!live) return;
        // The poster is the whole recording picture, smaller: scale the plan's crop to it.
        const sx = img.naturalWidth / plan.src.w;
        const sy = img.naturalHeight / plan.src.h;
        const cr = layer.crop;
        g.drawImage(img, cr.x * sx, cr.y * sy, cr.w * sx, cr.h * sy, 0, 0, c.width, c.height);
        void drawTexts();
      };
      img.onerror = () => void drawTexts();
      img.src = engine().transport.mediaUrl(thumb);
    } else void drawTexts();
    return () => {
      live = false;
    };
  }, [project, ctx, clips, playhead, aspect, out, w, h]);

  return <canvas ref={canvas} className="mx-still" style={{ width: w, height: h }} dir="ltr" aria-hidden="true" />;
}
