/**
 * Transition Setting (docs/05 §8.7), the inspector for one selected transition or edge fade:
 *
 * - its name and where it is ("Crossfade", "Between Skill_01 and Funny_02");
 * - Type: every cut kind by family, grouped as in the pane (a swap keeps a hand-set length);
 * - Direction, for the families that have one (Wipe, Push, Slide, Zoom, Circle …), left-to-right in
 *   both languages like the timeline;
 * - Length in seconds (the frames in the tooltip), limited to what the clips on both sides allow;
 * - Use on every cut; and, alone in the last card, Remove transition.
 *
 * Fade in from black / Fade out to black: Length and Remove only. MEDIA 1 locked: everything greyed.
 */
import type { LucideIcon } from "lucide-react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CopyCheck, Expand, Shrink, Trash2, ZoomIn, ZoomOut } from "lucide-react";
import { useId } from "react";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { CATALOG, TRANSITION_TILES, transitionKind } from "./model/catalog";
import { mainTrack } from "./model/ops";
import { srcRate } from "./model/time";
import { EDGE_IN, EDGE_OUT, mainOrder } from "./model/transitions";
import type { Project, Transition } from "./model/types";
import { NumberField, ReadOnly, Row } from "./Inspector";
import { I } from "./parts";
import { COALESCE, useEditor } from "./state";
import { kindName, lenText, swapTransition } from "./TransitionPane";
import { tileKind } from "./timeline/dnd";

const ed = useEditor.getState;

const DIR_ICON: Record<string, LucideIcon> = {
  left: ArrowLeft,
  right: ArrowRight,
  up: ArrowUp,
  down: ArrowDown,
  in: ZoomIn,
  out: ZoomOut,
  open: Expand,
  close: Shrink,
};

/** The cut families of the Type select, by pane group (the two edge tiles are not cut kinds). */
const TYPE_GROUPS = CATALOG.transitions.groups.map((g) => ({ group: g, tiles: TRANSITION_TILES.filter((x) => x.group === g && !x.edge) })).filter((g) => g.tiles.length);

/** Removes a transition or edge fade and leaves nothing selected. */
export function removeTransition(id: string): void {
  const s = ed();
  if (s.project && mainTrack(s.project)?.locked) return;
  s.removeTransitions([id]);
  s.select([]);
}

/** Use on every cut, with the toast that says how many cuts were too short. */
export function useOnEveryCut(id: string): void {
  const r = ed().useOnEveryCut(id);
  useApp.getState().toastShow({ tone: r.changed ? "ok" : "info", msg: { key: "editor.trans.useAll.done", params: { skipped: r.skipped } } });
}

/** The inspector body for transition `id` or edge fade EDGE_IN / EDGE_OUT. */
export function TransitionSetting({ project, id, transition, frames }: { project: Project; id: string; transition?: Transition; frames?: number }) {
  const { t, lang } = useT();
  const locked = mainTrack(project)?.locked ?? false;
  const rate = srcRate(project);
  const lenId = useId();
  const typeId = useId();
  const sources = useEditor((s) => s.ctx.sources);
  // Two numbers, not one object: a fresh object each render would never settle (zustand 5).
  const limMin = useEditor((s) => (s.project ? (s.limitsFor(id)?.min ?? null) : null));
  const limMax = useEditor((s) => (s.project ? (s.limitsFor(id)?.max ?? null) : null));
  const lim = limMin === null || limMax === null ? null : { min: limMin, max: limMax };
  const edge = id === EDGE_IN ? "in" : id === EDGE_OUT ? "out" : null;
  const dur = transition ? transition.dur : (frames ?? 0);

  // Where it is: between the two clips' names, or at the start / end of the timeline.
  let where: string;
  if (edge) where = t(edge === "in" ? "editor.trans.atStart" : "editor.trans.atEnd");
  else {
    const order = mainOrder(project);
    const i = order.findIndex((it) => it.id === transition?.a);
    const name = (k: number) => {
      const it = order[k];
      return it ? (sources[it.clipId]?.name ?? it.clipId) : "";
    };
    where = t("editor.trans.between", { a: name(i), b: name(i + 1) });
  }

  const def = transition ? transitionKind(transition.kind) : undefined;
  const tile = def ? TRANSITION_TILES.find((x) => x.family === def.family) : undefined;
  const min = lim?.min ?? dur;
  const max = Math.max(min, lim?.max ?? dur);
  const commitLen = (sec: number) => {
    const f = Math.max(min, Math.min(max, Math.round(sec * rate)));
    if (edge) ed().setEdgeFade(edge, f, COALESCE.fade(edge));
    else ed().setTransitionDur(id, f, COALESCE.transDur(id));
  };
  const hint = t(edge ? "editor.trans.edgeLengthHint" : "editor.trans.lengthHint", { min: lenText(min, rate, lang), max: lenText(max, rate, lang) });

  return (
    <fieldset className="in-fields ts-fields" disabled={locked}>
      <div className="ed-card">
        <p className="in-name">{kindName(edge ? id : (transition?.kind ?? ""), lang)}</p>
        <p className="in-hint ts-where">
          <bdi>{where}</bdi>
        </p>
      </div>
      <div className="ed-card">
        {transition && tile ? (
          <>
            <Row label={t("editor.trans.type")} htmlFor={typeId}>
              <span className="ed-field an-select">
                <select
                  id={typeId}
                  value={tile.family}
                  onChange={(e) => {
                    const next = TRANSITION_TILES.find((x) => x.family === e.target.value);
                    if (next) swapTransition(id, tileKind(next, transition));
                  }}
                >
                  {TYPE_GROUPS.map((g) => (
                    <optgroup key={g.group} label={t(`editor.trans.group.${g.group}`)}>
                      {g.tiles.map((x) => (
                        <option key={x.family} value={x.family}>
                          {t(`editor.trans.tile.${x.family}`)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </span>
            </Row>
            {tile.kinds.length > 1 ? (
              <Row label={t("editor.trans.dir")}>
                <div className="an-dirs" role="group" aria-label={t("editor.trans.dir")} dir="ltr">
                  {tile.kinds.map((k) => {
                    const d = transitionKind(k)?.dir ?? "left";
                    return (
                      <button
                        key={k}
                        type="button"
                        className="ed-align an-dir"
                        aria-pressed={transition.kind === k}
                        aria-label={t(`editor.trans.dir.${d}`)}
                        title={t(`editor.trans.dir.${d}`)}
                        onClick={() => transition.kind !== k && swapTransition(id, k)}
                      >
                        <I as={DIR_ICON[d] ?? ArrowRight} size={17} />
                      </button>
                    );
                  })}
                </div>
              </Row>
            ) : null}
          </>
        ) : null}
        <Row label={t("editor.trans.length")} htmlFor={lenId}>
          {lim ? (
            <span className="an-len" title={t("editor.trans.frames", { n: dur })}>
              <NumberField
                id={lenId}
                label={t("editor.trans.length")}
                value={dur / rate}
                min={min / rate}
                max={max / rate}
                step={0.1}
                decimals={1}
                suffix={t("editor.unit.s")}
                onCommit={commitLen}
              />
            </span>
          ) : (
            <ReadOnly ltr>{lenText(dur, rate, lang)}</ReadOnly>
          )}
        </Row>
        <p className="in-hint">{hint}</p>
        {transition ? (
          <button type="button" className="in-btn" onClick={() => useOnEveryCut(id)}>
            <I as={CopyCheck} size={16} />
            {t("editor.trans.useAll")}
          </button>
        ) : null}
      </div>
      <div className="ed-card ts-remove">
        <button type="button" className="in-btn in-danger" onClick={() => removeTransition(id)}>
          <I as={Trash2} size={16} />
          {t("editor.trans.remove")}
        </button>
      </div>
    </fieldset>
  );
}
