/**
 * Text Setting → Animation tab (docs/05 §8.7): In (None + every kind, a direction for Slide) and its
 * Length; Out (None + every kind but Word by word) and its Length. Lengths are limited by invariant 5
 * (In + Out fit the text; each at least 2 frames; setting In wins the room). Word by word lasts the
 * whole text and says whether its words follow caption timing or appear evenly.
 *
 * `useAnimTab` holds which of the Text Setting's two tabs is open, so a Text-pane tile can open the
 * Animation tab (openAnimTab).
 */
import type { LucideIcon } from "lucide-react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from "lucide-react";
import { useId } from "react";
import { create } from "zustand";
import { useT } from "../i18n/useT";
import { ANIM_MIN_FRAMES, TEXT_ANIM_KINDS, TEXT_ANIM_TILES, textAnimKind } from "./model/catalog";
import { srcRate } from "./model/time";
import type { Project, TextItem } from "./model/types";
import { NumberField, ReadOnly, Row } from "./Inspector";
import { I } from "./parts";
import { COALESCE, useEditor } from "./state";

const ed = useEditor.getState;

/** Which Text Setting tab is open. */
export type TextTab = "style" | "anim" | "move";
export const useAnimTab = create<{ tab: TextTab; setTab: (tab: TextTab) => void }>((set) => ({
  tab: "style",
  setTab: (tab) => set({ tab }),
}));

/** Opens the Animation tab (a Text-pane tile was clicked). */
export function openAnimTab(): void {
  useAnimTab.getState().setTab("anim");
}

const DIR_ICON: Record<string, LucideIcon> = { up: ArrowUp, down: ArrowDown, left: ArrowLeft, right: ArrowRight };

/** The longest In / Out (frames) the text has room for (invariant 5; In wins, so Out gives way to 2 frames). */
export function animMax(item: TextItem, side: "in" | "out"): number {
  if (side === "in") return Math.max(ANIM_MIN_FRAMES, item.dur - (item.animOut ? ANIM_MIN_FRAMES : 0));
  const inUses = item.animIn ? (item.animIn.kind === "kinetic" ? ANIM_MIN_FRAMES : item.animIn.dur) : 0;
  return Math.max(ANIM_MIN_FRAMES, item.dur - inUses);
}

/** The families a side may have, in tile order (Word by word is In only). */
function familiesFor(side: "in" | "out"): string[] {
  return TEXT_ANIM_TILES.filter((tile) => tile.kinds.some((k) => (side === "in" ? textAnimKind(k)?.in : textAnimKind(k)?.out))).map((tile) => tile.family);
}

export function AnimationCard({ item, project }: { item: TextItem; project: Project }) {
  const { t } = useT();
  const kinetic = item.animIn?.kind === "kinetic";
  return (
    <>
      <AnimSide item={item} project={project} side="in" />
      <AnimSide item={item} project={project} side="out" />
      {kinetic ? <p className="in-hint an-words">{t(item.wordAt ? "editor.anim.wordsSynced" : "editor.anim.wordsEven")}</p> : null}
    </>
  );
}

function AnimSide({ item, project, side }: { item: TextItem; project: Project; side: "in" | "out" }) {
  const { t } = useT();
  const selectId = useId();
  const lenId = useId();
  const rate = srcRate(project);
  const anim = side === "in" ? item.animIn : item.animOut;
  const def = anim ? textAnimKind(anim.kind) : undefined;
  const family = def?.family ?? "";
  const tile = TEXT_ANIM_TILES.find((x) => x.family === family);
  const set = (next: { kind: string; dur?: number } | null, key?: string) => ed().setTextAnim(item.id, side, next, key);

  const pickFamily = (f: string) => {
    if (!f) return set(null);
    const kinds = TEXT_ANIM_TILES.find((x) => x.family === f)?.kinds ?? [];
    const allowed = kinds.filter((k) => TEXT_ANIM_KINDS.some((d) => d.id === k && (side === "in" ? d.in : d.out)));
    const kind = anim && allowed.includes(anim.kind) ? anim.kind : allowed[0];
    if (kind) set({ kind });
  };

  const max = animMax(item, side);
  const lenS = anim ? anim.dur / rate : 0;
  return (
    <div className="ed-card an-side">
      <Row label={t(side === "in" ? "editor.anim.in" : "editor.anim.out")} htmlFor={selectId}>
        <span className="ed-field an-select">
          <select id={selectId} value={family} onChange={(e) => pickFamily(e.target.value)}>
            <option value="">{t("editor.anim.none")}</option>
            {familiesFor(side).map((f) => (
              <option key={f} value={f}>
                {t(`editor.anim.kind.${f}`)}
              </option>
            ))}
          </select>
        </span>
      </Row>
      {anim && tile && tile.kinds.length > 1 ? (
        <Row label={t("editor.anim.dir")}>
          <div className="an-dirs" role="group" aria-label={t("editor.anim.dir")} dir="ltr">
            {tile.kinds.map((k) => {
              const d = textAnimKind(k)?.dir ?? "up";
              return (
                <button
                  key={k}
                  type="button"
                  className="ed-align an-dir"
                  aria-pressed={anim.kind === k}
                  aria-label={t(`editor.trans.dir.${d}`)}
                  title={t(`editor.trans.dir.${d}`)}
                  onClick={() => set({ kind: k, dur: anim.dur })}
                >
                  <I as={DIR_ICON[d] ?? ArrowUp} size={17} />
                </button>
              );
            })}
          </div>
        </Row>
      ) : null}
      {anim ? (
        <Row label={t("editor.anim.length")} htmlFor={lenId}>
          {anim.kind === "kinetic" ? (
            <ReadOnly>{t("editor.anim.wholeText")}</ReadOnly>
          ) : (
            <span className="an-len" title={t("editor.trans.frames", { n: anim.dur })}>
              <NumberField
                id={lenId}
                label={`${t(side === "in" ? "editor.anim.in" : "editor.anim.out")} ${t("editor.anim.length")}`}
                value={lenS}
                min={ANIM_MIN_FRAMES / rate}
                max={max / rate}
                step={0.1}
                decimals={1}
                suffix={t("editor.unit.s")}
                onCommit={(sec) => set({ kind: anim.kind, dur: Math.max(ANIM_MIN_FRAMES, Math.min(max, Math.round(sec * rate))) }, COALESCE.anim(item.id, side))}
              />
            </span>
          )}
        </Row>
      ) : null}
      {anim && anim.kind !== "kinetic" ? <p className="in-hint">{t("editor.anim.lengthHint", { max: t("editor.trans.len", { n: Math.round((max / rate) * 10) / 10 }) })}</p> : null}
    </div>
  );
}
