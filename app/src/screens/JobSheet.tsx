/**
 * S2 Job sheet: a 480-px side sheet (from the left in Arabic) after a drop. Reads the file
 * (vod.add), then: what to find, formats, 9:16 layout, mic track, caption language, output folder,
 * warnings, Start. What the user sets stays for the next scan (settings).
 */
import { FolderOpen, Info, Mic, MicOff, RotateCcw, TriangleExclamationPoint, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { LayoutCards } from "../components/LayoutCard";
import { MiddleText } from "../components/MiddleText";
import { Banner, Button, CodeLine, DelayedSpinner, Icon, IconButton, Segmented } from "../components/ui";
import { VodThumb } from "../components/VodThumb";
import { engine } from "../engine";
import { SETTINGS_KEYS, type CaptionLang, type Format, type Layout916, type Mode, type VodAddReply } from "../engine/types";
import { baseName, fmtClock, sizeMsg } from "../i18n/format";
import { errMsg, hasKey } from "../i18n/i18n";
import { useT } from "../i18n/useT";
import { getSetting, openVod, setSetting, startScan } from "../state/actions";
import { toastError } from "../state/engineSync";
import { useApp } from "../state/store";
import { useQuery } from "../state/useQuery";
import { gameKey } from "./HomeScreen";

interface Prefs {
  mode: Mode;
  formats: Format[];
  captionLang: CaptionLang;
  layout: Layout916;
  outDir: string;
  outDirDefault: boolean;
}

const MODES: Mode[] = ["skill", "funny", "both"];

async function loadPrefs(): Promise<Prefs> {
  const [mode, formats, cap, layout, out] = await Promise.all([
    getSetting<string>(SETTINGS_KEYS.mode),
    getSetting<string[]>(SETTINGS_KEYS.formats),
    getSetting<string>(SETTINGS_KEYS.captionLang),
    getSetting<string>(SETTINGS_KEYS.layout),
    getSetting<string>(SETTINGS_KEYS.outDir),
  ]);
  const fm = (Array.isArray(formats.value) ? formats.value : []).filter((f): f is Format => f === "16x9" || f === "9x16");
  return {
    mode: MODES.includes(mode.value as Mode) ? (mode.value as Mode) : "both",
    formats: fm.length ? fm : ["16x9", "9x16"],
    captionLang: cap.value === "en" || cap.value === "ar" ? cap.value : "auto",
    layout: layout.value === "C" ? "C" : "A",
    outDir: out.value ?? "",
    outDirDefault: out.isDefault,
  };
}

/**
 * true while a scroll box has more below its bottom edge: the footer then shows a line and a shadow,
 * so nothing (the output folder, the last control) hides under it unseen. Re-checked after every
 * render, on scroll and on resize.
 */
function useMoreBelow(ref: RefObject<HTMLElement | null>): boolean {
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
    check();
    el.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    return () => {
      el.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
    };
  });
  return more;
}

function Section({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return (
    <section className="grid gap-2" aria-labelledby={id}>
      <h3 id={id} className="t-meta font-semibold text-text-2">
        {title}
      </h3>
      {children}
    </section>
  );
}

export function JobSheet() {
  const { t, tx } = useT();
  const sheet = useApp((s) => s.sheet);
  const setSheet = useApp((s) => s.setSheet);
  const closeRef = useRef<HTMLButtonElement>(null);
  const close = () => setSheet(null);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !useApp.getState().confirm) setSheet(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setSheet]);

  if (!sheet) return null;
  const name = baseName(sheet.path);

  return (
    <div className="fixed inset-0 z-30">
      <div className="scrim" onClick={close} />
      <aside className="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
        <header className="flex items-start gap-3 border-b border-line p-4">
          <VodThumb path={sheet.reply?.thumb_path} />
          <div className="grid min-w-0 flex-1 gap-0.5">
            {/* One line, never split inside the name (owner review MUST-FIX 5). */}
            <h2 id="sheet-title" className="t-section">
              <MiddleText text={name} />
            </h2>
            {sheet.phase === "ready" && sheet.reply ? <Facts reply={sheet.reply} /> : null}
          </div>
          <IconButton ref={closeRef} icon={X} label={t("action.close")} onClick={close} />
        </header>

        {sheet.phase === "reading" ? (
          <div className="grid flex-1 place-content-center justify-items-center gap-3 p-6 text-text-2" role="status" aria-live="polite">
            <DelayedSpinner size={24} />
            <p>{t("sheet.reading")}</p>
          </div>
        ) : sheet.phase === "error" ? (
          <>
            <div className="flex-1 p-4">
              <Banner tone={sheet.error?.code === "VOD_STILL_RECORDING" ? "warn" : "error"}>
                <p>{tx(errMsg(sheet.error))}</p>
                {sheet.error?.code === "VOD_UNREADABLE" ? <p className="text-text-2">{t("sheet.convertHint")}</p> : null}
                <CodeLine code={sheet.error?.code} />
              </Banner>
            </div>
            <footer className="flex items-center gap-3 border-t border-line p-4">
              {sheet.error?.code === "VOD_STILL_RECORDING" ? (
                <>
                  <Button variant="primary" icon={RotateCcw} onClick={() => void openVod(sheet.path)}>
                    {t("action.tryAgain")}
                  </Button>
                  <div className="flex-1" />
                  <Button variant="ghost" onClick={close}>
                    {t("action.close")}
                  </Button>
                </>
              ) : (
                <Button onClick={close}>{t("action.close")}</Button>
              )}
            </footer>
          </>
        ) : sheet.reply ? (
          <SheetForm reply={sheet.reply} onClose={close} />
        ) : null}
      </aside>
    </div>
  );
}

function Facts({ reply }: { reply: VodAddReply }) {
  const { t, tx } = useT();
  const p = reply.probe;
  const fps = p.fps ? Math.round((p.fps[0] / p.fps[1]) * 100) / 100 : null;
  const facts = t("sheet.facts", {
    length: fmtClock(p.duration_s),
    res: `${p.width}×${p.height}`,
    fps: fps ?? "?",
    size: tx(sizeMsg(p.size_bytes)),
  });
  const g = reply.game;
  const known = g.id && g.id !== "generic" && hasKey(`game.${g.id}`);
  const detected = known
    ? t(g.source === "filename" ? "sheet.detected.filename" : g.source === "folder" ? "sheet.detected.folder" : "sheet.detected.other", {
        game: t(gameKey(g.id)),
      })
    : t("sheet.detected.none");
  return (
    <>
      <p className="t-meta num text-text-2">{facts}</p>
      <p className="t-meta text-text-2">{detected}</p>
    </>
  );
}

function SheetForm({ reply, onClose }: { reply: VodAddReply; onClose: () => void }) {
  const { t } = useT();
  const prefs = useQuery(loadPrefs, []);
  const p = prefs.data;
  const noAudio = reply.tracks.length === 0 || reply.warnings.includes("warn.no_audio");

  const [mode, setMode] = useState<Mode | null>(null);
  const [formats, setFormats] = useState<Format[] | null>(null);
  const [layout, setLayout] = useState<Layout916 | null>(null);
  const [capLang, setCapLang] = useState<CaptionLang | null>(null);
  const [outDir, setOutDir] = useState<{ path: string; isDefault: boolean } | null>(null);
  const [starting, setStarting] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const more = useMoreBelow(body);

  const modeV: Mode = noAudio ? "skill" : (mode ?? p?.mode ?? "both");
  const formatsV = formats ?? p?.formats ?? ["16x9", "9x16"];
  const layoutV = layout ?? p?.layout ?? "A";
  const capV = capLang ?? p?.captionLang ?? "auto";
  const outV = outDir ?? (p ? { path: p.outDir, isDefault: p.outDirDefault } : null);
  const soft = reply.probe.height > 0 && reply.probe.height < 1080;
  const notes = reply.warnings.filter((w) => w !== "warn.low_res_916" && w !== "warn.no_audio" && hasKey(w));

  const toggleFormat = (f: Format, on: boolean) => {
    const next = on ? [...new Set([...formatsV, f])] : formatsV.filter((x) => x !== f);
    setFormats((["16x9", "9x16"] as Format[]).filter((x) => next.includes(x)));
  };

  const changeFolder = async () => {
    try {
      const picked = await engine().transport.pickFolder();
      if (!picked) return;
      await setSetting(SETTINGS_KEYS.outDir, picked);
      setOutDir({ path: picked, isDefault: false });
    } catch (e) {
      toastError(e);
    }
  };

  const start = async () => {
    setStarting(true);
    const id = await startScan(reply.vod_id, { mode: modeV, formats: formatsV, captionLang: capV, layout: layoutV });
    if (!id) setStarting(false);
  };

  return (
    <>
      <div ref={body} className="grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4">
        {reply.existing ? (
          <Banner tone="info" icon={Info}>
            <p>{t("sheet.existing")}</p>
          </Banner>
        ) : null}

        <Section id="sh-find" title={t("sheet.find")}>
          <Segmented
            label={t("sheet.find")}
            value={modeV}
            onChange={setMode}
            options={MODES.map((m) => ({ value: m, label: t(`mode.${m}`), disabled: noAudio && m !== "skill" }))}
          />
          {noAudio ? (
            <p className="flex items-start gap-2 text-text-2">
              <Icon as={TriangleExclamationPoint} size={18} className="mt-0.5 text-warn" />
              {t("sheet.findNoAudio")}
            </p>
          ) : null}
        </Section>

        <Section id="sh-formats" title={t("sheet.formats")}>
          <div className="grid gap-1">
            {(["16x9", "9x16"] as Format[]).map((f) => (
              <label key={f} className="chk">
                <input type="checkbox" checked={formatsV.includes(f)} onChange={(e) => toggleFormat(f, e.target.checked)} />
                <span className="font-semibold ltr">{t(`format.${f}`)}</span>
                <span className="text-text-2">{t(`format.${f}.hint`)}</span>
              </label>
            ))}
          </div>
          {!formatsV.length ? <p className="font-semibold text-error-text">{t("sheet.formatsNone")}</p> : null}
        </Section>

        {formatsV.includes("9x16") ? (
          <Section id="sh-layout" title={t("sheet.layout")}>
            <LayoutCards value={layoutV} onChange={setLayout} />
            {soft ? (
              <p className="flex items-start gap-2 text-text-2">
                <Icon as={TriangleExclamationPoint} size={18} className="mt-0.5 text-warn" />
                {t("warn.soft916", { res: `${reply.probe.height}p` })}
              </p>
            ) : null}
          </Section>
        ) : null}

        <Section id="sh-mic" title={t("sheet.mic")}>
          <p className="flex items-center gap-2">
            <Icon as={reply.mic_track !== null ? Mic : MicOff} size={18} className="text-text-2" />
            {reply.mic_track !== null ? t("sheet.mic.found", { n: reply.mic_track + 1 }) : t("sheet.mic.none")}
          </p>
        </Section>

        <Section id="sh-cap" title={t("sheet.capLang")}>
          <Segmented
            label={t("sheet.capLang")}
            value={capV}
            onChange={setCapLang}
            options={(["auto", "en", "ar"] as CaptionLang[]).map((c) => ({ value: c, label: t(`capLang.${c}`) }))}
          />
        </Section>

        <Section id="sh-out" title={t("sheet.outDir")}>
          <div className="flex items-center gap-3">
            {/* A path is its own left-aligned LTR block, also in Arabic (owner review SHOULD-FIX 18). */}
            <p dir="ltr" className="min-w-0 flex-1 text-start text-[13px]">
              <span className="path">{outV?.path ?? "…"}</span>
            </p>
            {outV?.isDefault ? <span className="chip">{t("sheet.defaultTag")}</span> : null}
            <Button icon={FolderOpen} onClick={() => void changeFolder()}>
              {t("action.change")}
            </Button>
          </div>
        </Section>

      </div>

      {/* The warnings stay in view just above Start, whatever the window height (owner review SHOULD-FIX 3). */}
      {notes.length ? (
        <section
          className="foot-more grid max-h-[40%] flex-none gap-2 overflow-auto border-t border-line px-4 py-3"
          data-more={more}
          aria-labelledby="sh-notes"
        >
          <h3 id="sh-notes" className="t-meta font-semibold text-text-2">
            {t("sheet.notes")}
          </h3>
          <ul className="grid gap-1.5">
            {notes.map((w) => (
              <li key={w} className="flex items-start gap-2">
                <Icon as={TriangleExclamationPoint} size={18} className="mt-0.5 text-warn" />
                <span>{t(w, { height: reply.probe.height })}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <footer className="foot-more flex items-center gap-3 border-t border-line p-4" data-more={more && !notes.length}>
        <Button variant="primary" busy={starting} disabled={!formatsV.length || !p} onClick={() => void start()}>
          {starting ? t("sheet.starting") : t("action.start")}
        </Button>
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t("action.cancel")}
        </Button>
      </footer>
    </>
  );
}
