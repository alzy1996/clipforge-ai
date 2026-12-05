/**
 * T5 (docs/05 §9.2 UI contract): the Audio pane and the imported-file tiles of the Library.
 *
 * - Audio pane: "Import music" (the OS picker, sound files only); the user's own sound files as rows
 *   (44 px play button, name, length, waveform, 44 px "+" that puts it at the playhead); then the SFX
 *   made in code: whoosh, hit, riser, boom, 3 variants each, as tiles with a 44 px play button and a
 *   44 px add button. Rows and tiles drag onto an audio track. A file gone from disk is shown in red
 *   with "File missing" and cannot be added.
 * - `AssetTile`: an imported video or picture in the Library (All / Video / Image tabs).
 *
 * Adding goes through store.addAsset (model/audio.ts addAsset): a song comes in at the level that
 * sits it 12 LU under the game and ducked when the recording has a mic track; an SFX at 100 %.
 */
import { ArrowDownToLine, Film, Image as ImageGlyph, Pause, Play, Plus, TriangleAlert } from "lucide-react";
import { useMemo, useSyncExternalStore, type DragEvent } from "react";
import { cx, noMouseFocus } from "../components/ui";
import { engine } from "../engine";
import { fmtClock } from "../i18n/format";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { audition, importMedia, useAudioLib } from "./audioLibrary";
import { SFX_KINDS, SFX_VARIANTS, sfxId } from "./model/audio";
import type { AssetInfo, Ctx } from "./model/types";
import { I } from "./parts";
import { assetMedia, onAssetMedia } from "./preview/assetMedia";
import { useEditor } from "./state";
import { endClipDrag, startClipDrag } from "./timeline/dnd";
import { fakeBars, sampleWave, useWave } from "./timeline/wave";
import "./t5.css";

const ed = useEditor.getState;

/** Imported files of the editor's context, newest last, filtered by media. */
export function useFiles(media: readonly AssetInfo["media"][]): AssetInfo[] {
  const assets = useEditor((s) => s.ctx.assets);
  return useMemo(() => Object.values(assets ?? {}).filter((a) => a.kind === "file" && media.includes(a.media)), [assets, media]);
}

/** Puts an asset at the playhead (selects it); says why when it cannot. */
export function addAssetNow(a: AssetInfo): void {
  if (a.missing) {
    useApp.getState().toastShow({ tone: "warn", msg: { key: "editor.audio.missingHint" } });
    return;
  }
  if (ed().addAsset(a.id) === null) useApp.getState().toastShow({ tone: "info", msg: { key: "editor.audio.refused" } });
}

const dragAsset = (a: AssetInfo) => (e: DragEvent<HTMLElement>) => {
  if (a.missing) {
    e.preventDefault();
    return;
  }
  startClipDrag(e.dataTransfer, { clipId: a.id, as: a.media === "audio" ? "audio" : "media", asset: true });
};

/** The name shown for an asset: an SFX by its kind and variant ("Whoosh 2"), a file by its name. */
export function assetName(a: AssetInfo, t: (k: string, p?: Record<string, unknown>) => string): string {
  if (a.kind === "sfx" && a.sfxKind) return t("editor.sfx.name", { kind: t(`editor.sfx.${a.sfxKind}`), n: a.variant ?? 1 });
  return a.name;
}

/** The shown name of a source id (clip, file or SFX): SFX get their translated name. */
export function sourceLabel(ctx: Ctx, id: string, t: (k: string, p?: Record<string, unknown>) => string): string {
  const a = ctx.assets?.[id];
  if (a?.kind === "sfx") return assetName(a, t);
  return ctx.sources[id]?.name ?? id;
}

/** A 44 px play / stop button for an asset's sound. */
function PlayButton({ a, name }: { a: AssetInfo; name: string }) {
  const { t } = useT();
  const on = useAudioLib((s) => s.playing === a.id);
  const label = t(on ? "editor.audio.stop" : "editor.audio.play", { name });
  return (
    <button type="button" className={cx("au-play", on && "is-on")} aria-pressed={on} aria-label={label} title={label} disabled={a.missing} onClick={() => audition(a.id)} {...noMouseFocus}>
      <I as={on ? Pause : Play} size={18} />
    </button>
  );
}

/** A 44 px "+" that puts the asset at the playhead. */
function AddButton({ a, name, label }: { a: AssetInfo; name: string; label?: string }) {
  const { t } = useT();
  const text = a.missing ? t("editor.audio.missing") : t("editor.audio.add", { name });
  return (
    <button type="button" className="au-add" aria-label={text} title={text} aria-disabled={a.missing || undefined} onClick={() => addAssetNow(a)} {...noMouseFocus}>
      <I as={Plus} size={18} />
      {label ? <span dir="ltr">{label}</span> : null}
    </button>
  );
}

/** A small waveform of a whole file (its wave.json; sample bars in the fake engine). */
function RowWave({ a }: { a: AssetInfo }) {
  const fake = engine().transport.kind === "mock";
  const wave = useWave(a.id, fake);
  const n = 40;
  const bars = useMemo(() => (fake ? fakeBars(a.id, 0, n) : wave ? sampleWave(wave, 0, Math.max(0.01, a.duration), n) : null), [fake, wave, a.id, a.duration]);
  if (!bars) return <i className="au-flat" aria-hidden="true" />;
  return (
    <svg className="au-wave" viewBox={`0 0 ${n * 4} 24`} preserveAspectRatio="none" aria-hidden="true">
      {bars.map((h, i) => (
        <rect key={i} x={i * 4 + 0.5} y={12 - h * 11} width="2.4" height={Math.max(1, h * 22)} rx="1" />
      ))}
    </svg>
  );
}

/** One imported sound file: play, name + length + wave, add. */
function MusicRow({ a }: { a: AssetInfo }) {
  const { t } = useT();
  const name = a.name;
  return (
    <div className={cx("au-row", a.missing && "is-missing")} role="group" aria-label={t("editor.tile", { name, len: fmtClock(a.duration) })} draggable={!a.missing} onDragStart={dragAsset(a)} onDragEnd={endClipDrag}>
      <PlayButton a={a} name={name} />
      <span className="au-row-main">
        <span className="au-row-top">
          <bdi className="au-name" title={name}>
            {name}
          </bdi>
          <span className="au-len" dir="ltr">
            {fmtClock(a.duration)}
          </span>
        </span>
        {a.missing ? (
          <span className="au-missing">
            <I as={TriangleAlert} size={13} />
            {t("editor.audio.missing")}
          </span>
        ) : (
          <RowWave a={a} />
        )}
      </span>
      <AddButton a={a} name={name} />
    </div>
  );
}

/** One SFX variant: its number, play and add. */
function SfxTile({ a }: { a: AssetInfo }) {
  const { t } = useT();
  const name = assetName(a, t);
  return (
    <div className="au-sfx" role="group" aria-label={name} draggable onDragStart={dragAsset(a)} onDragEnd={endClipDrag}>
      <PlayButton a={a} name={name} />
      <AddButton a={a} name={name} label={String(a.variant ?? 1)} />
    </div>
  );
}

/** The Import music / Import button (spinner while asset.import runs). */
export function ImportButton({ kind, className }: { kind: "music" | "any"; className?: string }) {
  const { t } = useT();
  const busy = useAudioLib((s) => s.importing);
  return (
    <button type="button" className={cx("au-import", className)} aria-busy={busy || undefined} aria-disabled={busy || undefined} onClick={() => void importMedia(kind)} {...noMouseFocus}>
      <I as={ArrowDownToLine} size={17} />
      <span>{busy ? t("editor.import.busy") : t(kind === "music" ? "editor.audio.importMusic" : "editor.import")}</span>
    </button>
  );
}

const SOUND_MEDIA: AssetInfo["media"][] = ["audio"];

/** The Audio pane (see the file comment). */
export function AudioPane() {
  const { t } = useT();
  const songs = useFiles(SOUND_MEDIA);
  const assets = useEditor((s) => s.ctx.assets);
  return (
    <div className="mp-pane au-pane">
      <h2>{t("editor.audio.music")}</h2>
      <ImportButton kind="music" />
      {songs.length ? (
        <div className="au-rows">
          {songs.map((a) => (
            <MusicRow key={a.id} a={a} />
          ))}
        </div>
      ) : (
        <p className="mp-note">{t("editor.audio.noMusic")}</p>
      )}
      <h2 className="au-h2">{t("editor.audio.sfx")}</h2>
      <p className="mp-note">{t("editor.audio.sfxNote")}</p>
      {SFX_KINDS.map((k) => (
        <section key={k.id} className="au-kind" aria-label={t(`editor.sfx.${k.id}`)}>
          <h3>
            <bdi>{t(`editor.sfx.${k.id}`)}</bdi>
            <span>{t("editor.audio.secs", { s: k.dur_s })}</span>
          </h3>
          <div className="au-sfx-row">
            {Array.from({ length: SFX_VARIANTS }, (_, i) => {
              const a = assets?.[sfxId(k.id, i + 1)];
              return a ? <SfxTile key={a.id} a={a} /> : null;
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

/** An imported video or picture in the Library: its picture, name and length, "+" and drag. */
export function AssetTile({ a }: { a: AssetInfo }) {
  const { t } = useT();
  const proxy = useSyncExternalStore(onAssetMedia, () => assetMedia(a.id)?.proxy ?? null);
  const fake = engine().transport.kind === "mock";
  const pic = a.media === "image" && proxy && !fake ? engine().transport.mediaUrl(proxy) : null;
  const len = a.media === "image" ? "" : fmtClock(a.duration);
  const label = a.media === "image" ? a.name : t("editor.tile", { name: a.name, len });
  const add = a.missing ? t("editor.audio.missing") : t("editor.audio.add", { name: a.name });
  return (
    <div className={cx("ed-tile mp-tile au-tile", a.missing && "is-missing")} draggable={!a.missing} onDragStart={dragAsset(a)} onDragEnd={endClipDrag} role="group" aria-label={label}>
      <div className={cx("ed-tile-pic au-tile-pic", a.media === "image" && "is-image")} style={pic ? { backgroundImage: `url("${pic}")` } : undefined}>
        {a.missing ? <I as={TriangleAlert} size={20} /> : pic ? null : <I as={a.media === "image" ? ImageGlyph : Film} size={22} />}
      </div>
      {len ? (
        <span className="mp-len" dir="ltr" aria-hidden="true">
          {len}
        </span>
      ) : null}
      <button type="button" className="mp-add" aria-disabled={a.missing || undefined} aria-label={add} title={add} onClick={() => addAssetNow(a)} {...noMouseFocus}>
        <I as={Plus} size={16} />
      </button>
      <span className="mp-name" aria-hidden="true">
        <bdi>{a.missing ? t("editor.audio.missing") : a.name}</bdi>
      </span>
    </div>
  );
}
