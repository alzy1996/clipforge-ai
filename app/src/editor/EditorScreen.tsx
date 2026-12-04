/**
 * Editor screen, T1 look test (docs/05): Sam's reference editor layout with a static sample project.
 * Top bar · media panel (tool rail + library) · preview · text settings · timeline (MEDIA / AUDIO /
 * TEXT tracks, ruler, orange playhead). Nothing here edits yet: T2 makes the timeline real.
 * Arabic mirrors the top bar and the three panels; the timeline stays left to right (docs/03 §RTL).
 */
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
  Crop,
  Eye,
  FolderOpen,
  Headphones,
  Image as ImageIcon,
  Italic,
  LayoutGrid,
  Lock,
  Maximize,
  Music,
  Palette,
  Pause,
  PenLine,
  Redo2,
  Scissors,
  Settings,
  Shapes,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  SquarePlus,
  Subtitles,
  ToggleRight,
  Trash2,
  Type,
  Underline,
  Undo2,
  Upload,
  Volume1,
  Volume2,
  WandSparkles,
  Folder,
  Sparkles,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Logo } from "../components/Logo";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import {
  PLAYHEAD,
  RULER_FIRST,
  RULER_LABELS,
  RULER_STEP,
  SAMPLE_MEDIA,
  SAMPLE_TRACKS,
  waveBars,
  type Block,
  type Track,
} from "./sample";
import "./editor.css";

const art = (n: number) => `url("${import.meta.env.BASE_URL}mock/thumb-${n}.svg")`;

function I({ as: C, size = 18 }: { as: LucideIcon; size?: number }) {
  return <C size={size} strokeWidth={1.75} aria-hidden="true" focusable="false" />;
}

function Tool({ icon, label, size, onClick }: { icon: LucideIcon; label: string; size?: number; onClick?: () => void }) {
  return (
    <button type="button" className="ed-tool" aria-label={label} title={label} onClick={onClick}>
      <I as={icon} size={size} />
    </button>
  );
}

const RAIL: { key: string; icon: LucideIcon }[] = [
  { key: "editor.rail.media", icon: Folder },
  { key: "editor.rail.edit", icon: PenLine },
  { key: "editor.rail.effects", icon: WandSparkles },
  { key: "editor.rail.audio", icon: Headphones },
  { key: "editor.rail.stickers", icon: Shapes },
  { key: "editor.rail.transitions", icon: ToggleRight },
  { key: "editor.rail.looks", icon: Palette },
  { key: "editor.rail.text", icon: Subtitles },
];

function TopBar() {
  const { t } = useT();
  const go = useApp((s) => s.go);
  const openSettings = useApp((s) => s.openSettings);
  const vod = "HELLDIVERS 2_04-12-2024_8-56-29-913.mp4";
  return (
    <header className="ed-top">
      <div className="ed-brand">
        <Logo size={30} />
        <div>
          <b>{t("app.name")}</b>
          <small>{t("editor.subtitle")}</small>
        </div>
      </div>
      <div className="ed-tools" role="toolbar" aria-label={t("editor.toolbar")}>
        <Tool icon={LayoutGrid} label={t("editor.home")} size={17} onClick={() => go("review")} />
        <Tool icon={Undo2} label={t("editor.undo")} size={17} />
        <Tool icon={Redo2} label={t("editor.redo")} size={17} />
        <Tool icon={FolderOpen} label={t("editor.open")} size={17} />
        <Tool icon={Copy} label={t("editor.duplicate")} size={17} />
      </div>
      <div className="ed-crumb">
        <span>{t("editor.projects")} /</span>
        <button type="button">
          <bdi>{vod}</bdi>
          <I as={ChevronDown} size={16} />
        </button>
      </div>
      <div className="ed-right">
        <button type="button" className="ed-circle" aria-label={t("editor.autoMontage")} title={t("editor.autoMontage")}>
          <I as={Sparkles} size={19} />
        </button>
        <button
          type="button"
          className="ed-circle"
          aria-label={t("editor.settings")}
          title={t("editor.settings")}
          onClick={() => openSettings()}
        >
          <I as={Settings} size={19} />
        </button>
        <button type="button" className="ed-export">
          <I as={Upload} size={18} />
          {t("editor.export")}
        </button>
      </div>
    </header>
  );
}

function MediaPanel() {
  const { t } = useT();
  const [tab, setTab] = useState("all");
  const tabs = ["all", "video", "image", "sound"];
  return (
    <section className="ed-panel ed-media" aria-label={t("editor.rail.media")}>
      <nav className="ed-rail" aria-label={t("editor.rail")}>
        {RAIL.map((r, i) => (
          <button key={r.key} type="button" className="ed-rail-btn" aria-label={t(r.key)} aria-current={i === 0 ? "true" : undefined}>
            <I as={r.icon} size={19} />
            <span className="ed-tip" aria-hidden="true">
              {t(r.key)}
            </span>
          </button>
        ))}
      </nav>
      <div className="ed-lib">
        <button type="button" className="ed-import">
          <I as={ArrowDownToLine} size={16} />
          {t("editor.import")}
        </button>
        <div className="ed-tabs" role="tablist">
          {tabs.map((k) => (
            <button key={k} type="button" role="tab" className="ed-tab" aria-selected={tab === k} onClick={() => setTab(k)}>
              {t(`editor.tab.${k}`)}
            </button>
          ))}
        </div>
        <div className="ed-tiles">
          {SAMPLE_MEDIA.map((m) => (
            <button key={m.name} type="button" className="ed-tile">
              {m.sound ? (
                <div className="ed-tile-pic ed-tile-sound">
                  <MiniWave />
                </div>
              ) : (
                <div className="ed-tile-pic" style={{ backgroundImage: art(m.art ?? 1) }} />
              )}
              <span>
                <bdi>{m.name}</bdi>
              </span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

function MiniWave() {
  const h = [10, 18, 26, 16, 30, 22, 34, 20, 28, 14, 22, 12];
  return (
    <svg width="84" height="40" viewBox="0 0 84 40" aria-hidden="true">
      {h.map((v, i) => (
        <rect key={i} x={i * 7 + 2} y={20 - v / 2} width="3" height={v} rx="1.5" fill="#8f9294" />
      ))}
    </svg>
  );
}

function Preview() {
  const { t } = useT();
  return (
    <section className="ed-panel ed-preview" aria-label={t("editor.preview")} style={{ backgroundImage: art(1) }}>
      <div className="ed-textbox">
        <bdi>{t("editor.sample.text1")}</bdi>
        <i className="ed-handle tl" />
        <i className="ed-handle tr" />
        <i className="ed-handle bl" />
        <i className="ed-handle br" />
      </div>
      <button type="button" className="ed-glass ed-aspect" aria-label={t("editor.aspect")}>
        <span dir="ltr">16 : 9</span>
        <I as={ChevronDown} size={15} />
      </button>
      <div className="ed-glass ed-play">
        <Tool icon={SkipBack} label={t("editor.prev")} size={15} />
        <Tool icon={Pause} label={t("editor.play")} size={15} />
        <Tool icon={SkipForward} label={t("editor.next")} size={15} />
        <span className="ed-time">
          00:45 <span>/ 01:52</span>
        </span>
        <div className="ed-progress">
          <i />
        </div>
      </div>
      <div className="ed-glass ed-ptools">
        <Tool icon={Crop} label={t("editor.crop")} size={16} />
        <Tool icon={SlidersHorizontal} label={t("editor.adjust")} size={16} />
        <Tool icon={Maximize} label={t("editor.fullscreen")} size={16} />
      </div>
      <div className="ed-glass ed-volume" role="group" aria-label={t("editor.volume")}>
        <I as={Volume2} size={15} />
        <div className="ed-vol-track">
          <i />
        </div>
        <I as={Volume1} size={15} />
      </div>
    </section>
  );
}

function Field({ children, grow, label }: { children: ReactNode; grow?: number; label: string }) {
  return (
    <button type="button" className="ed-field" style={{ flex: grow ?? 1 }} aria-label={label}>
      {children}
    </button>
  );
}

function Inspector() {
  const { t } = useT();
  const [align, setAlign] = useState(0);
  const aligns: [LucideIcon, string][] = [
    [AlignLeft, "editor.alignLeft"],
    [AlignCenter, "editor.alignCenter"],
    [AlignRight, "editor.alignRight"],
    [AlignJustify, "editor.justify"],
  ];
  return (
    <section className="ed-panel ed-inspector" aria-label={t("editor.textSetting")}>
      <div className="ed-insp-head">
        <h2>{t("editor.textSetting")}</h2>
        <button type="button" className="ed-more" aria-label={t("editor.more")}>
          <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true">
            <circle cx="3" cy="4" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="9" cy="4" r="1.3" fill="currentColor" />
            <circle cx="15" cy="4" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        </button>
      </div>
      <div className="ed-card">
        <div className="ed-card-row">
          <Field grow={1.6} label={t("editor.font")}>
            <span>Nunito</span>
            <I as={ChevronDown} size={14} />
          </Field>
          <Field label={t("editor.size")}>
            <span>29</span>
            <small>px</small>
          </Field>
          <Field grow={1.25} label={t("editor.weight")}>
            <span>{t("editor.weight.black")}</span>
            <I as={ChevronDown} size={14} />
          </Field>
        </div>
        <div className="ed-card-row">
          <Field label={t("editor.lineHeight")}>
            <span>{t("editor.auto")}</span>
            <I as={ArrowDownToLine} size={14} />
          </Field>
          <Field label={t("editor.letterSpacing")}>
            <span dir="ltr">1.5%</span>
            <I as={ChevronsUpDown} size={14} />
          </Field>
          <Field label={t("editor.paragraph")}>
            <span>0</span>
            <I as={AlignJustify} size={14} />
          </Field>
        </div>
        <div className="ed-card-row">
          {aligns.map(([icon, key], i) => (
            <button key={key} type="button" className="ed-align" aria-label={t(key)} aria-pressed={align === i} onClick={() => setAlign(i)}>
              <I as={icon} size={17} />
            </button>
          ))}
          <button type="button" className="ed-align" aria-label={t("editor.italic")} aria-pressed={false}>
            <I as={Italic} size={17} />
          </button>
          <button type="button" className="ed-align" aria-label={t("editor.underline")} aria-pressed={false}>
            <I as={Underline} size={17} />
          </button>
        </div>
      </div>
      <div className="ed-card ed-prop">
        <span>{t("editor.color")}</span>
        <Field grow={1.4} label={t("editor.color")}>
          <i className="ed-swatch" style={{ background: "#5bff93" }} />
          <span dir="ltr">5BFF93</span>
          <small>{t("editor.hex")}</small>
        </Field>
        <Field label={t("editor.opacity")}>
          <span dir="ltr">100%</span>
          <I as={ChevronsUpDown} size={14} />
        </Field>
      </div>
      <div className="ed-card ed-prop">
        <span>{t("editor.border")}</span>
        <Field grow={1.4} label={t("editor.border")}>
          <i className="ed-swatch" style={{ background: "#000" }} />
          <span dir="ltr">000000</span>
          <small>{t("editor.hex")}</small>
        </Field>
        <Field label={t("editor.opacity")}>
          <span dir="ltr">0%</span>
          <I as={ChevronsUpDown} size={14} />
        </Field>
      </div>
    </section>
  );
}

function Ruler() {
  const labels = Array.from({ length: RULER_LABELS }, (_, i) => {
    const s = i * 10;
    return `${String(Math.floor(s / 60)).padStart(2, "0")} : ${String(s % 60).padStart(2, "0")}`;
  });
  const pct = (x: number) => `${x * 100}%`;
  return (
    <div className="ed-ruler" aria-hidden="true">
      {labels.map((l, i) => (
        <span key={l} className="ed-ruler-label" style={{ left: pct(RULER_FIRST + i * RULER_STEP) }}>
          {l}
        </span>
      ))}
      {labels.slice(0, -1).map((l, i) => (
        <span
          key={`d${l}`}
          className="ed-ruler-dots"
          style={{ left: pct(RULER_FIRST + i * RULER_STEP + RULER_STEP * 0.2), width: pct(RULER_STEP * 0.6) }}
        >
          {Array.from({ length: 13 }, (_, k) => (
            <i key={k} className={k === 6 ? "tall" : undefined} />
          ))}
        </span>
      ))}
    </div>
  );
}

function BlockView({ track, block, seed }: { track: Track; block: Block; seed: number }) {
  const { t } = useT();
  const name = block.labelKey ? t(block.labelKey) : block.label;
  const style = { left: `${block.from * 100}%`, width: `${(block.to - block.from) * 100}%` };
  if (track.kind === "media") {
    return (
      <div className="ed-block ed-block-media" style={style}>
        <div className="ed-thumb" style={{ backgroundImage: art(block.art ?? 1) }} />
        <span className="ed-block-name">{name}</span>
        <span className="ed-chip">
          <I as={ImageIcon} size={15} />
        </span>
        <i className="ed-edge" />
      </div>
    );
  }
  if (track.kind === "audio") {
    // About 990 px of lane at 1280 px wide; one bar + gap = 6 px.
    const bars = waveBars(Math.round(((block.to - block.from) * (block.waveTo ?? 0.6) * 990) / 6), seed);
    return (
      <div className="ed-block ed-block-audio" style={style}>
        <div className="ed-wave" style={{ width: `${(block.waveTo ?? 0.6) * 100}%` }} aria-hidden="true">
          {bars.map((h, i) => (
            <i key={i} style={{ height: `${h * 56}%` }} />
          ))}
        </div>
        <span className="ed-block-name">{name}</span>
        <span className="ed-chip">
          <I as={Music} size={15} />
        </span>
        <i className="ed-edge" />
      </div>
    );
  }
  return (
    <div className="ed-block ed-block-text" style={style}>
      <span className="ed-block-name">{name}</span>
      <span className="ed-chip">
        <I as={Type} size={16} />
      </span>
      <i className="ed-edge" />
    </div>
  );
}

function Timeline() {
  const { t } = useT();
  const kindKey = { media: "editor.track.media", audio: "editor.track.audio", text: "editor.track.text" } as const;
  return (
    <section className="ed-timeline" aria-label={t("editor.timeline")}>
      <div className="ed-tl-head">
        <div className="ed-tl-tools">
          <div className="ed-speed">
            <span>{t("editor.speed")}</span>
            <b dir="ltr">1.5X</b>
            <div className="ed-slider" role="slider" aria-label={t("editor.speed")} aria-valuenow={1.5} aria-valuemin={0.25} aria-valuemax={4}>
              <i />
            </div>
          </div>
          <div style={{ display: "flex" }}>
            <Tool icon={SquarePlus} label={t("editor.addTrack")} size={17} />
            <Tool icon={Scissors} label={t("editor.split")} size={17} />
            <Tool icon={SlidersHorizontal} label={t("editor.trimTools")} size={17} />
            <Tool icon={Trash2} label={t("editor.delete")} size={17} />
          </div>
        </div>
        <div style={{ position: "relative" }}>
          <Ruler />
          <div className="ed-playhead" style={{ left: `${PLAYHEAD * 100}%`, top: 10 }} />
        </div>
        <div />
      </div>
      <div className="ed-tracks">
        {SAMPLE_TRACKS.map((tr, ti) => (
          <div key={`${tr.kind}${tr.n}`} className={`ed-track ed-track-${tr.kind}`}>
            <div className="ed-track-head">
              <span className="ed-track-name">
                <bdi>{t(kindKey[tr.kind], { n: tr.n })}</bdi>
              </span>
              <button type="button" className="ed-sq" aria-label={t("editor.show")}>
                <I as={Eye} size={16} />
              </button>
              <button type="button" className="ed-sq" aria-label={t("editor.lock")}>
                <I as={Lock} size={15} />
              </button>
            </div>
            <div className="ed-lane">
              {tr.blocks.map((b, bi) => (
                <BlockView key={bi} track={tr} block={b} seed={ti * 7 + bi + 3} />
              ))}
            </div>
            <div />
          </div>
        ))}
        <div className="ed-track ed-overlay">
          <div />
          <div style={{ position: "relative" }}>
            <div className="ed-playline" style={{ left: `${PLAYHEAD * 100}%`, top: -43, height: "calc(100% + 43px - 20px)" }} />
          </div>
          <div />
        </div>
      </div>
    </section>
  );
}

export function EditorScreen() {
  const { t, lang } = useT();
  return (
    <div className="ed" data-lang={lang}>
      <TopBar />
      <div className="ed-row">
        <MediaPanel />
        <Preview />
        <Inspector />
      </div>
      <p className="sr-only">{t("editor.preview.note")}</p>
      <Timeline />
    </div>
  );
}
