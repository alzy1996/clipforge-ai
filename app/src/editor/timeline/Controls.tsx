/**
 * The timeline's small controls: the Speed slider in the head row (T1 look: label, "1.5X" value,
 * a thin bar with a white knob) and the glass zoom pill at the bottom right of the tracks (−,
 * slider on a log scale, +, Fit, and the snap magnet).
 */
import { Magnet, Minus, Plus } from "lucide-react";
import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { useT } from "../../i18n/useT";
import { clampSpeed, itemById, SPEED_STEP } from "../model/ops";
import { ZOOM_MAX, ZOOM_MIN } from "../model/time";
import { SPEED_MAX, SPEED_MIN } from "../model/types";
import { useEditor, ZOOM_STEP } from "../state";
import { cssScale, speedNumber } from "./geometry";

/** "1.5X", "0.25X" (the T1 head value). */
const speedValue = (speed: number) => `${speedNumber(speed)}X`;

/** The selected media item's id and speed when exactly one media item is selected. */
function useSpeedTarget(): { id: string; speed: number; locked: boolean } | null {
  const id = useEditor((s) => (s.selection.length === 1 ? s.selection[0] : null));
  const item = useEditor((s) => (id && s.project ? itemById(s.project, id) : undefined));
  const locked = useEditor((s) => !!item && !!s.project?.tracks.find((t) => t.id === item.trackId)?.locked);
  return item && item.kind === "media" ? { id: item.id, speed: item.speed, locked } : null;
}

/** Head row: Speed label, value and slider for the one selected media item (disabled otherwise). */
export function SpeedControl() {
  const { t } = useT();
  const target = useSpeedTarget();
  const bar = useRef<HTMLDivElement>(null);
  const disabled = !target || target.locked;
  const speed = target?.speed ?? 1;
  const pct = ((speed - SPEED_MIN) / (SPEED_MAX - SPEED_MIN)) * 100;

  const setSpeed = (v: number) => {
    if (!target || disabled) return;
    useEditor.getState().setSpeed(target.id, clampSpeed(v), { coalesceKey: `speed:${target.id}` });
  };
  const fromPointer = (e: PointerEvent<HTMLDivElement>) => {
    const el = bar.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / cssScale(el) / el.offsetWidth));
    setSpeed(SPEED_MIN + f * (SPEED_MAX - SPEED_MIN));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = {
      ArrowLeft: speed - SPEED_STEP,
      ArrowDown: speed - SPEED_STEP,
      ArrowRight: speed + SPEED_STEP,
      ArrowUp: speed + SPEED_STEP,
      Home: SPEED_MIN,
      End: SPEED_MAX,
    };
    if (!(e.key in keys) || disabled) return;
    e.preventDefault();
    e.stopPropagation();
    setSpeed(keys[e.key]);
  };

  return (
    <div className="ed-speed tl-speed" aria-disabled={disabled || undefined} title={disabled ? t("editor.speed.pick") : undefined}>
      <span>{t("editor.speed")}</span>
      <b dir="ltr">{speedValue(speed)}</b>
      <div
        ref={bar}
        className="ed-slider"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={t("editor.speed")}
        aria-valuenow={speed}
        aria-valuemin={SPEED_MIN}
        aria-valuemax={SPEED_MAX}
        aria-valuetext={speedValue(speed)}
        aria-disabled={disabled || undefined}
        style={{ "--v": `${pct}%` } as CSSProperties}
        onKeyDown={onKey}
        // A mouse drag must not leave the slider focused: arrows, Home and End would then change the
        // speed instead of moving the playhead. Tab still focuses it for keyboard use.
        onMouseDown={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          if (disabled || e.button !== 0) return;
          blurField();
          e.currentTarget.setPointerCapture(e.pointerId);
          fromPointer(e);
        }}
        onPointerMove={(e) => {
          if (!disabled && e.currentTarget.hasPointerCapture(e.pointerId)) fromPointer(e);
        }}
      >
        <i style={{ left: `${pct}%` }} />
      </div>
    </div>
  );
}

const LOG_SPAN = Math.log(ZOOM_MAX / ZOOM_MIN);
/** Zoom (px per second) ↔ slider position 0 … 1000 on a log scale. */
export const zoomToPos = (z: number) => Math.round((Math.log(z / ZOOM_MIN) / LOG_SPAN) * 1000);
export const posToZoom = (pos: number) => ZOOM_MIN * Math.exp((pos / 1000) * LOG_SPAN);

/**
 * Commits and leaves a focused text or number field (the Inspector's Speed field) before a pointer
 * control changes the same value, so the field's old draft cannot win when it blurs later.
 */
function blurField() {
  const el = document.activeElement;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.blur();
}

/**
 * A native range keeps focus after a mouse drag, and then takes the arrow keys, Space and Delete
 * from the timeline. This gives focus back when the pointer is released, unless the range was
 * already focused from the keyboard.
 */
function releaseAfterPointer(e: PointerEvent<HTMLInputElement>) {
  const el = e.currentTarget;
  if (document.activeElement === el) return;
  const done = () => {
    window.removeEventListener("pointerup", done, true);
    window.removeEventListener("pointercancel", done, true);
    // After the browser's own pointerup handling, so the last value lands first.
    window.setTimeout(() => {
      if (document.activeElement === el) el.blur();
    }, 0);
  };
  window.addEventListener("pointerup", done, true);
  window.addEventListener("pointercancel", done, true);
}

/** The glass zoom pill: −, slider, +, Fit and the snap magnet. */
export function ZoomPill() {
  const { t } = useT();
  const zoom = useEditor((s) => s.zoom);
  const snapOn = useEditor((s) => s.snapOn);
  const ed = useEditor.getState;
  const noFocus = { onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault() };
  return (
    <div className="tl-zoom" role="group" aria-label={t("editor.zoom")}>
      <button type="button" className="ed-tool" aria-label={t("editor.zoomOut")} title={t("editor.zoomOut")} onClick={() => ed().setZoom(zoom / ZOOM_STEP)} {...noFocus}>
        <Minus size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <input
        type="range"
        className="tl-zoom-range"
        min={0}
        max={1000}
        step={1}
        value={zoomToPos(zoom)}
        aria-label={t("editor.zoom")}
        onPointerDown={releaseAfterPointer}
        onChange={(e) => ed().setZoom(posToZoom(Number(e.currentTarget.value)))}
      />
      <button type="button" className="ed-tool" aria-label={t("editor.zoomIn")} title={t("editor.zoomIn")} onClick={() => ed().setZoom(zoom * ZOOM_STEP)} {...noFocus}>
        <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button type="button" className="tl-fit" title={t("editor.fitHint")} onClick={() => ed().fit()} {...noFocus}>
        {t("editor.fit")}
      </button>
      <button
        type="button"
        className="ed-tool tl-magnet"
        aria-pressed={snapOn}
        aria-label={t("editor.snap")}
        title={t("editor.snap")}
        onClick={() => ed().toggleSnap()}
        {...noFocus}
      >
        <Magnet size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}
