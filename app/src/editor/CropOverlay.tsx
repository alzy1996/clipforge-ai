/**
 * Crop mode (docs/05 §9.1 UI contract), drawn over the preview's frame while t4store's `cropId` is
 * set: the clip's whole picture, the part cut away dimmed, a box with handles on its edges and
 * corners (44 px each) and the box itself to move it. Texts are dimmed and cannot be pressed
 * (editor CSS .pv.is-cropping); only the Done pill shows. Esc, Enter or Done leaves; so does another
 * selection. Each drag is one undo step. The crop handles win over a text's grip (they sit above).
 *
 * The picture shown is the clip's poster: the model's crop is in shares of the source, so the box
 * maps 1:1 onto the frame here whatever the clip's place and size in the montage.
 */
import { Check } from "lucide-react";
import { useEffect, useRef, type PointerEvent } from "react";
import { engine } from "../engine";
import { useT } from "../i18n/useT";
import { itemById } from "./model/ops";
import { I } from "./parts";
import { COALESCE, useEditor } from "./state";
import { useT4Ui } from "./t4store";
import { NO_CROP, dragCrop, type CropGrip } from "./t4ui";
import type { CropRect } from "./model/types";

const GRIPS: CropGrip[] = ["tl", "t", "tr", "r", "br", "b", "bl", "l"];

/** The crop box and handles over the frame (inside .pv-frame). */
export function CropLayer() {
  const { t } = useT();
  const id = useT4Ui((s) => s.cropId);
  const close = useT4Ui((s) => s.closeCrop);
  const item = useEditor((s) => (id && s.project ? itemById(s.project, id) : undefined));
  const selected = useEditor((s) => (id ? s.selection.includes(id) : false));
  const thumb = useEditor((s) => (item && "clipId" in item ? (s.clips.find((c) => c.id === item.clipId)?.thumb_path ?? null) : null));
  const layer = useRef<HTMLDivElement>(null);
  const drag = useRef<{ grip: CropGrip; x: number; y: number; start: CropRect; pointerId: number } | null>(null);
  const picture = item && (item.kind === "media" || item.kind === "still") ? item : null;

  // Gone, not a picture, or no longer selected: Crop mode ends.
  useEffect(() => {
    if (id && (!picture || !selected)) close();
  }, [id, picture, selected, close]);

  // Esc / Enter leave (before the editor's own keys see them).
  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && e.key !== "Enter") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [id, close]);

  if (!id || !picture) return null;
  const c = picture.crop ?? NO_CROP;
  const url = thumb ? engine().transport.mediaUrl(thumb) : null;

  const onDown = (e: PointerEvent<HTMLElement>) => {
    const grip = (e.target as HTMLElement).closest<HTMLElement>("[data-grip]")?.dataset.grip as CropGrip | undefined;
    if (!grip || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { grip, x: e.clientX, y: e.clientY, start: c, pointerId: e.pointerId };
  };
  const onMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    const el = layer.current;
    if (!d || d.pointerId !== e.pointerId || !el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const next = dragCrop(d.start, d.grip, (e.clientX - d.x) / r.width, (e.clientY - d.y) / r.height);
    useEditor.getState().setCrop(picture.id, next, COALESCE.crop(picture.id));
  };
  const onUp = (e: PointerEvent<HTMLElement>) => {
    if (drag.current?.pointerId === e.pointerId) drag.current = null;
  };
  const pct = (x: number) => `${x * 100}%`;
  return (
    <div
      ref={layer}
      className="cr-layer"
      role="group"
      aria-label={t("editor.crop.mode")}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <div className="cr-pic" style={url ? { backgroundImage: `url("${url}")` } : undefined} />
      <i className="cr-dim" style={{ left: 0, top: 0, right: 0, height: pct(c.t) }} />
      <i className="cr-dim" style={{ left: 0, bottom: 0, right: 0, height: pct(c.b) }} />
      <i className="cr-dim" style={{ left: 0, top: pct(c.t), bottom: pct(c.b), width: pct(c.l) }} />
      <i className="cr-dim" style={{ right: 0, top: pct(c.t), bottom: pct(c.b), width: pct(c.r) }} />
      <div className="cr-box" data-grip="move" style={{ left: pct(c.l), top: pct(c.t), right: pct(c.r), bottom: pct(c.b) }} title={t("editor.crop.move")}>
        {GRIPS.map((g) => (
          <span key={g} className={`cr-grip cr-${g}`} data-grip={g} aria-hidden="true">
            <i />
          </span>
        ))}
      </div>
    </div>
  );
}

/** The Done pill (outside the frame, in the panel): the only pill in Crop mode. */
export function CropDone() {
  const { t } = useT();
  const id = useT4Ui((s) => s.cropId);
  const close = useT4Ui((s) => s.closeCrop);
  if (!id) return null;
  return (
    <div className="ed-glass cr-done" role="group" aria-label={t("editor.crop.mode")}>
      <span className="cr-say">{t("editor.crop.say")}</span>
      <button type="button" className="cr-done-btn" onClick={close}>
        <I as={Check} size={16} />
        {t("editor.crop.done")}
      </button>
    </div>
  );
}
