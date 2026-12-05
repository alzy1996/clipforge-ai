/**
 * The Move tab (docs/05 §9.1 UI contract) of a clip, a freeze frame, a shape or a text, and the
 * Amount row of an effect:
 *
 * - one row per property (X, Y, Size, Turn, Opacity): its value at the playhead and a diamond (44 px)
 *   that keys it there, or removes the key when there is one. A value typed while the property has
 *   keys keys the playhead (the first time a toast says so, with Undo); without keys it sets the
 *   property for the whole item.
 * - ◀ ▶ go to the previous / next key; "Key all (K)" keys every property; Zoom punch adds the
 *   catalog's three Size keys at the playhead; Remove keys clears them.
 * - the keys, by property: each one's time (a press moves the playhead there), its ease to the next
 *   key, and remove.
 */
import { ChevronLeft, ChevronRight, Diamond, Trash2, ZoomIn } from "lucide-react";
import { useId } from "react";
import { cx } from "../components/ui";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { evalProp, keyPropsOf, keysOf, propLimits } from "./model/keys";
import { itemEnd } from "./model/ops";
import { fmtTimecode } from "./model/time";
import { EASES, type Ease, type Item, type KeyProp, type Project } from "./model/types";
import { NumberField, PickField, Row } from "./Inspector";
import { I } from "./parts";
import { COALESCE, useEditor } from "./state";
import { noteKeyed } from "./t4store";
import { PROP_UNIT, fromShown, keyState, nearKey, toShown } from "./t4ui";

const ed = useEditor.getState;
const info = (key: string) => useApp.getState().toastShow({ tone: "info", msg: { key } });
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** The playhead as a frame inside the item (its first / last frame when the playhead is outside). */
export function useLocalFrame(item: Item): { frame: number; local: number; inside: boolean } {
  const at = useEditor((s) => Math.round(s.playhead));
  const frame = clamp(at, item.start, itemEnd(item) - 1);
  return { frame, local: frame - item.start, inside: at >= item.start && at < itemEnd(item) };
}

/** One keyable property: its name, value at the playhead, and the key diamond. */
export function PropRow({ item, prop, frame, local }: { item: Item; prop: KeyProp; frame: number; local: number }) {
  const { t } = useT();
  const id = useId();
  const unit = PROP_UNIT[prop];
  const [lo, hi] = propLimits(item.kind, prop);
  const state = keyState(item, prop, local);
  const name = t(`editor.prop.${prop}`);
  const keyLabel = state === "on" ? t("editor.key.remove", { name }) : t("editor.key.add", { name });
  return (
    <Row label={name} htmlFor={id}>
      <NumberField
        id={id}
        label={name}
        value={toShown(prop, evalProp(item, prop, local))}
        min={lo * unit.factor}
        max={hi * unit.factor}
        step={unit.step}
        decimals={unit.decimals}
        suffix={unit.suffix}
        onCommit={(n) => noteKeyed(ed().setPropAt(item.id, prop, fromShown(prop, n), { frame, coalesceKey: COALESCE.prop(item.id, prop) }), frame)}
      />
      <button
        type="button"
        className={cx("mv-key", `is-${state}`)}
        aria-pressed={state === "on"}
        aria-label={keyLabel}
        title={keyLabel}
        onClick={() => {
          ed().setPlayhead(frame);
          ed().toggleKeys(item.id, [prop]);
        }}
      >
        <I as={Diamond} size={15} />
      </button>
    </Row>
  );
}

/** The Move tab (see the file comment). */
export function MoveCard({ item, project }: { item: Item; project: Project }) {
  const { t } = useT();
  const { frame, local } = useLocalFrame(item);
  const props = keyPropsOf(item.kind).filter((p) => p !== "amount");
  const prev = nearKey(item, props, local, -1);
  const next = nearKey(item, props, local, 1);
  const go = (at: number | null) => at !== null && ed().setPlayhead(clamp(item.start + at, item.start, itemEnd(item) - 1));
  const keyed = props.filter((p) => keysOf(item, p).length);
  return (
    <>
      <div className="ed-card">
        {props.map((p) => (
          <PropRow key={p} item={item} prop={p} frame={frame} local={local} />
        ))}
        <div className="ed-card-row mv-nav">
          <button type="button" className="in-btn mv-sq" disabled={prev === null} aria-label={t("editor.key.prev")} title={t("editor.key.prev")} onClick={() => go(prev)}>
            <I as={ChevronLeft} size={16} />
          </button>
          <button
            type="button"
            className="in-btn mv-grow"
            title={t("editor.key.allHint")}
            onClick={() => {
              ed().setPlayhead(frame);
              ed().toggleKeys(item.id);
            }}
          >
            <I as={Diamond} size={15} />
            {t("editor.key.all")}
          </button>
          <button type="button" className="in-btn mv-sq" disabled={next === null} aria-label={t("editor.key.next")} title={t("editor.key.next")} onClick={() => go(next)}>
            <I as={ChevronRight} size={16} />
          </button>
        </div>
        <div className="ed-card-row">
          <button
            type="button"
            className="in-btn mv-grow"
            title={t("editor.zoomPunch.hint")}
            onClick={() => {
              ed().setPlayhead(frame);
              if (!ed().zoomPunch(item.id)) info("editor.zoomPunch.noRoom");
            }}
          >
            <I as={ZoomIn} size={16} />
            {t("editor.zoomPunch")}
          </button>
          <button type="button" className="in-btn mv-grow in-danger" disabled={!keyed.length} onClick={() => ed().clearKeys(item.id)}>
            <I as={Trash2} size={15} />
            {t("editor.key.clear")}
          </button>
        </div>
        <p className="in-hint">{keyed.length ? t("editor.key.note") : t("editor.key.none")}</p>
      </div>
      {keyed.length ? <KeyList item={item} props={keyed} fps={project.fps} /> : null}
    </>
  );
}


/** The keys of an item by property: time (press = go there), ease to the next key, remove. */
export function KeyList({ item, props, fps }: { item: Item; props: readonly KeyProp[]; fps: number }) {
  const { t } = useT();
  return (
    <div className="ed-card mv-keys">
      <h3 className="mv-head">{t("editor.key.list")}</h3>
      {props.map((prop) => (
        <div key={prop} className="mv-group" role="group" aria-label={t(`editor.prop.${prop}`)}>
          <h4>{t(`editor.prop.${prop}`)}</h4>
          {keysOf(item, prop).map((k, i, all) => {
            const time = fmtTimecode(item.start + k.at, fps);
            const outside = k.at < 0 || k.at >= item.dur;
            const last = i === all.length - 1;
            return (
              <div key={k.at} className={cx("mv-keyrow", outside && "is-out")}>
                <button
                  type="button"
                  className="in-btn mv-time"
                  dir="ltr"
                  disabled={outside}
                  title={outside ? t("editor.key.outside") : t("editor.key.goto")}
                  aria-label={`${t("editor.key.goto")} ${time}`}
                  onClick={() => ed().setPlayhead(item.start + k.at)}
                >
                  {time}
                </button>
                {last ? (
                  <span className="mv-last">{t("editor.key.lastKey")}</span>
                ) : (
                  <PickField
                    label={t("editor.ease")}
                    value={t(`editor.ease.${k.ease}`)}
                    grow={1}
                    items={EASES.map((e: Ease) => ({ id: e, label: t(`editor.ease.${e}`), onSelect: () => ed().setKeyEase(item.id, prop, k.at, e) }))}
                  />
                )}
                <button
                  type="button"
                  className="in-btn mv-sq"
                  aria-label={t("editor.key.removeAt", { t: time })}
                  title={t("editor.key.removeAt", { t: time })}
                  onClick={() => ed().removeKey(item.id, prop, k.at)}
                >
                  <I as={Trash2} size={15} />
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
