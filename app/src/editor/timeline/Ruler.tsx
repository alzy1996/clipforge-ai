/**
 * The ruler (T1 look: "mm : ss" labels and dot groups on a rounded bar) and the orange playhead:
 * its handle on the ruler and its line over the tracks. Labels come from rulerStep(zoom); x =
 * frames / fps × zoom − scrollX. The playhead parts subscribe to the playhead alone, so playing
 * re-renders them and nothing else.
 */
import { useT } from "../../i18n/useT";
import { projectFrames } from "../model/ops";
import { DEFAULT_FPS, fmtClock, fmtTimecode, rulerStep } from "../model/time";
import { useEditor } from "../state";
import { rulerDots, rulerLabel } from "./geometry";

/**
 * The 0 label starts this far right of its tick (it cannot be centred on the lanes' left edge): past
 * the right half of the 18-px playhead handle, so the handle at frame 0 does not cover it (px).
 */
const ZERO_LABEL_X = 13;
/** Dots closer than this to the 0 tick would sit under its label, so they are not drawn (px). */
const ZERO_DOTS_X = 63;

export function Ruler({ fps }: { fps: number }) {
  const zoom = useEditor((s) => s.zoom);
  const scrollX = useEditor((s) => s.scrollX);
  const viewport = useEditor((s) => s.viewport);
  const { labelSec } = rulerStep(zoom);
  const step = labelSec * zoom;
  const first = Math.max(0, Math.floor(scrollX / step));
  const last = Math.ceil((scrollX + Math.max(viewport, 1)) / step);
  const dots = rulerDots(step);
  const marks = [];
  for (let k = first; k <= last; k++) {
    const x = k * step - scrollX;
    const text = rulerLabel(fmtClock(Math.round(k * labelSec * fps), fps));
    const zero = k === 0;
    marks.push(
      <span
        key={`l${k}`}
        className="ed-ruler-label"
        style={zero ? { left: x + ZERO_LABEL_X, transform: "translateY(-50%)" } : { left: x }}
      >
        {text}
      </span>,
    );
    if (dots > 0) {
      // The group fills the middle 60 % of the step; after 0 the dots under its label are left out.
      const pitch = dots > 1 ? (step * 0.6) / (dots - 1) : 0;
      marks.push(
        <span key={`d${k}`} className="ed-ruler-dots" style={{ left: x + step * 0.2, width: step * 0.6 }}>
          {Array.from({ length: dots }, (_, i) => (
            <i
              key={i}
              className={i === (dots - 1) / 2 ? "tall" : undefined}
              style={zero && step * 0.2 + i * pitch < ZERO_DOTS_X ? { visibility: "hidden" } : undefined}
            />
          ))}
        </span>,
      );
    }
  }
  return (
    <div className="ed-ruler tl-ruler" aria-hidden="true">
      {marks}
    </div>
  );
}

/** Where the playhead is drawn (px from the lanes' left edge), or null when it is out of view. */
function usePlayheadX(): number | null {
  return useEditor((s) => {
    const fps = s.project?.fps ?? DEFAULT_FPS;
    const x = (s.playhead / fps) * s.zoom - s.scrollX;
    return x < -1 || x > s.viewport + 1 ? null : Math.round(x * 2) / 2;
  });
}

/** The orange handle on the ruler (drag it, or the ruler, to move the playhead: Timeline.tsx). */
export function PlayheadHandle() {
  const { t } = useT();
  const x = usePlayheadX();
  const fps = useEditor((s) => s.project?.fps ?? DEFAULT_FPS);
  const frame = useEditor((s) => Math.round(s.playhead));
  const total = useEditor((s) => (s.project ? projectFrames(s.project) : 0));
  return (
    <div
      className="ed-playhead tl-playhead"
      data-playhead=""
      // The pointer's way to the playhead; keyboard and screen readers use the preview's play bar
      // (a focusable slider with the same value), so this copy stays out of the accessibility tree.
      aria-hidden="true"
      role="slider"
      aria-label={t("editor.playhead")}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={frame}
      aria-valuetext={fmtTimecode(frame, fps)}
      style={{ left: x ?? 0, top: 10, display: x === null ? "none" : undefined }}
    />
  );
}

/** The thin orange line under the handle, over every track (T1 position). */
export function PlayLine() {
  const x = usePlayheadX();
  if (x === null) return null;
  return <div className="ed-playline" style={{ left: x, top: -43, height: "calc(100% + 43px - 20px)" }} />;
}
