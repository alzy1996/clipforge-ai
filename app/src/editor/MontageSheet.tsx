/**
 * The Auto Montage options sheet (docs/05 §9.3), opened by the Auto Montage button in the top bar:
 * Music (an imported song / None) · Pace Calm (default) / Fast · Length All clips (default) / Fit to
 * the song · Start.
 *
 * Start calls the store's `applyAutoMontage` (one undo step). When the project has edits the store
 * answers "needsConfirm": the sheet closes and the confirm dialog asks "Replace your timeline? Undo
 * brings it back."; Replace runs it again with `confirm`. When done, a toast says so with Undo, and
 * when the song is shorter than the montage it says "The song ends at m:ss; the rest plays with game
 * sound." The options last used (or the open montage's) are the next defaults.
 *
 * States: EMPTY music (no imported song: None only, with Import music), "Fit to the song" disabled
 * without a song (the hint says why), BUSY (Start shows a spinner while words load). Panels mirror in
 * Arabic; song names are isolated.
 */
import { Music, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, IconButton, cx } from "../components/ui";
import { fmtClock } from "../i18n/format";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { ImportButton } from "./AudioPane";
import { srcRate } from "./model/time";
import type { AssetInfo, Ctx } from "./model/types";
import { I } from "./parts";
import { DEFAULT_MONTAGE_OPTS, useEditor, type AutoMontageOutcome, type MontageOpts } from "./state";
import "./montage.css";

type Pace = MontageOpts["pace"];
type Length = MontageOpts["length"];

/** Imported songs the montage can use: sound files on disk, by name. */
export function montageSongs(ctx: Ctx): AssetInfo[] {
  return Object.values(ctx.assets ?? {})
    .filter((a) => a.kind === "file" && a.media === "audio" && !a.missing)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * The options the sheet opens with: the last used, else the open montage's, else the defaults. A
 * song that is gone (removed or missing) becomes None; "Fit to the song" without a song becomes All.
 */
export function initialOpts(last: MontageOpts | null, montage: Pick<MontageOpts, "pace" | "length" | "music"> | undefined, songs: AssetInfo[]): MontageOpts {
  const base = last ?? (montage ? { pace: montage.pace, length: montage.length, music: montage.music } : DEFAULT_MONTAGE_OPTS);
  const music = base.music && songs.some((s) => s.id === base.music) ? base.music : null;
  return { pace: base.pace, length: music ? base.length : "all", music };
}

/** "The song ends at m:ss" from the frame the store gives (`songEnd`) and the project's rate. */
export function songEndClock(songEnd: number, rate: number): string {
  return fmtClock(rate > 0 ? songEnd / rate : 0);
}

/** The options Start was last pressed with (this session): the sheet's next defaults. */
let lastOpts: MontageOpts | null = null;

/** Runs Auto Montage with `opts` and tells the user what happened (asks first over an edited project). */
export async function runAutoMontage(opts: MontageOpts, confirm = false): Promise<AutoMontageOutcome> {
  const app = useApp.getState();
  const lang = app.lang;
  lastOpts = opts;
  const out = await useEditor.getState().applyAutoMontage({ ...opts, lang, confirm });
  if (out.state === "needsConfirm") {
    app.ask({
      title: { key: "editor.montage.confirm.title" },
      body: { key: "editor.montage.confirm.body" },
      confirmLabel: { key: "editor.montage.confirm.replace" },
      onConfirm: () => void runAutoMontage(opts, true),
    });
  } else if (out.state === "done") {
    const undo = { label: { key: "editor.undo" }, run: () => useEditor.getState().undo() };
    const p = useEditor.getState().project;
    if (out.songEnd !== null && p) {
      app.toastShow({ tone: "info", msg: { key: "editor.montage.songEnd", params: { time: songEndClock(out.songEnd, srcRate(p)) } }, action: undo, ms: 9000 });
    } else {
      app.toastShow({ tone: "ok", msg: { key: "editor.montage.done" }, action: undo });
    }
  } else if (out.state === "unchanged") {
    app.toastShow({ tone: "info", msg: { key: "editor.montage.unchanged" } });
  } else if (out.state === "noClips") {
    app.toastShow({ tone: "info", msg: { key: "editor.montage.noClips" } });
  }
  return out;
}

/** The sheet (rendered by the TopBar while `open`). */
export function MontageSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const back = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      back?.focus?.();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="mx-layer">
      <div className="scrim" onClick={onClose} />
      <div ref={ref} tabIndex={-1} className="mx-card am-card" role="dialog" aria-modal="true" aria-labelledby="am-title">
        <Body onClose={onClose} />
      </div>
    </div>
  );
}

function Body({ onClose }: { onClose: () => void }) {
  const { t } = useT();
  const ctx = useEditor((s) => s.ctx);
  const montage = useEditor((s) => s.project?.montage);
  const ready = useEditor((s) => s.status === "ready");
  const songs = useMemo(() => montageSongs(ctx), [ctx]);
  const [opts, setOpts] = useState<MontageOpts>(() => initialOpts(lastOpts, montage, songs));
  const [busy, setBusy] = useState(false);
  // A song removed while the sheet is open: back to None.
  const music = opts.music && songs.some((s) => s.id === opts.music) ? opts.music : null;
  const length: Length = music ? opts.length : "all";

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const out = await runAutoMontage({ ...opts, music, length });
      if (out.state !== "notReady") onClose();
    } finally {
      setBusy(false);
    }
  };

  const songRow = (id: string | null, name: string, dur: number | null) => {
    const on = music === id;
    return (
      <button
        key={id ?? "none"}
        type="button"
        role="radio"
        aria-checked={on}
        className={cx("am-song", on && "is-on")}
        onClick={() => setOpts((o) => ({ ...o, music: id, length: id ? o.length : "all" }))}
      >
        <span className="am-radio" aria-hidden="true" />
        {id ? <I as={Music} size={16} /> : null}
        <bdi className="am-song-name" title={name}>
          {name}
        </bdi>
        {dur !== null ? (
          <small className="am-dur" dir="ltr">
            {fmtClock(dur)}
          </small>
        ) : null}
      </button>
    );
  };

  return (
    <>
      <header className="mx-head">
        <h2 id="am-title">
          <I as={Sparkles} size={18} />
          {t("editor.autoMontage")}
        </h2>
        <IconButton icon={X} label={t("action.close")} onClick={onClose} />
      </header>
      <p className="mx-note">{t("editor.montage.intro")}</p>

      <section className="am-group" aria-labelledby="am-music">
        <span id="am-music" className="mx-label">
          {t("editor.montage.music")}
        </span>
        <div className="am-songs" role="radiogroup" aria-labelledby="am-music">
          {songRow(null, t("editor.montage.music.none"), null)}
          {songs.map((s) => songRow(s.id, s.name, s.duration))}
        </div>
        {!songs.length ? (
          <div className="am-empty">
            <span>{t("editor.montage.music.empty")}</span>
            <ImportButton kind="music" />
          </div>
        ) : null}
      </section>

      <Choice<Pace>
        id="am-pace"
        label={t("editor.montage.pace")}
        value={opts.pace}
        onChange={(pace) => setOpts((o) => ({ ...o, pace }))}
        options={[
          { value: "calm", label: t("editor.montage.pace.calm"), hint: t("editor.montage.pace.calm.hint") },
          { value: "fast", label: t("editor.montage.pace.fast"), hint: t("editor.montage.pace.fast.hint") },
        ]}
      />

      <Choice<Length>
        id="am-length"
        label={t("editor.montage.length")}
        value={length}
        onChange={(l) => setOpts((o) => ({ ...o, length: l }))}
        options={[
          { value: "all", label: t("editor.montage.length.all"), hint: t("editor.montage.length.all.hint") },
          {
            value: "fit",
            label: t("editor.montage.length.fit"),
            hint: music ? t("editor.montage.length.fit.hint") : t("editor.montage.length.fit.noSong"),
            disabled: !music,
          },
        ]}
      />

      <div className="mx-actions">
        <Button variant="ghost" onClick={onClose}>
          {t("action.cancel")}
        </Button>
        <Button variant="primary" icon={Sparkles} busy={busy} disabled={!ready} onClick={() => void start()}>
          {t("editor.montage.start")}
        </Button>
      </div>
    </>
  );
}

/** Two big choices in a row (radio buttons, 44 px+), each with its hint under it. */
function Choice<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: T;
  options: { value: T; label: string; hint: string; disabled?: boolean }[];
  onChange: (v: T) => void;
}) {
  return (
    <section className="am-group" aria-labelledby={id}>
      <span id={id} className="mx-label">
        {label}
      </span>
      <div className="am-choices" role="radiogroup" aria-labelledby={id}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={o.value === value}
            aria-disabled={o.disabled || undefined}
            className={cx("am-choice", o.value === value && "is-on", o.disabled && "is-off")}
            onClick={() => !o.disabled && onChange(o.value)}
          >
            <span className="am-choice-top">
              <span className="am-radio" aria-hidden="true" />
              <b>{o.label}</b>
            </span>
            <small>{o.hint}</small>
          </button>
        ))}
      </div>
    </section>
  );
}
