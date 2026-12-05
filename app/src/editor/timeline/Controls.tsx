/**
 * The timeline's small controls: the Speed slider in the head row (T1 look: label, "1.5X" value,
 * a thin bar with a white knob), the glass zoom pill at the bottom right of the tracks (−,
 * slider on a log scale, +, Fit, and the snap magnet), and the Speed tab's speed curve (T4).
 */
import { Magnet, Minus, Plus } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { useT } from "../../i18n/useT";
import { clampSpeed, itemById, SPEED_STEP } from "../model/ops";
import { ZOOM_MAX, ZOOM_MIN } from "../model/time";
import { RAMP_MAX_POINTS, SPEED_MAX, SPEED_MIN, type MediaItem, type RampPoint } from "../model/types";
import { rampCurve } from "../model/timeMap";
import { fmtClock as fmtSec } from "../../i18n/format";
import { addRampPoint, curvePoints, moveRampPoint, rampSpan, removeRampPoint, shareToSpeed, speedToShare, stepSpeed } from "../t4ui";
import { useEditor, ZOOM_STEP } from "../state";
import { cssScale, speedNumber } from "./geometry";

/** "1.5X", "0.25X" (the T1 head value). */
const speedValue = (speed: number) => `${speedNumber(speed)}X`;

/** The selected media item's id and speed when exactly one media item is selected. */
function useSpeedTarget(): { id: string; speed: number; locked: boolean } | null {
  const id = useEditor((s) => (s.selection.length === 1 ? s.selection[0] : null));
  const item = useEditor((s) => (id && s.project ? itemById(s.project, id) : undefined));
  const locked = useEditor((s) => !!item && !!s.project?.tracks.find((t) => t.id === item.trackId)?.locked);
  // A ramped clip's speed is set on its curve (Speed tab), not here.
  return item && item.kind === "media" && !item.ramp ? { id: item.id, speed: item.speed, locked } : null;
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

/** The curve's height (px) and its inner padding. */
const CURVE_H = 132;
const PAD = 10;
const GRID = [4, 2, 1, 0.5, 0.25];

/**
 * The Speed tab's curve (docs/05 §9.1): the clip's source from left to right, speed up the side on a
 * log scale (0.25× … 4×, 1× in the middle), at most 32 points. Press the line to add a point and drag
 * it; drag a point; double-click a point (or Delete on it) to remove it. Arrow keys on a point: ↑ ↓
 * speed, ← → move it. A clip without a ramp shows its constant speed as a flat line. Each drag is one
 * undo step. Time runs left to right in Arabic too (like the timeline).
 */
export function SpeedCurve({ item, disabled }: { item: MediaItem; disabled?: boolean }) {
  const { t } = useT();
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(240);
  const drag = useRef<{ i: number; pointerId: number } | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setW((cur) => (el.clientWidth > 0 && cur !== el.clientWidth ? el.clientWidth : cur));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const span = rampSpan(item);
  const pts = useMemo(() => curvePoints(item), [item]);
  const ramped = !!item.ramp;
  const iw = Math.max(1, w - 2 * PAD);
  const ih = CURVE_H - 2 * PAD;
  const xOf = (src: number) => PAD + ((src - span.a) / Math.max(1e-9, span.b - span.a)) * iw;
  const yOf = (speed: number) => PAD + speedToShare(speed) * ih;
  const path = useMemo(() => {
    const v = rampCurve(pts);
    const n = Math.max(8, Math.round(iw / 3));
    let d = "";
    for (let k = 0; k <= n; k++) {
      const u = span.a + ((span.b - span.a) * k) / n;
      d += `${k ? "L" : "M"}${(PAD + (k / n) * iw).toFixed(1)} ${(PAD + speedToShare(v(u)) * ih).toFixed(1)}`;
    }
    return d;
  }, [pts, iw, ih, span.a, span.b]);

  const commit = (next: RampPoint[] | null) => {
    useEditor.getState().setRamp(item.id, next, `ramp:${item.id}`);
  };
  const at = (e: PointerEvent<Element>) => {
    const el = box.current!;
    const r = el.getBoundingClientRect();
    const sc = cssScale(el);
    const x = (e.clientX - r.left) / sc;
    const y = (e.clientY - r.top) / sc;
    return { src: span.a + ((x - PAD) / iw) * (span.b - span.a), speed: shareToSpeed((y - PAD) / ih) };
  };
  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    if (disabled || e.button !== 0) return;
    blurField();
    const hit = (e.target as Element).closest<SVGElement>("[data-pt]");
    let i = hit ? Number(hit.dataset.pt) : -1;
    if (i < 0) {
      const p = at(e);
      const next = addRampPoint(pts, span, p.src, p.speed);
      if (!next) return;
      i = next.findIndex((q) => Math.abs(q.src - Math.min(span.b, Math.max(span.a, Math.round(p.src * 1000) / 1000))) < 1e-9);
      commit(next);
    }
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { i, pointerId: e.pointerId };
    setFocus(i);
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const live = useEditor.getState().project?.items.find((x) => x.id === item.id);
    const cur = curvePoints(live?.kind === "media" ? live : item);
    const p = at(e);
    commit(moveRampPoint(cur, d.i, span, p.src, p.speed));
  };
  const onUp = (e: PointerEvent<SVGSVGElement>) => {
    if (drag.current?.pointerId === e.pointerId) drag.current = null;
  };
  const remove = (i: number) => {
    const next = removeRampPoint(pts, i);
    if (next) commit(next);
  };
  const onKey = (i: number) => (e: KeyboardEvent<SVGElement>) => {
    if (disabled) return;
    const p = pts[i];
    const nudge = (span.b - span.a) / 50;
    let next: RampPoint[] | null = null;
    if (e.key === "ArrowUp") next = moveRampPoint(pts, i, span, p.src, stepSpeed(p.speed, 1));
    else if (e.key === "ArrowDown") next = moveRampPoint(pts, i, span, p.src, stepSpeed(p.speed, -1));
    else if (e.key === "ArrowLeft") next = moveRampPoint(pts, i, span, p.src - nudge, p.speed);
    else if (e.key === "ArrowRight") next = moveRampPoint(pts, i, span, p.src + nudge, p.speed);
    else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      remove(i);
      return;
    } else return;
    e.preventDefault();
    e.stopPropagation();
    commit(next);
  };

  return (
    <div ref={box} className={`sc-curve${disabled ? " is-off" : ""}`} dir="ltr">
      <svg
        width={w}
        height={CURVE_H}
        viewBox={`0 0 ${w} ${CURVE_H}`}
        role="group"
        aria-label={t("editor.ramp.curve")}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        {GRID.map((g) => (
          <g key={g} aria-hidden="true">
            <line x1={PAD} x2={w - PAD} y1={yOf(g)} y2={yOf(g)} className={g === 1 ? "sc-one" : "sc-grid"} />
            <text x={PAD + 2} y={yOf(g) - 3} className="sc-label">
              {g}×
            </text>
          </g>
        ))}
        <path d={path} className="sc-line" aria-hidden="true" />
        {pts.map((p, i) => (
          <circle
            key={i}
            data-pt={i}
            cx={xOf(p.src)}
            cy={yOf(p.speed)}
            r={focus === i ? 7 : 6}
            className={`sc-pt${ramped ? "" : " is-flat"}`}
            tabIndex={disabled ? -1 : 0}
            role="slider"
            aria-label={t("editor.ramp.point", { n: i + 1, t: fmtSec(p.src - span.a) })}
            aria-valuemin={SPEED_MIN}
            aria-valuemax={SPEED_MAX}
            aria-valuenow={p.speed}
            aria-valuetext={`${p.speed}×`}
            onFocus={() => setFocus(i)}
            onBlur={() => setFocus(null)}
            onKeyDown={onKey(i)}
            onDoubleClick={() => remove(i)}
          />
        ))}
      </svg>
      <p className="in-hint">{t("editor.ramp.hint", { n: RAMP_MAX_POINTS })}</p>
    </div>
  );
}
