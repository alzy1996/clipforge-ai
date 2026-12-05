/**
 * The Looks pane (docs/05 §9.1 UI contract): None plus the 10 colour looks as tiles on the picture
 * at the playhead. A click puts the look on the selected clip (else the MEDIA 1 clip under the
 * playhead) and opens its Colour tab, where strength, exposure, contrast and saturation are set.
 *
 * The tile pictures are a CSS stand-in for each look; the preview and the export use the real
 * 33³ LUTs (data/looks/<id>.cube).
 */
import { useT } from "../i18n/useT";
import { cx } from "../components/ui";
import { LOOKS } from "./model/catalogT4";
import { pictureTarget } from "./t4ui";
import { useEditor } from "./state";
import { applyLook } from "./t4store";
import { FramePic, useFramePicture } from "./EffectsPane";

/** A CSS stand-in for each look on a tile. */
export const LOOK_FILTER: Record<string, string> = {
  warm: "sepia(0.28) saturate(1.2) hue-rotate(-8deg)",
  cool: "saturate(1.05) hue-rotate(14deg) brightness(1.03)",
  tealOrange: "contrast(1.12) saturate(1.35) hue-rotate(-10deg)",
  vivid: "saturate(1.65) contrast(1.08)",
  matte: "contrast(0.82) brightness(1.1) saturate(0.85)",
  noir: "grayscale(1) contrast(1.3)",
  bleach: "saturate(0.45) contrast(1.25)",
  sunset: "sepia(0.4) saturate(1.5) hue-rotate(-18deg)",
  night: "brightness(0.72) hue-rotate(28deg) saturate(0.8)",
  helldiver: "contrast(1.22) saturate(1.25) sepia(0.2)",
};

export function LooksPane() {
  const { t } = useT();
  const url = useFramePicture();
  const current = useEditor((s) => {
    if (!s.project) return undefined;
    const it = pictureTarget(s.project, s.selection, s.playhead);
    return it ? (it.color?.look ?? null) : undefined;
  });
  const tiles: (string | null)[] = [null, ...LOOKS.map((l) => l.id)];
  return (
    <div className="mp-pane lk-pane">
      <h2>{t("editor.rail.looks")}</h2>
      <p>{t("editor.look.hint")}</p>
      <div className="ed-tiles lk-tiles">
        {tiles.map((id) => {
          const name = t(id === null ? "editor.look.none" : `editor.look.${id}`);
          const on = current !== undefined && current === id;
          return (
            <button
              key={id ?? "none"}
              type="button"
              className={cx("ed-tile tp-tile lk-tile", on && "is-current")}
              aria-pressed={on}
              aria-label={name}
              title={name}
              onClick={() => applyLook(id)}
            >
              <FramePic url={url} style={id ? { filter: LOOK_FILTER[id] } : undefined} />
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
