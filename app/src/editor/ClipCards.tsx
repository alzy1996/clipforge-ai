/**
 * The T4 inspector cards (docs/05 §9.1 UI contract):
 *
 * - SpeedCard (a clip's Speed tab): the constant speed, the speed curve (timeline/Controls.tsx
 *   SpeedCurve), the presets Slow-mo hit / Speed up / Ramp in, Constant speed, and while the clip
 *   has sound, "Your voice is muted where the speed is not 1×".
 * - ColourCard (Colour tab of a clip or a freeze frame): look and its strength, exposure, contrast,
 *   saturation; Crop (opens Crop mode) and its reset; rounded corners.
 * - FreezeButton: "Freeze this frame (1 s)" on the Clip tab.
 * - StillCard: a freeze frame's Clip tab (which clip, the frozen second, where it sits).
 * - StickerCard: a shape's kind, colour and, for the kill badge, its count steps.
 * - EffectCard: an effect's kind, amount (keyable) and its own numbers.
 */
import { Crop, Plus, RotateCcw, Snowflake, Trash2, Volume2 } from "lucide-react";
import { useId } from "react";
import { cx } from "../components/ui";
import { fmtClock as fmtSec } from "../i18n/format";
import { useT } from "../i18n/useT";
import { EFFECT_KINDS, LOOKS, RAMP_PRESETS, effectKind } from "./model/catalogT4";
import { countAt, itemEnd, SPEED_STEP } from "./model/ops";
import { fmtTimecode } from "./model/time";
import { isVarispeed } from "./model/timeMap";
import {
  COLOR_LIMITS,
  COUNTS_MAX,
  NEUTRAL_COLOR,
  SPEED_MAX,
  SPEED_MIN,
  type ColorAdjust,
  type EffectItem,
  type MediaItem,
  type Project,
  type StickerItem,
  type StillItem,
} from "./model/types";
import { HexField, NumberField, PickField, ReadOnly, Row } from "./Inspector";
import { PropRow, useLocalFrame } from "./MoveCard";
import { I } from "./parts";
import { StickerGlyph } from "./ShapesPane";
import { COALESCE, STICKER_SHAPES, useEditor } from "./state";
import { useT4Ui } from "./t4store";
import { isNoCrop } from "./t4ui";
import { SpeedCurve } from "./timeline/Controls";

const ed = useEditor.getState;

/** The Speed tab of a clip. */
export function SpeedCard({ item }: { item: MediaItem }) {
  const { t } = useT();
  const id = useId();
  const ramped = !!item.ramp;
  return (
    <div className="ed-card">
      <Row label={t("editor.speed")} htmlFor={id}>
        {ramped ? (
          <ReadOnly>{t("editor.ramp.on")}</ReadOnly>
        ) : (
          <NumberField
            id={id}
            label={t("editor.speed")}
            value={item.speed}
            min={SPEED_MIN}
            max={SPEED_MAX}
            step={SPEED_STEP}
            suffix="×"
            onCommit={(n) => ed().setSpeed(item.id, n, { coalesceKey: `speed:${item.id}` })}
          />
        )}
      </Row>
      <SpeedCurve item={item} />
      <div className="sc-presets" role="group" aria-label={t("editor.ramp.presets")}>
        {RAMP_PRESETS.map((p) => (
          <button key={p.id} type="button" className="in-btn sc-preset" onClick={() => ed().applyRampPreset(item.id, p.id)}>
            <PresetIcon points={p.points} />
            {t(`editor.ramp.${p.id}`)}
          </button>
        ))}
        <button type="button" className="in-btn sc-preset" disabled={!ramped} onClick={() => ed().setRamp(item.id, null)}>
          <I as={RotateCcw} size={15} />
          {t("editor.ramp.constant")}
        </button>
      </div>
      {!item.muted ? (
        <p className={cx("in-hint", isVarispeed(item) && "sc-voice")}>
          <I as={Volume2} size={13} /> {t("editor.speed.voiceMuted")}
        </p>
      ) : null}
    </div>
  );
}

/** A preset's curve as a small line icon. */
function PresetIcon({ points }: { points: [number, number][] }) {
  const y = (s: number) => 9 - (Math.log2(s) / 2) * 7;
  const d = points.map(([x, s], i) => `${i ? "L" : "M"}${(1 + x * 22).toFixed(1)} ${y(s).toFixed(1)}`).join("");
  return (
    <svg width="24" height="18" viewBox="0 0 24 18" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** "Freeze this frame (1 s)": a still of the frame at the playhead, put in after it. */
export function FreezeButton({ item }: { item: MediaItem }) {
  const { t } = useT();
  const { inside } = useLocalFrame(item);
  return (
    <>
      <button type="button" className="in-btn" disabled={!inside} onClick={() => ed().freezeFrame(item.id)} title={inside ? undefined : t("editor.freeze.outside")}>
        <I as={Snowflake} size={16} />
        {t("editor.freeze")}
      </button>
      {!inside ? <p className="in-hint">{t("editor.freeze.outside")}</p> : null}
    </>
  );
}

/** The Colour tab of a clip or a freeze frame. */
export function ColourCard({ item }: { item: MediaItem | StillItem }) {
  const { t } = useT();
  const c: ColorAdjust = item.color ?? NEUTRAL_COLOR;
  const set = (patch: Partial<ColorAdjust>, field: string) => ed().setColor(item.id, patch, COALESCE.color(item.id, field));
  const look = c.look ? t(`editor.look.${c.look}`) : t("editor.look.none");
  const looks = [{ id: "none", label: t("editor.look.none"), onSelect: () => set({ look: null }, "look") }, ...LOOKS.map((l) => ({ id: l.id, label: t(`editor.look.${l.id}`), onSelect: () => set({ look: l.id }, "look") }))];
  const ids = { str: useId(), exp: useId(), con: useId(), sat: useId(), rad: useId() };
  const cropped = !isNoCrop(item.crop);
  return (
    <>
      <div className="ed-card">
        <Row label={t("editor.look")}>
          <PickField label={t("editor.look")} value={look} grow={1} items={looks} />
        </Row>
        <Row label={t("editor.color.strength")} htmlFor={ids.str}>
          <NumberField
            id={ids.str}
            label={t("editor.color.strength")}
            disabled={!c.look}
            reason={t("editor.color.strengthOff")}
            value={c.strength * 100}
            min={COLOR_LIMITS.strength[0] * 100}
            max={COLOR_LIMITS.strength[1] * 100}
            step={1}
            decimals={0}
            suffix="%"
            onCommit={(n) => set({ strength: n / 100 }, "strength")}
          />
        </Row>
        <Row label={t("editor.color.exposure")} htmlFor={ids.exp}>
          <NumberField
            id={ids.exp}
            label={t("editor.color.exposure")}
            value={c.exposure}
            min={COLOR_LIMITS.exposure[0]}
            max={COLOR_LIMITS.exposure[1]}
            step={0.1}
            decimals={1}
            suffix={t("editor.color.ev")}
            onCommit={(n) => set({ exposure: n }, "exposure")}
          />
        </Row>
        <Row label={t("editor.color.contrast")} htmlFor={ids.con}>
          <NumberField
            id={ids.con}
            label={t("editor.color.contrast")}
            value={c.contrast * 100}
            min={COLOR_LIMITS.contrast[0] * 100}
            max={COLOR_LIMITS.contrast[1] * 100}
            step={1}
            decimals={0}
            suffix="%"
            onCommit={(n) => set({ contrast: n / 100 }, "contrast")}
          />
        </Row>
        <Row label={t("editor.color.saturation")} htmlFor={ids.sat}>
          <NumberField
            id={ids.sat}
            label={t("editor.color.saturation")}
            value={c.saturation * 100}
            min={COLOR_LIMITS.saturation[0] * 100}
            max={COLOR_LIMITS.saturation[1] * 100}
            step={1}
            decimals={0}
            suffix="%"
            onCommit={(n) => set({ saturation: n / 100 }, "saturation")}
          />
        </Row>
        <button type="button" className="in-btn" disabled={!item.color} onClick={() => ed().setColor(item.id, null)}>
          <I as={RotateCcw} size={15} />
          {t("editor.color.reset")}
        </button>
      </div>
      <div className="ed-card">
        <div className="ed-card-row">
          <button type="button" className="in-btn mv-grow" onClick={() => useT4Ui.getState().openCrop(item.id)}>
            <I as={Crop} size={16} />
            {t("editor.crop")}
          </button>
          <button type="button" className="in-btn mv-grow" disabled={!cropped} onClick={() => ed().setCrop(item.id, null)}>
            <I as={RotateCcw} size={15} />
            {t("editor.crop.reset")}
          </button>
        </div>
        {cropped && item.crop ? (
          <p className="in-hint" dir="ltr">
            {t("editor.crop.sides", { l: Math.round(item.crop.l * 100), t: Math.round(item.crop.t * 100), r: Math.round(item.crop.r * 100), b: Math.round(item.crop.b * 100) })}
          </p>
        ) : null}
        <Row label={t("editor.corners")} htmlFor={ids.rad}>
          <NumberField
            id={ids.rad}
            label={t("editor.corners")}
            value={(item.radius ?? 0) * 100}
            min={0}
            max={50}
            step={1}
            decimals={0}
            suffix="%"
            onCommit={(n) => ed().setRadius(item.id, n > 0 ? n / 100 : null, `radius:${item.id}`)}
          />
        </Row>
      </div>
    </>
  );
}

/** A freeze frame's Clip tab. */
export function StillCard({ item, project }: { item: StillItem; project: Project }) {
  const { t } = useT();
  const name = useEditor((s) => s.ctx.sources[item.clipId]?.name ?? item.clipId);
  return (
    <div className="ed-card">
      <p className="in-name">
        <bdi>{name}</bdi>
      </p>
      <dl className="in-meta">
        <dt>{t("editor.used")}</dt>
        <dd>{t("editor.range", { a: fmtTimecode(item.start, project.fps), b: fmtTimecode(itemEnd(item), project.fps) })}</dd>
        <dt>{t("editor.still.at")}</dt>
        <dd>{fmtSec(item.srcAt)}</dd>
      </dl>
      <p className="in-hint">{t("editor.still.note")}</p>
    </div>
  );
}

/** A shape's Style tab: kind, colour, and the kill badge's counter steps. */
export function StickerCard({ item, project }: { item: StickerItem; project: Project }) {
  const { t } = useT();
  const { local, frame } = useLocalFrame(item);
  const counts = item.counts ?? [];
  const badge = item.shape === "killBadge";
  const now = countAt(counts, local) ?? 0;
  const addCount = () => {
    const next = counts.filter((c) => c.at !== local).concat({ at: local, n: now + 1 }).sort((a, b) => a.at - b.at);
    ed().setSticker(item.id, { counts: next });
  };
  return (
    <>
      <div className="ed-card">
        <div className="in-seg sk-shapes" role="group" aria-label={t("editor.sticker.shape")}>
          {STICKER_SHAPES.map((s) => (
            <button
              key={s}
              type="button"
              className="ed-align sk-shape"
              aria-pressed={item.shape === s}
              aria-label={t(`editor.sticker.${s}`)}
              title={t(`editor.sticker.${s}`)}
              onClick={() => ed().setSticker(item.id, { shape: s })}
            >
              <StickerGlyph shape={s} size={24} />
            </button>
          ))}
        </div>
        <Row label={t("editor.color")}>
          <HexField label={t("editor.color")} value={item.color} onCommit={(hex) => ed().setSticker(item.id, { color: hex }, COALESCE.sticker(item.id))} />
        </Row>
      </div>
      {badge ? (
        <div className="ed-card">
          <h3 className="mv-head">{t("editor.sticker.counts")}</h3>
          <p className="in-hint">{t("editor.sticker.countsHint")}</p>
          {counts.map((c) => {
            const time = fmtTimecode(item.start + c.at, project.fps);
            return (
              <div key={c.at} className="mv-keyrow">
                <button type="button" className="in-btn mv-time" dir="ltr" aria-label={`${t("editor.key.goto")} ${time}`} onClick={() => ed().setPlayhead(item.start + c.at)}>
                  {time}
                </button>
                <NumberField
                  label={t("editor.sticker.count", { t: time })}
                  value={c.n}
                  min={0}
                  max={999}
                  step={1}
                  decimals={0}
                  onCommit={(n) => ed().setSticker(item.id, { counts: counts.map((x) => (x.at === c.at ? { at: x.at, n } : x)) }, COALESCE.sticker(item.id))}
                />
                <button
                  type="button"
                  className="in-btn mv-sq"
                  aria-label={t("editor.key.removeAt", { t: time })}
                  title={t("editor.key.removeAt", { t: time })}
                  onClick={() => ed().setSticker(item.id, { counts: counts.filter((x) => x.at !== c.at) })}
                >
                  <I as={Trash2} size={15} />
                </button>
              </div>
            );
          })}
          <button type="button" className="in-btn" disabled={counts.length >= COUNTS_MAX} onClick={() => (ed().setPlayhead(frame), addCount())}>
            <I as={Plus} size={16} />
            {t("editor.sticker.addCount", { n: now + 1 })}
          </button>
        </div>
      ) : null}
    </>
  );
}

/** An effect's card: kind, amount (keyable at the playhead) and its own numbers. */
export function EffectCard({ item }: { item: EffectItem }) {
  const { t } = useT();
  const { frame, local } = useLocalFrame(item);
  const kind = effectKind(item.fx);
  const kinds = EFFECT_KINDS.map((k) => ({ id: k.id, label: t(`editor.fx.${k.id}`), onSelect: () => ed().setEffect(item.id, { fx: k.id }) }));
  return (
    <div className="ed-card">
      <Row label={t("editor.fx.kind")}>
        <PickField label={t("editor.fx.kind")} value={t(`editor.fx.${item.fx}`)} grow={1} items={kinds} />
      </Row>
      <PropRow item={item} prop="amount" frame={frame} local={local} />
      {Object.entries(kind?.params ?? {}).map(([name, def]) => (
        <Row key={name} label={t(`editor.fx.param.${name}`)}>
          <NumberField
            label={t(`editor.fx.param.${name}`)}
            value={item.params[name] ?? def.default}
            min={def.min}
            max={def.max}
            step={name === "threshold" ? 0.05 : 1}
            decimals={name === "threshold" ? 2 : 0}
            onCommit={(n) => ed().setEffect(item.id, { params: { ...item.params, [name]: n } }, COALESCE.effect(item.id, name))}
          />
        </Row>
      ))}
      <p className="in-hint">{t("editor.fx.underNote")}</p>
    </div>
  );
}
