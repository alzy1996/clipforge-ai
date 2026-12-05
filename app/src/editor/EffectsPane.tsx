/**
 * The Effects pane (docs/05 §9.1 UI contract): the T3 tile grid (.ed-tiles) with Camera shake, Blur,
 * Glow, RGB split and Facecam. Each tile shows the picture at the playhead with the effect on it;
 * a click puts the effect at the playhead on the FX track (made when missing) and selects it, so its
 * card opens in the inspector. Facecam makes a picture-in-picture copy of the clip and opens Crop mode
 * on it, then it sits top-right at 25 %.
 *
 * The tile pictures are a CSS stand-in for the effect on the current frame; the preview and the
 * export draw the real effect (preview/gl.ts, timeline.py).
 */
import { Crop } from "lucide-react";
import type { CSSProperties } from "react";
import { cx } from "../components/ui";
import { engine } from "../engine";
import { useT } from "../i18n/useT";
import { resolveFrame } from "./model/frame";
import { EFFECT_TILES } from "./model/catalogT4";
import type { Project } from "./model/types";
import { I } from "./parts";
import { useEditor, type EditorStore } from "./state";
import { addEffectTile, startFacecam } from "./t4store";

/** The clip picture at the playhead (its poster), or null in a gap. */
const framePictureOf = (s: EditorStore): string | null => {
  if (!s.project) return null;
  const clipId = resolveFrame(s.project, s.playhead).picture?.item.clipId ?? (s.project.items.find((x) => x.kind === "media") as { clipId?: string } | undefined)?.clipId;
  if (!clipId) return null;
  return s.clips.find((c) => c.id === clipId)?.thumb_path ?? null;
};

/** The picture at the playhead as a CSS url (shared by the Effects and Looks tiles). */
export function useFramePicture(): string | null {
  const path = useEditor(framePictureOf);
  return path ? engine().transport.mediaUrl(path) : null;
}

/** A tile picture: the frame (or a neutral gradient) with a CSS filter / transform on it. */
export function FramePic({ url, style, className, children }: { url: string | null; style?: CSSProperties; className?: string; children?: React.ReactNode }) {
  return (
    <span className={cx("ed-tile-pic tp-pic fx-pic", className)} aria-hidden="true">
      <span className="fx-img" style={{ ...(url ? { backgroundImage: `url("${url}")` } : null), ...style }} />
      {children}
    </span>
  );
}

const EFFECT_STYLE: Record<string, CSSProperties> = {
  shake: { transform: "scale(1.12) rotate(-2.5deg) translate(3%, -2%)" },
  blur: { filter: "blur(2.5px)", transform: "scale(1.06)" },
  glow: { filter: "brightness(1.18) contrast(1.12) saturate(1.1)" },
  rgbSplit: {},
};

export function EffectsPane() {
  const { t } = useT();
  const url = useFramePicture();
  const project = useEditor((s) => s.project) as Project;
  const selected = useEditor((s) => (s.selection.length === 1 ? s.project?.items.find((x) => x.id === s.selection[0]) : undefined));
  const current = selected?.kind === "effect" ? selected.fx : null;
  const fxLocked = project.tracks.some((tr) => tr.kind === "fx" && tr.locked) && !project.tracks.some((tr) => tr.kind === "fx" && !tr.locked);
  return (
    <div className="mp-pane fx-pane">
      <h2>{t("editor.rail.effects")}</h2>
      <p>{t("editor.fx.hint")}</p>
      {fxLocked ? <p className="in-note">{t("editor.fx.locked")}</p> : null}
      <div className="ed-tiles fx-tiles">
        {EFFECT_TILES.map((id) => {
          const name = t(`editor.fx.${id}`);
          const facecam = id === "facecam";
          return (
            <button
              key={id}
              type="button"
              className={cx("ed-tile tp-tile fx-tile", current === id && "is-current")}
              aria-pressed={facecam ? undefined : current === id}
              aria-label={facecam ? `${name}. ${t("editor.fx.facecam.what")}` : name}
              title={facecam ? t("editor.fx.facecam.what") : name}
              onClick={() => (facecam ? startFacecam() : addEffectTile(id))}
            >
              <FramePic url={url} style={EFFECT_STYLE[id]} className={`fx-pic-${id}`}>
                {id === "rgbSplit" ? (
                  <>
                    <span className="fx-img fx-split fx-split-r" style={url ? { backgroundImage: `url("${url}")` } : undefined} />
                    <span className="fx-img fx-split fx-split-c" style={url ? { backgroundImage: `url("${url}")` } : undefined} />
                  </>
                ) : null}
                {facecam ? (
                  <span className="fx-pip" style={url ? { backgroundImage: `url("${url}")` } : undefined}>
                    <I as={Crop} size={12} />
                  </span>
                ) : null}
              </FramePic>
              <span className="tp-name" aria-hidden="true">
                {name}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
