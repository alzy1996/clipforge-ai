/**
 * The Shapes pane (docs/05 §9.1 UI contract): Arrow, Circle, Ring, Box and the Kill badge as tiles.
 * A click puts the shape at the playhead on a TEXT track (like a text) and selects it, so its card
 * opens in the inspector (colour, the kill badge's count, Move with keyframes).
 * `StickerGlyph` is the line drawing the tiles, the inspector and the timeline block share.
 */
import { cx } from "../components/ui";
import { useT } from "../i18n/useT";
import { STICKERS } from "./model/catalogT4";
import type { StickerShape } from "./model/types";
import { useEditor } from "./state";
import { addStickerTile } from "./t4store";

/** A sticker shape as a line drawing in `color` (currentColor by default). */
export function StickerGlyph({ shape, color = "currentColor", size = 40 }: { shape: StickerShape; color?: string; size?: number }) {
  const common = { fill: "none", stroke: color, strokeWidth: 2.4, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  let body;
  switch (shape) {
    case "arrow":
      body = <path d="M6 30 L30 10 M16 9 H31 V24" {...common} />;
      break;
    case "circle":
      body = <circle cx="20" cy="20" r="13" {...common} fill={color} fillOpacity={0.25} />;
      break;
    case "ring":
      body = <circle cx="20" cy="20" r="13" {...common} strokeWidth={3.4} />;
      break;
    case "box":
      body = <rect x="6" y="9" width="28" height="22" rx="3" {...common} />;
      break;
    default:
      body = (
        <>
          <rect x="5" y="9" width="30" height="22" rx="6" {...common} />
          <circle cx="15" cy="20" r="5" {...common} strokeWidth={1.8} />
          <path d="M15 13.5 V16 M15 24 V26.5 M8.5 20 H11 M19 20 H21.5" {...common} strokeWidth={1.8} />
          <path d="M25 16 L30 24 M30 16 L25 24" {...common} strokeWidth={1.8} />
        </>
      );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      {body}
    </svg>
  );
}

export function ShapesPane() {
  const { t } = useT();
  const current = useEditor((s) => {
    const it = s.selection.length === 1 ? s.project?.items.find((x) => x.id === s.selection[0]) : undefined;
    return it?.kind === "sticker" ? it.shape : null;
  });
  return (
    <div className="mp-pane sh-pane">
      <h2>{t("editor.rail.stickers")}</h2>
      <p>{t("editor.sticker.hint")}</p>
      <div className="ed-tiles sh-tiles">
        {STICKERS.map((s) => {
          const name = t(`editor.sticker.${s.id}`);
          return (
            <button
              key={s.id}
              type="button"
              className={cx("ed-tile tp-tile sh-tile", current === s.id && "is-current")}
              aria-pressed={current === s.id}
              aria-label={name}
              title={name}
              onClick={() => addStickerTile(s.id)}
            >
              <span className="ed-tile-pic tp-pic sh-pic" aria-hidden="true">
                <StickerGlyph shape={s.id} color={s.color} size={44} />
              </span>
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
