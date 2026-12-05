/**
 * The media panel (docs/05 §7.5) in the T1 look: the tool rail and what it opens.
 *
 * - Media: the scan's clips (kept first, then the rest, by rank), each with its picture, name and
 *   length, and a mark when it is on the timeline. "+" adds it at the end of MEDIA 1; drag it onto
 *   a track or the preview. Sound tab: each clip's game sound ("+" puts it on AUDIO 1 at the
 *   playhead; drag it onto an audio track). Image tab and Import come in T5.
 * - Audio opens the Sound tab; Text: "Add text"; Edit: split, duplicate, detach sound, delete.
 * - Effects, Shapes, Transitions and Looks: a card saying which phase brings them.
 */
import type { LucideIcon } from "lucide-react";
import {
  ArrowDownToLine,
  Check,
  CopyPlus,
  Folder,
  Headphones,
  Palette,
  PenLine,
  Plus,
  Scissors,
  Shapes,
  Subtitles,
  ToggleRight,
  Trash2,
  Type,
  Unlink,
  WandSparkles,
} from "lucide-react";
import { useMemo, useState, type DragEvent, type KeyboardEvent } from "react";
import { cx, noMouseFocus } from "../components/ui";
import type { ClipRow } from "../engine/types";
import { engine } from "../engine";
import { fmtClock } from "../i18n/format";
import { useT } from "../i18n/useT";
import { clipLength } from "../review/why";
import { detachSound, itemById, mainTrack } from "./model/ops";
import type { Project } from "./model/types";
import { libraryClips, usedClips } from "./panels";
import { I, addFromLibrary, soonToast } from "./parts";
import { canSplitAtPlayhead, useEditor } from "./state";
import { endClipDrag, startClipDrag } from "./timeline/dnd";

const ed = useEditor.getState;

type Pane = "media" | "edit" | "effects" | "audio" | "stickers" | "transitions" | "looks" | "text";
type Tab = "all" | "video" | "image" | "sound";

const RAIL: { pane: Pane; icon: LucideIcon }[] = [
  { pane: "media", icon: Folder },
  { pane: "edit", icon: PenLine },
  { pane: "effects", icon: WandSparkles },
  { pane: "audio", icon: Headphones },
  { pane: "stickers", icon: Shapes },
  { pane: "transitions", icon: ToggleRight },
  { pane: "looks", icon: Palette },
  { pane: "text", icon: Subtitles },
];
const TABS: Tab[] = ["all", "video", "image", "sound"];
/** The rail tools that come later: the phase and what they will do. */
const SOON: Partial<Record<Pane, { phase: string; key: string }>> = {
  transitions: { phase: "T3", key: "editor.soon.transitions" },
  effects: { phase: "T4", key: "editor.soon.effects" },
  stickers: { phase: "T4", key: "editor.soon.stickers" },
  looks: { phase: "T4", key: "editor.soon.looks" },
};

/** The media panel: the tool rail and the pane it opens (see the file comment). */
export function MediaPanel() {
  const { t } = useT();
  const [pane, setPane] = useState<Pane>("media");
  const [tab, setTab] = useState<Tab>("all");

  const open = (p: Pane) => {
    setPane(p);
    if (p === "audio") setTab("sound");
    else if (p === "media" && tab === "sound") setTab("all");
  };

  const soon = SOON[pane];
  let body;
  if (pane === "media" || pane === "audio") body = <Library tab={tab} setTab={setTab} />;
  else if (pane === "text") body = <TextCard />;
  else if (pane === "edit") body = <EditCard />;
  else if (soon) body = <SoonCard title={t(`editor.rail.${pane}`)} phase={soon.phase} body={t(soon.key)} />;

  return (
    <section className="ed-panel ed-media" aria-label={t(`editor.rail.${pane}`)}>
      <nav className="ed-rail" aria-label={t("editor.rail")}>
        {RAIL.map((r) => (
          <button
            key={r.pane}
            type="button"
            className="ed-rail-btn"
            aria-label={t(`editor.rail.${r.pane}`)}
            aria-current={pane === r.pane ? "true" : undefined}
            onClick={() => open(r.pane)}
            {...noMouseFocus}
          >
            <I as={r.icon} size={19} />
            <span className="ed-tip" aria-hidden="true">
              {t(`editor.rail.${r.pane}`)}
            </span>
          </button>
        ))}
      </nav>
      {body}
    </section>
  );
}

/** The library: Import, the four tabs and the tiles. */
function Library({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  const { t } = useT();
  const clips = useEditor((s) => s.clips);
  const project = useEditor((s) => s.project) as Project;
  const list = useMemo(() => libraryClips(clips), [clips]);
  const onTimeline = useMemo(() => usedClips(project, tab === "sound" ? "audio" : "media"), [project, tab]);

  // One Tab stop for the tabs; arrows move between them (mirrored in Arabic), Home / End jump.
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
    const i = TABS.indexOf(tab);
    const step: Record<string, number> = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 };
    let next: number | null = null;
    if (e.key in step) next = (i + step[e.key] + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    setTab(TABS[next]);
    document.getElementById(`mp-tab-${TABS[next]}`)?.focus();
  };

  let tiles;
  if (tab === "image") tiles = <p className="mp-note">{t("editor.image.soon")}</p>;
  else if (!list.length) tiles = <p className="mp-note">{t("editor.library.empty")}</p>;
  else
    tiles = (
      <div className="ed-tiles mp-tiles">
        {list.map((c) => (
          <Tile key={c.id} clip={c} sound={tab === "sound"} used={onTimeline.has(c.id)} />
        ))}
      </div>
    );

  return (
    <div className="ed-lib mp-lib">
      <button
        type="button"
        className="ed-import"
        aria-disabled="true"
        title={t("editor.import.soon")}
        onClick={() => soonToast("editor.import.soon")}
        {...noMouseFocus}
      >
        <I as={ArrowDownToLine} size={16} />
        {t("editor.import")}
      </button>
      <div className="ed-tabs" role="tablist" aria-label={t("editor.rail.media")} onKeyDown={onTabKey}>
        {TABS.map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            id={`mp-tab-${k}`}
            className="ed-tab"
            aria-selected={tab === k}
            aria-controls="mp-tiles"
            tabIndex={tab === k ? 0 : -1}
            onClick={() => setTab(k)}
          >
            {t(`editor.tab.${k}`)}
          </button>
        ))}
      </div>
      <div id="mp-tiles" className="mp-scroll" role="tabpanel" aria-labelledby={`mp-tab-${tab}`}>
        {tiles}
      </div>
    </div>
  );
}

/** One clip in the library: its picture (or the sound's wave), name and length. */
function Tile({ clip, sound, used }: { clip: ClipRow; sound: boolean; used: boolean }) {
  const { t } = useT();
  const name = useEditor((s) => s.ctx.sources[clip.id]?.name ?? clip.id);
  const len = fmtClock(clipLength(clip));
  const thumb = clip.thumb_path ? engine().transport.mediaUrl(clip.thumb_path) : null;
  const as = sound ? "audio" : "media";
  const label = sound ? t("editor.tile.sound", { name, len }) : t("editor.tile", { name, len });
  // MEDIA 1 locked: the video "+" cannot add (the click still says why).
  const blocked = useEditor((s) => !sound && (!s.project || !!mainTrack(s.project)?.locked));
  const addLabel = blocked ? t("editor.media.locked") : sound ? t("editor.addSound", { name }) : t("editor.addClip", { name });

  const onDragStart = (e: DragEvent<HTMLDivElement>) => startClipDrag(e.dataTransfer, { clipId: clip.id, as });

  return (
    <div className={cx("ed-tile mp-tile", used && "is-used")} draggable onDragStart={onDragStart} onDragEnd={endClipDrag} role="group" aria-label={label}>
      {sound ? (
        <div className="ed-tile-pic ed-tile-sound">
          <MiniWave />
        </div>
      ) : (
        <div className="ed-tile-pic" style={thumb ? { backgroundImage: `url("${thumb}")` } : undefined} />
      )}
      {used ? (
        <span className="mp-used" title={t("editor.used")}>
          <I as={Check} size={12} />
          <span className="sr-only">{t("editor.used")}</span>
        </span>
      ) : null}
      <span className="mp-len" dir="ltr" aria-hidden="true">
        {len}
      </span>
      <button
        type="button"
        className="mp-add"
        aria-disabled={blocked || undefined}
        aria-label={addLabel}
        title={addLabel}
        onClick={() => addFromLibrary(clip.id, as)}
        {...noMouseFocus}
      >
        <I as={Plus} size={16} />
      </button>
      <span className="mp-name" aria-hidden="true">
        <bdi>{name}</bdi>
      </span>
    </div>
  );
}

/** The T1 sound tile's wave. */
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

/** Text: add a text item at the playhead. */
function TextCard() {
  const { t } = useT();
  return (
    <div className="mp-pane">
      <h2>{t("editor.rail.text")}</h2>
      <button type="button" className="mp-big mp-primary" onClick={() => ed().addTextAtPlayhead(t("editor.text.new"))}>
        <I as={Type} size={18} />
        {t("editor.text.add")}
      </button>
      <p>{t("editor.text.addNote")}</p>
      <p className="mp-phase">{t("editor.text.soon")}</p>
    </div>
  );
}

/** Edit: the timeline's clip tools as large buttons. */
function EditCard() {
  const { t } = useT();
  const selection = useEditor((s) => s.selection);
  const project = useEditor((s) => s.project) as Project;
  const ctx = useEditor((s) => s.ctx);
  const canSplit = useEditor(canSplitAtPlayhead);
  const one = selection.length === 1 ? itemById(project, selection[0]) : undefined;
  const canDetach = one?.kind === "media" && detachSound(project, ctx, one.id).project !== project;
  const tools: { icon: LucideIcon; key: string; run: () => void; disabled: boolean; danger?: boolean }[] = [
    { icon: Scissors, key: "editor.split", run: () => ed().splitAtPlayhead(), disabled: !canSplit },
    { icon: CopyPlus, key: "editor.duplicate", run: () => ed().duplicate(), disabled: !selection.length },
    { icon: Unlink, key: "editor.detachSound", run: () => one && ed().detachSound(one.id), disabled: !canDetach },
    { icon: Trash2, key: "editor.delete", run: () => ed().deleteSelection(false), disabled: !selection.length, danger: true },
  ];
  return (
    <div className="mp-pane">
      <h2>{t("editor.tools.title")}</h2>
      <div className="mp-grid">
        {tools.map((x) => (
          <button key={x.key} type="button" className={cx("mp-big", x.danger && "mp-danger")} disabled={x.disabled} onClick={x.run} {...noMouseFocus}>
            <I as={x.icon} size={18} />
            {t(x.key)}
          </button>
        ))}
      </div>
      {selection.length ? null : <p>{t("editor.tools.none")}</p>}
    </div>
  );
}

/** A rail tool that comes in a later phase. */
function SoonCard({ title, phase, body }: { title: string; phase: string; body: string }) {
  const { t } = useT();
  return (
    <div className="mp-pane">
      <h2>{title}</h2>
      <p className="mp-phase">{t("editor.soon.phase", { name: phase })}</p>
      <p>{body}</p>
    </div>
  );
}
