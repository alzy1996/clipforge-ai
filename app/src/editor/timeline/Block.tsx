/**
 * One item on a lane, drawn like T1: purple media blocks with the clip's picture, blue-wave audio
 * blocks, cyan text blocks. Narrow blocks drop the chip, then the name. Memoized: a block re-renders
 * only when its own item, size, selection or drag offset changes (never per playing frame).
 * Pointer and key handling live in Timeline.tsx (one delegated handler for every block).
 *
 * T4: a freeze frame is a media-like block with a snowflake; a shape is a pink block with its line
 * drawing; an effect is an amber block on the FX lane. A block with keyframes shows an "Animated"
 * badge, and the selected block (only) shows its keys as diamonds in a 10 px strip along its
 * bottom; a press on a diamond moves the playhead to that key.
 */
import type { LucideIcon } from "lucide-react";
import { Diamond, Image as ImageIcon, Music, Snowflake, Type, VolumeX, WandSparkles } from "lucide-react";
import { isAnimated, keyPropsOf } from "../model/keys";
import { StickerGlyph } from "../ShapesPane";
import { useEditor } from "../state";
import { keyMarks } from "../t4ui";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/useT";
import { itemEnd } from "../model/ops";
import { fmtClock } from "../model/time";
import type { Item } from "../model/types";
import { blockBox, speedNumber, trimStartInset } from "./geometry";
import { BAR_PITCH_PX, MAX_BARS, fakeBars, sampleWave, useWave, waveSpan } from "./wave";

function I({ as: C, size }: { as: LucideIcon; size: number }) {
  return <C size={size} strokeWidth={1.75} aria-hidden="true" focusable="false" />;
}

/**
 * Block widths (px) from which the name and the chip fit next to the T1 parts: a media block spends
 * 120 px on padding, the 88 px picture and a gap, and 54 px more on the chip, so the name keeps at
 * least ~30 px (most of a "Funny_01") whichever parts show.
 */
const MEDIA_NAME_PX = 150;
const MEDIA_CHIP_PX = 250;
const TEXT_CHIP_PX = 120;
export interface BlockProps {
  item: Item;
  fps: number;
  zoom: number;
  /** Source name ("Funny_01") for clips; text items show their words. */
  name: string;
  /** Media and freeze frames: the clip's picture URL. */
  thumb: string | null;
  selected: boolean;
  /** On a locked track: no trim handles, no grab cursor. */
  locked: boolean;
  /** Px from the item's start to the next item's start on its track (none: unbounded). */
  room?: number;
  /** Where the block before it on its track is drawn to (px; none: no block before it). */
  prevEnd?: number;
  /** Drag offset of a moving block (px). */
  dx?: number;
  dy?: number;
  /** The fake engine (sample waveforms). */
  fake: boolean;
  /**
   * A transition chip sits on this block's end / start cut (MEDIA 1, T3): the end tab and the trim
   * zones keep to the top 40 px of the lane so the chip's 22 px band below stays the chip's.
   */
  chipEnd?: boolean;
  chipStart?: boolean;
}

/**
 * An audio block's wave: it runs from the block's start to just before its name and chip (T1), so it
 * measures its own box and draws the sound under it (`blockW`: the whole block, which spans
 * [srcIn, srcIn + srcLen) of the source).
 */
function Wave({ clipId, srcIn, srcLen, blockW, alone, fake }: { clipId: string; srcIn: number; srcLen: number; blockW: number; alone: boolean; fake: boolean }) {
  const wave = useWave(clipId, fake);
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ x0: 0, w: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setRoom((cur) => (cur.x0 === el.offsetLeft && cur.w === el.clientWidth ? cur : { x0: el.offsetLeft, w: el.clientWidth }));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [blockW, alone]);
  const width = room.w;
  const span = waveSpan(srcIn, srcLen, blockW, room.x0, width);
  const count = Math.min(MAX_BARS, Math.max(0, Math.floor(width / BAR_PITCH_PX)));
  const bars = useMemo(
    () => (fake ? fakeBars(clipId, span.srcIn, count) : wave ? sampleWave(wave, span.srcIn, span.srcLen, count) : null),
    [fake, wave, clipId, span.srcIn, span.srcLen, count],
  );
  const pitch = count > 0 ? width / count : BAR_PITCH_PX;
  return (
    <div ref={box} className="ed-wave tl-wave-box" style={alone ? { marginInlineEnd: 10 } : undefined}>
      {!bars ? (
        <i className="tl-flat" aria-hidden="true" />
      ) : width > 0 ? (
        <svg className="tl-wave" width={width} height="100%" viewBox={`0 0 ${width} 100`} preserveAspectRatio="none" aria-hidden="true">
          {bars.map((h, i) => (
            <rect key={i} x={i * pitch + (pitch - 3) / 2} y={50 - h * 28} width="3" height={h * 56} rx="1.5" />
          ))}
        </svg>
      ) : null}
    </div>
  );
}

/** The selected block's keys as diamonds along its bottom (10 px strip); a press goes to that key. */
function KeyStrip({ item, fps, zoom, width }: { item: Item; fps: number; zoom: number; width: number }) {
  const marks = keyMarks(item, keyPropsOf(item.kind));
  if (!marks.length) return null;
  return (
    <span className="tl-keys" aria-hidden="true">
      {marks.map((m) => {
        const x = Math.min(width - 5, Math.max(5, (m.at / fps) * zoom));
        return (
          <i
            key={m.at}
            className="tl-key"
            style={{ left: x }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              useEditor.getState().setPlayhead(item.start + m.at);
            }}
          />
        );
      })}
    </span>
  );
}

/** The "Animated" badge of a keyed block (icon only when narrow). */
function AnimatedBadge({ wide }: { wide: boolean }) {
  const { t } = useT();
  return (
    <span className="tl-anim" title={t("editor.badge.animated")}>
      <I as={Diamond} size={11} />
      {wide ? <span>{t("editor.badge.animated")}</span> : <span className="sr-only">{t("editor.badge.animated")}</span>}
    </span>
  );
}

export const Block = memo(function Block({ item, fps, zoom, name, thumb, selected, locked, room, prevEnd, dx = 0, dy = 0, fake, chipEnd, chipStart }: BlockProps) {
  const { t } = useT();
  const { left, width } = blockBox((item.start / fps) * zoom, (item.dur / fps) * zoom, room);
  // The start zone begins after the end tab of the block before it, which stays that block's end.
  const startInset = trimStartInset(left, width, prevEnd);
  const moving = dx !== 0 || dy !== 0;
  const label = t("editor.block.label", { name, a: fmtClock(item.start, fps), b: fmtClock(itemEnd(item), fps) });
  const cls = [
    "ed-block",
    `ed-block-${item.kind}`,
    "tl-block",
    selected && "is-sel",
    locked && "is-locked",
    moving && "is-moving",
    chipEnd && "has-chip-end",
    chipStart && "has-chip-start",
  ]
    .filter(Boolean)
    .join(" ");
  const style = { left, width, transform: moving ? `translate(${dx}px, ${dy}px)` : undefined };
  const handles = locked ? null : (
    <>
      <span className="tl-trim tl-trim-start" data-edge="start" style={startInset ? { left: startInset } : undefined} />
      <span className="tl-trim tl-trim-end" data-edge="end" />
    </>
  );
  const edge = <i className="ed-edge" data-edge={locked ? undefined : "end"} />;
  const animated = isAnimated(item);
  // Picture blocks spend their first 150 px on the picture and the name: the badge comes after.
  const pictureKind = item.kind === "media" || item.kind === "still";
  const badge = animated && width >= (pictureKind ? 220 : 48) ? <AnimatedBadge wide={width >= (pictureKind ? 300 : 190)} /> : null;
  const keys = selected && animated ? <KeyStrip item={item} fps={fps} zoom={zoom} width={width} /> : null;
  const common = {
    className: cls,
    style,
    "data-item": item.id,
    tabIndex: 0,
    "aria-label": label,
    "aria-pressed": selected,
    role: "button",
  } as const;

  if (item.kind === "media") {
    const thumbW = Math.min(88, width - 12);
    const marks = item.speed !== 1 || item.muted;
    return (
      <div {...common}>
        {thumbW >= 8 ? (
          <div className="ed-thumb" style={{ width: thumbW, backgroundImage: thumb ? `url("${thumb}")` : undefined }}>
            {marks && thumbW >= 40 ? (
              <span className="tl-marks">
                {item.speed !== 1 ? <b dir="ltr">{speedNumber(item.speed)}×</b> : null}
                <span title={t("editor.muted")}>
                  <I as={VolumeX} size={11} />
                </span>
              </span>
            ) : null}
          </div>
        ) : null}
        {width >= MEDIA_NAME_PX ? (
          <span className="ed-block-name">
            <bdi>{name}</bdi>
          </span>
        ) : null}
        {badge}
        {width >= MEDIA_CHIP_PX ? (
          <span className="ed-chip">
            <I as={ImageIcon} size={15} />
          </span>
        ) : null}
        {edge}
        {handles}
        {keys}
      </div>
    );
  }

  if (item.kind === "still") {
    const thumbW = Math.min(88, width - 12);
    return (
      <div {...common}>
        {thumbW >= 8 ? (
          <div className="ed-thumb" style={{ width: thumbW, backgroundImage: thumb ? `url("${thumb}")` : undefined }}>
            {thumbW >= 40 ? (
              <span className="tl-marks" title={t("editor.still")}>
                <I as={Snowflake} size={11} />
              </span>
            ) : null}
          </div>
        ) : null}
        {width >= MEDIA_NAME_PX ? (
          <span className="ed-block-name">
            <bdi>{name}</bdi>
          </span>
        ) : null}
        {badge}
        {edge}
        {handles}
        {keys}
      </div>
    );
  }

  if (item.kind === "effect" || item.kind === "sticker") {
    return (
      <div {...common} style={{ ...style, paddingInlineStart: width < 40 ? 4 : undefined }}>
        {width >= 30 ? (
          <span className="tl-glyph">{item.kind === "effect" ? <I as={WandSparkles} size={15} /> : <StickerGlyph shape={item.shape} color={item.color} size={20} />}</span>
        ) : null}
        {width >= 70 ? (
          <span className="ed-block-name">
            <bdi>{name}</bdi>
          </span>
        ) : null}
        {badge}
        {edge}
        {handles}
        {keys}
      </div>
    );
  }

  if (item.kind === "audio") {
    const srcLen = (item.dur / fps) * item.speed;
    return (
      <div {...common}>
        <Wave clipId={item.clipId} srcIn={item.srcIn} srcLen={srcLen} blockW={width} alone={width < 64} fake={fake} />
        {width >= 64 ? (
          <span className="tl-audio-end">
            {width >= 150 ? (
              <span className="ed-block-name tl-audio-name">
                <bdi>{name}</bdi>
                {item.muted ? <I as={VolumeX} size={13} /> : null}
              </span>
            ) : null}
            <span className="ed-chip">
              <I as={Music} size={15} />
            </span>
          </span>
        ) : null}
        {edge}
        {handles}
      </div>
    );
  }

  return (
    <div {...common} style={{ ...style, paddingInlineStart: width < 40 ? 4 : undefined }}>
      {width >= 24 ? (
        <span className="ed-block-name">
          <bdi dir="auto">{name}</bdi>
        </span>
      ) : null}
      {badge}
      {width >= TEXT_CHIP_PX ? (
        <span className="ed-chip">
          <I as={Type} size={16} />
        </span>
      ) : null}
      {edge}
      {handles}
      {keys}
    </div>
  );
});
