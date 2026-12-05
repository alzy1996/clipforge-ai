/**
 * The inspector (docs/05 §7.5) in the T1 look, for what is selected:
 *
 * - nothing → Project Setting: the frame (16 : 9 / 9 : 16), frame rate, length and clip count;
 * - a clip → Clip Setting: name, place on the timeline, the part of the recording, speed, volume,
 *   mute, Detach sound and why the clip was picked;
 * - a sound → Sound Setting: volume and mute, and (T5, AudioCard.tsx) fades, Duck under voice and
 *   the volume line;
 * - a text → the T1 "Text Setting" card, live, plus the words themselves;
 * - several → how many, Duplicate and Delete;
 * - a transition or an edge fade → Transition Setting (TransitionSetting.tsx, T3);
 * - a text has three tabs: Style (the card above; its Size is the 9:16 one while the frame is
 *   9:16), Animation (AnimationCard.tsx, T3) and Move (MoveCard.tsx, T4);
 * - T4: a clip has four tabs (44 px): Clip · Move · Speed · Colour (ClipCards.tsx, MoveCard.tsx); a
 *   freeze frame Clip · Move · Colour; a shape Style · Move; an effect one card (kind, amount, its
 *   numbers). The open clip tab is kept in t4store.ts so the preview's Adjust can open Colour.
 *
 * Every field changes the project at once; a run of changes to one field (typing, a colour drag)
 * is one undo step (state.ts coalesceKey). Items on a locked track are shown but cannot change.
 * When the cards are taller than the panel (Text Setting in a window under 900 px high) the cut edge
 * fades and a chevron at the bottom scrolls on, so the hidden cards can be found (DESIGN-6).
 */
import "./t4.css";
import type { LucideIcon } from "lucide-react";
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  ArrowDownToLine,
  ChevronDown,
  ChevronsUpDown,
  Copy,
  CopyCheck,
  CopyPlus,
  Italic,
  RotateCcw,
  Trash2,
  Type,
  Underline,
  Unlink,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useId, useLayoutEffect, useRef, useState, type DragEvent, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { cx, noMouseFocus } from "../components/ui";
import { fmtClock as fmtSec } from "../i18n/format";
import { useT } from "../i18n/useT";
import { cueParts } from "../review/why";
import { STYLE_LIMITS, TEXT_FONTS, TEXT_MAX_CHARS, TEXT_WEIGHTS, itemEnd, mainTrack, projectFrames, trackById } from "./model/ops";
import { fmtClock, fmtTimecode } from "./model/time";
import {
  VOLUME_MAX,
  type Aspect,
  type AudioItem,
  type MediaItem,
  type Project,
  type TextAlign,
  type TextItem,
  type TextStyle,
} from "./model/types";
import { fmtNumber, parseHex, parseNumber, revealBy, scrollEdges, wordsToCommit } from "./panels";
import { isArabic } from "./preview/look";
import { placementFor } from "./model/captions";
import { EDGE_IN, EDGE_OUT, entityById, type Entity } from "./model/transitions";
import { I, askStartOver, useMenu } from "./parts";
import { useEditor } from "./state";
import type { MenuEntry } from "./timeline/ContextMenu";
import { AnimationCard, useAnimTab, type TextTab } from "./AnimationCard";
import { TransitionSetting, removeTransition, useOnEveryCut } from "./TransitionSetting";
import { ColourCard, EffectCard, FreezeButton, SpeedCard, StickerCard, StillCard } from "./ClipCards";
import { MoveCard } from "./MoveCard";
import { AudioCard } from "./AudioCard";
import { sourceLabel } from "./AudioPane";
import { useT4Ui, type ClipTab } from "./t4store";
import type { EffectItem, StickerItem, StillItem, Fit916 } from "./model/types";

const ed = useEditor.getState;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

const ASPECTS: Aspect[] = ["16x9", "9x16"];
const FITS: Fit916[] = ["crop", "blurFit"];
const WEIGHT_KEY: Record<TextStyle["weight"], string> = {
  400: "editor.weight.regular",
  600: "editor.weight.semibold",
  700: "editor.weight.bold",
  800: "editor.weight.extrabold",
  900: "editor.weight.black",
};
const ALIGNS: [TextAlign, LucideIcon, string][] = [
  ["left", AlignLeft, "editor.alignLeft"],
  ["center", AlignCenter, "editor.alignCenter"],
  ["right", AlignRight, "editor.alignRight"],
  ["justify", AlignJustify, "editor.justify"],
];

/** The inspector for the current selection (see the file comment). */
/** Number fields take typed numbers only: dragged words are refused and stay where they were (R7-2). */
const refuseDrop = (e: DragEvent<HTMLInputElement>) => {
  e.preventDefault();
  e.dataTransfer.dropEffect = "none";
};

export function Inspector() {
  const { t } = useT();
  const project = useEditor((s) => s.project) as Project;
  const selection = useEditor((s) => s.selection);
  const menu = useMenu();
  // What the selection names: items, transitions and edge fades (only while set).
  const entities = selection.map((id) => entityById(project, id)).filter((e): e is Entity => e !== undefined);
  const oneEntity = entities.length === 1 ? entities[0] : null;
  const one = oneEntity?.type === "item" ? oneEntity.item : null;
  const transId = oneEntity?.type === "transition" ? oneEntity.transition.id : oneEntity?.type === "edge" ? (oneEntity.side === "in" ? EDGE_IN : EDGE_OUT) : null;
  const mainLocked = mainTrack(project)?.locked ?? false;
  const locked = one ? (trackById(project, one.trackId)?.locked ?? false) : transId ? mainLocked : false;
  const bodyRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ above: false, below: false });
  // Another selection or Text Setting tab starts at the top (its tabs and first card in sight).
  const selKey = selection.join(" ");
  const textTab = useAnimTab((s) => s.tab);
  const clipTab = useT4Ui((s) => s.clipTab);
  useLayoutEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [selKey, textTab, clipTab]);

  // More cards than fit: measured after every render (the selection or a field changed them), on
  // scroll, and whenever the panel or a card changes size (a window resize, a taller words field).
  const look = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    const e = scrollEdges(el.scrollTop, el.scrollHeight, el.clientHeight);
    setEdges((cur) => (cur.above === e.above && cur.below === e.below ? cur : e));
  }, []);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    look();
    const ro = new ResizeObserver(look);
    ro.observe(el);
    for (const card of el.querySelectorAll(".ed-card")) ro.observe(card);
    return () => ro.disconnect();
  });
  // A field reached with the keys is scrolled clear of the faded edges (V2-D1), after the browser's
  // own scroll into view. Not while a pointer is down in the panel: the pointer put it there.
  const pressed = useRef(false);
  const reveal = (e: FocusEvent<HTMLDivElement>) => {
    const el = bodyRef.current;
    const field = e.target;
    if (!el || pressed.current || !(field instanceof HTMLElement) || !field.matches(":focus-visible")) return;
    requestAnimationFrame(() => {
      if (document.activeElement !== field) return;
      const box = el.getBoundingClientRect();
      const r = field.getBoundingClientRect();
      const by = revealBy(r.top - box.top, r.bottom - box.top, el.clientHeight);
      if (by !== 0) el.scrollBy({ top: by });
    });
  };
  const scrollOn = () => {
    const el = bodyRef.current;
    if (!el) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ top: Math.max(40, el.clientHeight * 0.8), behavior: still ? "auto" : "smooth" });
  };

  let title: string;
  let body: ReactNode;
  if (!entities.length) {
    title = t("editor.setting.project");
    body = <ProjectSetting project={project} />;
  } else if (oneEntity && transId) {
    title = t("editor.trans.setting");
    body = (
      <TransitionSetting
        project={project}
        id={transId}
        transition={oneEntity.type === "transition" ? oneEntity.transition : undefined}
        frames={oneEntity.type === "edge" ? oneEntity.frames : undefined}
      />
    );
  } else if (!one) {
    title = t("editor.selected", { n: entities.length });
    body = <ManySetting />;
  } else if (one.kind === "text") {
    title = t("editor.textSetting");
    body = <TextSetting item={one} locked={locked} project={project} />;
  } else if (one.kind === "media") {
    title = t("editor.setting.clip");
    body = <ClipSetting item={one} project={project} locked={locked} />;
  } else if (one.kind === "audio") {
    title = t("editor.setting.sound");
    body = <SoundSetting item={one} project={project} locked={locked} />;
  } else if (one.kind === "still") {
    title = t("editor.setting.still");
    body = <StillSetting item={one} project={project} locked={locked} />;
  } else if (one.kind === "sticker") {
    title = t("editor.setting.sticker");
    body = <StickerSetting item={one} project={project} locked={locked} />;
  } else {
    title = t("editor.setting.effect");
    body = <EffectSetting item={one} locked={locked} />;
  }

  const openMore = (el: HTMLElement) => {
    const s = ed();
    // A transition: Use on every cut, then Remove (the menu's danger line keeps them apart).
    const transMenu: MenuEntry[] | null = transId
      ? [
          ...(oneEntity?.type === "transition" ? [{ label: t("editor.trans.useAll"), icon: CopyCheck, disabled: locked, onSelect: () => useOnEveryCut(transId) }] : []),
          { label: t("editor.trans.remove"), icon: Trash2, danger: true, disabled: locked, onSelect: () => removeTransition(transId) },
        ]
      : null;
    const entries: MenuEntry[] = transMenu
      ? transMenu
      : entities.length
      ? [
          { label: t("editor.copy"), icon: Copy, onSelect: () => s.copy() },
          { label: t("editor.duplicate"), icon: CopyPlus, onSelect: () => s.duplicate() },
          ...(one?.kind === "media"
            ? [{ label: t("editor.detachSound"), icon: Unlink, disabled: locked || one.muted, onSelect: () => s.detachSound(one.id) }]
            : []),
          { label: t("editor.delete"), icon: Trash2, danger: true, onSelect: () => s.deleteSelection(false) },
        ]
      : [
          { label: t("editor.text.add"), icon: Type, onSelect: () => s.addTextAtPlayhead(t("editor.text.new")) },
          { label: t("editor.startOver"), icon: RotateCcw, danger: true, onSelect: askStartOver },
        ];
    menu.open(el, t("editor.more"), entries);
  };

  return (
    <section className="ed-panel ed-inspector" aria-label={title}>
      <div className="ed-insp-head">
        <h2>{title}</h2>
        <button
          type="button"
          className="ed-more"
          aria-label={t("editor.more")}
          title={t("editor.more")}
          aria-haspopup="menu"
          onClick={(e) => openMore(e.currentTarget)}
          {...noMouseFocus}
        >
          <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true">
            <circle cx="3" cy="4" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="9" cy="4" r="1.3" fill="currentColor" />
            <circle cx="15" cy="4" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        </button>
      </div>
      <div
        ref={bodyRef}
        className={cx("in-body", edges.above && "is-more-above", edges.below && "is-more-below")}
        onScroll={look}
        onFocus={reveal}
        onPointerDown={() => (pressed.current = true)}
        onPointerUp={() => (pressed.current = false)}
        onPointerCancel={() => (pressed.current = false)}
        onPointerLeave={() => (pressed.current = false)}
      >
        {locked ? <p className="in-note">{t("editor.locked")}</p> : null}
        {body}
      </div>
      {edges.below ? (
        // For the mouse: keys reach every field with Tab, and the panel scrolls to it.
        <button
          type="button"
          className="in-more"
          tabIndex={-1}
          aria-label={t("editor.inspector.more")}
          title={t("editor.inspector.more")}
          onClick={scrollOn}
          {...noMouseFocus}
        >
          <I as={ChevronDown} size={16} />
        </button>
      ) : null}
      {menu.node}
    </section>
  );
}

/** A labelled row of a card: the T1 ".ed-prop" label on the inline start, the control after it. */
export function Row({ label, children, htmlFor }: { label: string; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="in-row">
      {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
      <div className="in-ctl">{children}</div>
    </div>
  );
}

/** A value that cannot be changed here, in a T1 field. */
export function ReadOnly({ children, ltr }: { children: ReactNode; ltr?: boolean }) {
  return (
    <span className="ed-field in-ro" dir={ltr ? "ltr" : undefined}>
      {children}
    </span>
  );
}

/**
 * A typed number in a T1 field: a value in range changes the project as it is typed (one undo
 * step for the run, `coalesceKey`); leaving the field clamps a number out of range and puts back a
 * text that is not a number. ↑ ↓ step it.
 */
export function NumberField({
  label,
  value,
  min,
  max,
  step,
  decimals = 2,
  suffix,
  icon,
  grow,
  id,
  disabled,
  reason,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  decimals?: number;
  suffix?: string;
  icon?: LucideIcon;
  grow?: number;
  id?: string;
  /** Greyed out on its own (a locked track greys the whole fieldset instead). */
  disabled?: boolean;
  /** Why it is greyed out: the tooltip, and read with the field's name. */
  reason?: string;
  onCommit: (n: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const put = (n: number) => {
    const v = clamp(Math.round(n / step) * step, min, max);
    if (Math.abs(v - value) > 1e-9) onCommit(Number(v.toFixed(6)));
    return v;
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") e.currentTarget.blur();
    else if (e.key === "Escape") {
      setText(null);
      e.currentTarget.blur();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const v = put(value + (e.key === "ArrowUp" ? step : -step));
      setText(fmtNumber(v, decimals));
    }
  };
  return (
    <span className={cx("ed-field in-num", disabled && "is-off")} style={grow ? { flex: grow } : undefined} title={disabled ? reason : undefined}>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        onDragOver={refuseDrop}
        onDrop={refuseDrop}
        dir="ltr"
        disabled={disabled}
        aria-label={disabled && reason ? `${label}. ${reason}` : label}
        value={text ?? fmtNumber(value, decimals)}
        onFocus={(e) => {
          setText(fmtNumber(value, decimals));
          e.currentTarget.select();
        }}
        onChange={(e) => {
          setText(e.target.value);
          const n = parseNumber(e.target.value);
          if (n !== null && n >= min && n <= max) put(n);
        }}
        onBlur={() => {
          const n = text === null ? null : parseNumber(text);
          if (n !== null) put(n);
          setText(null);
        }}
        onKeyDown={onKey}
      />
      {suffix ? <small>{suffix}</small> : null}
      {icon ? <I as={icon} size={14} /> : null}
    </span>
  );
}

/** A colour: the swatch (opens the system picker) and the six hex digits. */
export function HexField({ label, value, onCommit }: { label: string; value: string; onCommit: (hex: string) => void }) {
  const { t } = useT();
  const [text, setText] = useState<string | null>(null);
  return (
    <span className="ed-field in-hex" style={{ flex: 1.4 }}>
      <label className="ed-swatch in-swatch" style={{ background: value }} title={t("editor.pickColor")}>
        <input
          type="color"
          className="in-color"
          aria-label={`${label}: ${t("editor.pickColor")}`}
          value={value.toLowerCase()}
          onChange={(e) => {
            const hex = parseHex(e.target.value);
            if (hex) onCommit(hex);
          }}
        />
      </label>
      <input
        type="text"
        dir="ltr"
        aria-label={`${label} ${t("editor.hex")}`}
        maxLength={7}
        spellCheck={false}
        value={text ?? value.replace("#", "")}
        onFocus={(e) => {
          setText(value.replace("#", ""));
          e.currentTarget.select();
        }}
        onChange={(e) => {
          setText(e.target.value);
          const hex = parseHex(e.target.value);
          if (hex && hex !== value) onCommit(hex);
        }}
        onBlur={() => setText(null)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
        }}
      />
      <small>{t("editor.hex")}</small>
    </span>
  );
}

/** A T1 field that opens a menu of choices (Font, Weight). */
export function PickField({ label, value, grow, items }: { label: string; value: string; grow?: number; items: MenuEntry[] }) {
  const menu = useMenu();
  return (
    <>
      <button
        type="button"
        className="ed-field"
        style={grow ? { flex: grow } : undefined}
        aria-label={`${label}: ${value}`}
        aria-haspopup="menu"
        onClick={(e) => menu.open(e.currentTarget, label, items)}
      >
        <span>{value}</span>
        <I as={ChevronDown} size={14} />
      </button>
      {menu.node}
    </>
  );
}

function ProjectSetting({ project }: { project: Project }) {
  const { t } = useT();
  const total = projectFrames(project);
  const clips = project.items.filter((it) => it.kind === "media").length;
  return (
    <div className="ed-card">
      <Row label={t("editor.aspect")}>
        <div className="in-seg" role="group" aria-label={t("editor.aspect")}>
          {ASPECTS.map((a) => (
            <button key={a} type="button" className="ed-align" aria-pressed={project.aspect === a} onClick={() => ed().setAspect(a)}>
              <span dir="ltr">{t(`editor.aspect.${a}`)}</span>
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("editor.fit916")}>
        <div className="in-seg" role="group" aria-label={t("editor.fit916")}>
          {FITS.map((f) => (
            <button key={f} type="button" className="ed-align" aria-pressed={(project.fit9x16 ?? "crop") === f} onClick={() => ed().setFit9x16(f)}>
              {t(`editor.fit916.${f}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("editor.frameRate")}>
        <ReadOnly>{t("editor.fps", { n: project.fps })}</ReadOnly>
      </Row>
      <Row label={t("editor.length")}>
        <ReadOnly ltr>{fmtClock(total, project.fps)}</ReadOnly>
      </Row>
      <Row label={t("editor.clipCount")}>
        <ReadOnly ltr>{clips}</ReadOnly>
      </Row>
    </div>
  );
}

/** Where an item sits on the timeline (mm:ss:ff) and which part of the recording it shows. */
function Place({ item, fps }: { item: MediaItem | AudioItem; fps: number }) {
  const { t } = useT();
  // A clip's source length is kept by every edit (it holds with a speed ramp too).
  const srcOut = item.kind === "media" ? item.srcIn + item.srcLen : item.srcIn + (item.dur / fps) * item.speed;
  return (
    <dl className="in-meta">
      <dt>{t("editor.used")}</dt>
      <dd>{t("editor.range", { a: fmtTimecode(item.start, fps), b: fmtTimecode(itemEnd(item), fps) })}</dd>
      <dt>{t("editor.source")}</dt>
      <dd>{t("editor.range", { a: fmtSec(item.srcIn), b: fmtSec(srcOut) })}</dd>
    </dl>
  );
}

/**
 * Volume (0 … 200 %) and the mute switch of a clip or a sound. A media element cannot play louder
 * than as recorded, so above 100 % a note says the preview plays it at 100 %.
 */
function Loudness({ item }: { item: MediaItem | AudioItem }) {
  const { t } = useT();
  const id = useId();
  return (
    <>
      <Row label={t("editor.volume")} htmlFor={id}>
        <NumberField
          id={id}
          label={t("editor.volume")}
          value={item.volume * 100}
          min={0}
          max={VOLUME_MAX * 100}
          step={1}
          decimals={0}
          suffix="%"
          onCommit={(n) => ed().setItemProps(item.id, { volume: n / 100 }, { coalesceKey: `vol:${item.id}` })}
        />
        <button
          type="button"
          className="ed-align in-toggle"
          aria-pressed={item.muted}
          aria-label={item.muted ? t("editor.unmute") : t("editor.mute")}
          title={item.muted ? t("editor.unmute") : t("editor.mute")}
          onClick={() => ed().setItemProps(item.id, { muted: !item.muted })}
        >
          <I as={item.muted ? VolumeX : Volume2} size={16} />
        </button>
      </Row>
      {item.volume > 1 && !item.muted ? <p className="in-hint">{t("editor.volume.capped")}</p> : null}
    </>
  );
}

/**
 * A row of inspector tabs (44 px): ← → move between them (mirrored in Arabic), Home / End jump. The
 * panel under them is `children`.
 */
export function InspectorTabs<K extends string>({ tabs, tab, setTab, label, children }: { tabs: readonly { k: K; label: string }[]; tab: K; setTab: (k: K) => void; label: string; children: ReactNode }) {
  const base = useId();
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = tabs.findIndex((x) => x.k === tab);
    const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
    let next: number | null = null;
    if (e.key === "ArrowRight") next = i + (rtl ? -1 : 1);
    else if (e.key === "ArrowLeft") next = i + (rtl ? 1 : -1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    const k = tabs[(next + tabs.length) % tabs.length].k;
    setTab(k);
    document.getElementById(`${base}-tab-${k}`)?.focus();
  };
  return (
    <>
      <div className="in-tabs" role="tablist" aria-label={label}>
        {tabs.map((x) => (
          <button
            key={x.k}
            id={`${base}-tab-${x.k}`}
            type="button"
            role="tab"
            className="in-tab"
            aria-selected={tab === x.k}
            aria-controls={`${base}-panel`}
            tabIndex={tab === x.k ? 0 : -1}
            onClick={() => setTab(x.k)}
            onKeyDown={onKey}
          >
            {x.label}
          </button>
        ))}
      </div>
      <div id={`${base}-panel`} role="tabpanel" className="in-panel" aria-labelledby={`${base}-tab-${tab}`}>
        {children}
      </div>
    </>
  );
}

/** The clip tabs an item kind has, in order. */
function clipTabsOf(kind: "media" | "still" | "sticker"): ClipTab[] {
  return kind === "media" ? ["clip", "move", "speed", "colour"] : kind === "still" ? ["clip", "move", "colour"] : ["clip", "move"];
}

/** The open clip tab for an item kind (a tab it does not have shows its first). */
function useClipTab(kind: "media" | "still" | "sticker") {
  const { t } = useT();
  const raw = useT4Ui((s) => s.clipTab);
  const setTab = useT4Ui((s) => s.setClipTab);
  const list = clipTabsOf(kind);
  const tab = list.includes(raw) ? raw : "clip";
  const tabs = list.map((k) => ({ k, label: t(k === "clip" && kind === "sticker" ? "editor.anim.tab.style" : `editor.tab.${k}`) }));
  return { tab, setTab, tabs };
}

function ClipSetting({ item, project, locked }: { item: MediaItem; project: Project; locked: boolean }) {
  const { t, tx } = useT();
  const name = useEditor((s) => s.ctx.sources[item.clipId]?.name ?? item.clipId);
  const row = useEditor((s) => s.clips.find((c) => c.id === item.clipId));
  const cue = row ? cueParts(row) : null;
  const { tab, setTab, tabs } = useClipTab("media");
  let panel: ReactNode;
  if (tab === "move") panel = <MoveCard item={item} project={project} />;
  else if (tab === "speed") panel = <SpeedCard item={item} />;
  else if (tab === "colour") panel = <ColourCard item={item} />;
  else
    panel = (
      <>
        <div className="ed-card">
          <p className="in-name">
            <bdi>{name}</bdi>
          </p>
          <Place item={item} fps={project.fps} />
          {cue ? (
            <p className="in-why">
              <span>{t("editor.why")}</span> {t("review.cue", { cue: tx(cue.label), t: cue.t })}
            </p>
          ) : null}
        </div>
        <div className="ed-card">
          <Loudness item={item} />
          <p className="in-hint">{t("editor.speed.note")}</p>
          <button type="button" className="in-btn" disabled={item.muted} onClick={() => ed().detachSound(item.id)}>
            <I as={Unlink} size={16} />
            {t("editor.detachSound")}
          </button>
          <FreezeButton item={item} />
        </div>
      </>
    );
  return (
    <InspectorTabs tabs={tabs} tab={tab} setTab={setTab} label={t("editor.setting.clip")}>
      <fieldset className="in-fields" disabled={locked}>
        {panel}
      </fieldset>
    </InspectorTabs>
  );
}

function StillSetting({ item, project, locked }: { item: StillItem; project: Project; locked: boolean }) {
  const { t } = useT();
  const { tab, setTab, tabs } = useClipTab("still");
  return (
    <InspectorTabs tabs={tabs} tab={tab} setTab={setTab} label={t("editor.setting.still")}>
      <fieldset className="in-fields" disabled={locked}>
        {tab === "move" ? <MoveCard item={item} project={project} /> : tab === "colour" ? <ColourCard item={item} /> : <StillCard item={item} project={project} />}
      </fieldset>
    </InspectorTabs>
  );
}

function StickerSetting({ item, project, locked }: { item: StickerItem; project: Project; locked: boolean }) {
  const { t } = useT();
  const { tab, setTab, tabs } = useClipTab("sticker");
  return (
    <InspectorTabs tabs={tabs} tab={tab} setTab={setTab} label={t("editor.setting.sticker")}>
      <fieldset className="in-fields" disabled={locked}>
        {tab === "move" ? <MoveCard item={item} project={project} /> : <StickerCard item={item} project={project} />}
      </fieldset>
    </InspectorTabs>
  );
}

function EffectSetting({ item, locked }: { item: EffectItem; locked: boolean }) {
  return (
    <div className="in-panel">
      <fieldset className="in-fields" disabled={locked}>
        <EffectCard item={item} />
      </fieldset>
    </div>
  );
}

function SoundSetting({ item, project, locked }: { item: AudioItem; project: Project; locked: boolean }) {
  const { t } = useT();
  const name = useEditor((s) => sourceLabel(s.ctx, item.clipId, t));
  return (
    <fieldset className="in-fields" disabled={locked}>
      <div className="ed-card">
        <p className="in-name">
          <bdi>{name}</bdi>
        </p>
        <Place item={item} fps={project.fps} />
      </div>
      <div className="ed-card">
        <Loudness item={item} />
      </div>
      <AudioCard item={item} project={project} />
    </fieldset>
  );
}

const TEXT_TABS: TextTab[] = ["style", "anim", "move"];
const TEXT_TAB_KEY: Record<TextTab, string> = { style: "editor.anim.tab.style", anim: "editor.anim.tab.anim", move: "editor.tab.move" };

/** Text Setting: the Style | Animation | Move tabs (44 px), then the open tab's cards. */
function TextSetting({ item, locked, project }: { item: TextItem; locked: boolean; project: Project }) {
  const { t } = useT();
  const tab = useAnimTab((s) => s.tab);
  const setTab = useAnimTab((s) => s.setTab);
  const tabs = TEXT_TABS.map((k) => ({ k, label: t(TEXT_TAB_KEY[k]) }));
  return (
    <InspectorTabs tabs={tabs} tab={tab} setTab={setTab} label={t("editor.textSetting")}>
      {tab === "anim" ? (
        <fieldset className="in-fields" disabled={locked}>
          <AnimationCard item={item} project={project} />
        </fieldset>
      ) : tab === "move" ? (
        <fieldset className="in-fields" disabled={locked}>
          <MoveCard item={item} project={project} />
        </fieldset>
      ) : (
        <TextStyle item={item} locked={locked} project={project} />
      )}
    </InspectorTabs>
  );
}

/** The Style tab: the T1 Text Setting cards. Size is the size in the frame shown (9:16 has its own). */
function TextStyle({ item, locked, project }: { item: TextItem; locked: boolean; project: Project }) {
  const { t } = useT();
  const st = item.style;
  const wordsId = useId();
  const key = (field: string) => ({ coalesceKey: `style:${item.id}:${field}` });
  const style = (patch: Partial<TextStyle>, field: string) => ed().setItemProps(item.id, { style: patch }, key(field));
  const [sizeLo, sizeHi] = STYLE_LIMITS.size;
  const [lsLo, lsHi] = STYLE_LIMITS.letterSpacing;
  const [lhLo, lhHi] = STYLE_LIMITS.lineHeight;
  // The words field while it is emptied (by id, so another text never shows it): see wordsToCommit.
  const [emptiedId, setEmptied] = useState<string | null>(null);
  const emptied = emptiedId === item.id;
  // Arabic letters must join, so they are never letter-spaced (look.ts): the field would do nothing.
  const arabic = isArabic(item.text);

  const fonts: MenuEntry[] = TEXT_FONTS.map((f) => ({ label: f, dir: "ltr", onSelect: () => style({ font: f }, "font") }));
  const weights: MenuEntry[] = TEXT_WEIGHTS.map((w) => ({ id: String(w), label: t(WEIGHT_KEY[w]), onSelect: () => style({ weight: w }, "weight") }));

  return (
    <fieldset className="in-fields" disabled={locked}>
      <div className="ed-card">
        <label className="sr-only" htmlFor={wordsId}>
          {t("editor.text.words")}
        </label>
        <textarea
          id={wordsId}
          className="in-words"
          dir="auto"
          rows={1}
          maxLength={TEXT_MAX_CHARS}
          placeholder={t("editor.text.words")}
          value={emptied ? "" : item.text}
          onChange={(e) => {
            const words = wordsToCommit(e.target.value);
            setEmptied(words === null ? item.id : null);
            if (words !== null) ed().setItemProps(item.id, { text: words }, { coalesceKey: `text:${item.id}` });
          }}
          // An emptied field saves nothing; leaving it brings the last words back.
          onBlur={() => setEmptied(null)}
        />
        <div className="ed-card-row">
          <PickField label={t("editor.font")} value={st.font} grow={1.6} items={fonts} />
          <NumberField
            label={t("editor.size")}
            value={Math.round(placementFor(item, project.aspect).size)}
            min={sizeLo}
            max={sizeHi}
            step={1}
            decimals={0}
            suffix={t("editor.px")}
            onCommit={(n) =>
              project.aspect === "9x16" ? ed().setTextPlacement(item.id, "9x16", { size: n }, `style:${item.id}:size916`) : style({ size: n }, "size")
            }
          />
          <PickField label={t("editor.weight")} value={t(WEIGHT_KEY[st.weight])} grow={1.25} items={weights} />
        </div>
        <div className="ed-card-row">
          <LineHeightField value={st.lineHeight} min={lhLo} max={lhHi} onCommit={(v) => style({ lineHeight: v }, "lineHeight")} />
          <NumberField
            label={t("editor.letterSpacing")}
            disabled={arabic}
            reason={t("editor.letterSpacing.arabic")}
            value={st.letterSpacing}
            min={lsLo}
            max={lsHi}
            step={0.1}
            decimals={1}
            suffix="%"
            icon={ChevronsUpDown}
            onCommit={(n) => style({ letterSpacing: n }, "letterSpacing")}
          />
        </div>
        <div className="ed-card-row">
          {ALIGNS.map(([a, icon, k]) => (
            <button key={a} type="button" className="ed-align" aria-label={t(k)} title={t(k)} aria-pressed={st.align === a} onClick={() => style({ align: a }, "align")}>
              <I as={icon} size={17} />
            </button>
          ))}
          <button
            type="button"
            className="ed-align"
            aria-label={t("editor.italic")}
            title={t("editor.italic")}
            aria-pressed={st.italic}
            onClick={() => style({ italic: !st.italic }, "italic")}
          >
            <I as={Italic} size={17} />
          </button>
          <button
            type="button"
            className="ed-align"
            aria-label={t("editor.underline")}
            title={t("editor.underline")}
            aria-pressed={st.underline}
            onClick={() => style({ underline: !st.underline }, "underline")}
          >
            <I as={Underline} size={17} />
          </button>
        </div>
      </div>
      <div className="ed-card ed-prop">
        <span>{t("editor.color")}</span>
        <HexField label={t("editor.color")} value={st.color} onCommit={(hex) => style({ color: hex }, "color")} />
        <NumberField
          label={`${t("editor.color")} ${t("editor.opacity")}`}
          value={st.colorOpacity * 100}
          min={0}
          max={100}
          step={1}
          decimals={0}
          suffix="%"
          onCommit={(n) => style({ colorOpacity: n / 100 }, "colorOpacity")}
        />
      </div>
      <div className="ed-card ed-prop">
        <span>{t("editor.border")}</span>
        <HexField label={t("editor.border")} value={st.border} onCommit={(hex) => style({ border: hex }, "border")} />
        <NumberField
          label={`${t("editor.border")} ${t("editor.opacity")}`}
          value={st.borderOpacity * 100}
          min={0}
          max={100}
          step={1}
          decimals={0}
          suffix="%"
          onCommit={(n) => style({ borderOpacity: n / 100 }, "borderOpacity")}
        />
      </div>
    </fieldset>
  );
}

/** Line height: "Auto" (empty) or a number; the T1 field with its icon. */
function LineHeightField({ value, min, max, onCommit }: { value: number | null; min: number; max: number; onCommit: (v: number | null) => void }) {
  const { t } = useT();
  const [text, setText] = useState<string | null>(null);
  const shown = value === null ? "" : fmtNumber(value, 2);
  const read = (s: string): number | null | undefined => {
    if (!s.trim()) return null;
    const n = parseNumber(s);
    return n === null ? undefined : n;
  };
  return (
    <span className="ed-field in-num">
      <input
        type="text"
        inputMode="decimal"
        onDragOver={refuseDrop}
        onDrop={refuseDrop}
        dir="ltr"
        aria-label={t("editor.lineHeight")}
        placeholder={t("editor.auto")}
        value={text ?? shown}
        onFocus={(e) => {
          setText(shown);
          e.currentTarget.select();
        }}
        onChange={(e) => {
          setText(e.target.value);
          const v = read(e.target.value);
          if (v === null && value !== null) onCommit(null);
          else if (typeof v === "number" && v >= min && v <= max && v !== value) onCommit(v);
        }}
        onBlur={() => {
          const v = text === null ? undefined : read(text);
          if (typeof v === "number") {
            const c = clamp(v, min, max);
            if (c !== value) onCommit(c);
          }
          setText(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
        }}
      />
      <I as={ArrowDownToLine} size={14} />
    </span>
  );
}

function ManySetting() {
  const { t } = useT();
  return (
    <div className="ed-card in-many">
      <button type="button" className="in-btn" onClick={() => ed().duplicate()}>
        <I as={CopyPlus} size={16} />
        {t("editor.duplicate")}
      </button>
      <button type="button" className="in-btn in-danger" onClick={() => ed().deleteSelection(false)}>
        <I as={Trash2} size={16} />
        {t("editor.delete")}
      </button>
    </div>
  );
}
