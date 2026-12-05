/**
 * The preview panel (docs/05 §7.5) in the T1 look: the picture at the playhead, the text items on
 * top of it, and the T1 glass pills (frame menu, play pill, preview tools, volume).
 *
 * - Picture: model/frame.ts resolveFrame. The real engine plays each clip's 540p proxy on two video
 *   elements and a small audio pool (preview/deck.ts), the store's clock being the master. The
 *   browser demo's fake engine has no video: it shows the clip's picture and runs the clock. Gaps
 *   are black. Until a clip's video has a frame, its picture shows.
 * - Frame: 16 : 9 fills the panel like T1; 9 : 16 is a centred tall frame (centre crop).
 * - Text: drawn as HTML at frameHeight / 1080 scale, each box kept inside the frame. The selected
 *   one has the T1 glass box with four handles: drag it to move it, drag a handle to resize it
 *   (one undo step per drag), double-click it to type (Enter = new line, Esc or a click away = done).
 * - Clips dragged from the media panel can be dropped here too (video: end of MEDIA 1; sound: AUDIO 1).
 * - A glass pill that covers a text shows while the pointer is over the preview and hides when it is
 *   elsewhere, so every word that will be exported can be read; a selected text the pointer goes
 *   into (off the pills) hides the pills over it so it can be grabbed, and one with no free spot to
 *   grab it by gets a grip above them (preview/look.ts pillVisibility, gripFor). The pills stay
 *   hidden while the pointer is within the text's reach (6 px around its box and grip), and a press
 *   there takes the text (.pv-reach). A grip stays put under the pointer until it leaves that reach.
 *
 * The panel keeps the left-to-right order of the video controls in Arabic (editor.css .ed-preview).
 */
import {
  ChevronDown,
  Crop,
  Maximize,
  Minimize,
  Move,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type PointerEvent,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { Button, CodeLine, Spinner, cx, noMouseFocus, useDelayed } from "../components/ui";
import { engine } from "../engine";
import { useT } from "../i18n/useT";
import { resolveFrame } from "./model/frame";
import { STYLE_LIMITS, projectFrames, trackById } from "./model/ops";
import { DEFAULT_FPS, fmtClock } from "./model/time";
import type { Aspect, TextItem } from "./model/types";
import { wordsToCommit } from "./panels";
import { I, Tool, addFromLibrary, soonToast, useMenu } from "./parts";
import { PreviewDeck, type DeckView, type SourceState } from "./preview/deck";
import {
  boxShare,
  clampCentre,
  firstPillMemo,
  frameRect,
  GRIP_H,
  GRIP_W,
  TEXT_REACH_PX,
  gripFor,
  inRounded,
  pillVisibility,
  textCss,
  within,
  type PillMemo,
  type PillText,
  type Rect,
} from "./preview/look";
import { forgetPreview, keepPreviews, onPreviewSettled, peekPreview, previewEntry } from "./preview/media";
import "./preview/textFonts.css";
import { useEditor, type EditorStore } from "./state";
import { hasClipDrag, readClipDrag } from "./timeline/dnd";
import { DRAG_PX, cssScale } from "./timeline/geometry";

const ed = useEditor.getState;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const clamp01 = (x: number) => clamp(x, 0, 1);

/** The preview's own volume (not part of the project), kept in this browser. */
interface Level {
  /** 0 … 1. */
  v: number;
  muted: boolean;
}
const LEVEL_KEY = "clipforge.editor.volume";
/** One arrow-key press on the volume slider. */
const LEVEL_STEP = 0.05;
/** The T1 volume knob's half height: its centre stays this far inside the track (px). */
const KNOB_HALF = 11;
/** Size of the sound pool (sounds on audio tracks at one moment; more are not played). */
const POOL = 4;
/**
 * The "Loading the clip…" badge appears when a clip's video takes longer than this (ms), fading in,
 * so a proxy already made never blinks it; the clip's picture is dimmed at once (REAL-8).
 */
const BADGE_MS = 700;
/** Media events after which the deck looks again. */
const MEDIA_EVENTS = ["loadeddata", "canplay", "canplaythrough", "seeked", "waiting", "playing"] as const;

/** The glass pills over the picture, by their `data-pill` name. */
type Pill = "aspect" | "play" | "tools" | "volume";
/** While playing, the pills over a text hide once the pointer rests this long (ms). */
const PILL_IDLE_MS = 2000;
/** The pointer counts as off the preview this long after it leaves (ms), so its edge never flickers. */
const PILL_LEAVE_MS = 250;
const NO_HIDDEN: readonly Pill[] = [];
/**
 * The grip of a selected text that lies under the pills (look.ts gripFor), in the text box's CSS px:
 * its centre `dx` from the box's centre, its bottom `dy` from the box's top.
 */
interface Grip {
  id: string;
  dx: number;
  dy: number;
}
const NO_GRIPS: readonly Grip[] = [];
/** Takes a press the panel got for the selected text `id` (TextLayer sets it). */
type Grab = (e: PointerEvent<HTMLElement>, id: string) => void;
/**
 * How far a selected text's press reach (.pv-reach) goes past its box and grip (px): TEXT_REACH_PX
 * and 1 px more. The browser's boxes are open on their right and bottom edges and it rounds the
 * pointer, so a press exactly TEXT_REACH_PX out (where the pills stay hidden) still lands on it
 * (R5V-F2). In the extra pixel a covering pill is back and above it, so it keeps its clicks.
 */
const PRESS_REACH_PX = TEXT_REACH_PX + 1;

/** An element's box on the page (CSS px). */
function boxOf(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function readLevel(): Level {
  try {
    const x: unknown = JSON.parse(localStorage.getItem(LEVEL_KEY) ?? "null");
    if (x && typeof x === "object" && "v" in x && typeof x.v === "number" && Number.isFinite(x.v)) {
      return { v: clamp01(x.v), muted: "muted" in x && x.muted === true };
    }
  } catch {
    // No storage (a private window): the default level.
  }
  return { v: 1, muted: false };
}

function keepLevel(l: Level): void {
  try {
    localStorage.setItem(LEVEL_KEY, JSON.stringify(l));
  } catch {
    // No storage: the level lasts until the window closes.
  }
}

/** The clip whose picture is at the playhead (null in a gap). */
const pictureClip = (s: EditorStore) => (s.project ? (resolveFrame(s.project, s.playhead).picture?.item.clipId ?? null) : null);
/** The text items at the playhead, TEXT 1 first. */
const textsNow = (s: EditorStore) => (s.project ? resolveFrame(s.project, s.playhead).texts : []);

/** The preview panel: picture, text items, play pill and volume (see the file comment). */
export function Preview() {
  const { t } = useT();
  const aspect = useEditor((s) => s.project?.aspect ?? "16x9");
  const empty = useEditor((s) => !s.project?.items.some((it) => it.kind === "media"));
  const transport = engine().transport;
  const fake = transport.kind === "mock";
  const panel = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [level, setLevel] = useState<Level>(readLevel);
  const [full, setFull] = useState(false);
  const [over, setOver] = useState(false);
  const playing = useEditor((s) => s.playing);
  const menu = useMenu();
  const menuOpen = menu.node !== null;

  // --- the pills over a text (preview/look.ts pillVisibility) ---------------------------------
  /** The pills hidden now. */
  const [hidden, setHidden] = useState<readonly Pill[]>(NO_HIDDEN);
  /** Boxes measured when the texts are placed (and on a resize or a font): pills and texts. */
  const boxes = useRef<{ pills: { name: Pill; rect: Rect }[]; texts: PillText[] }>({ pills: [], texts: [] });
  /** The pointer while it is over the panel; the text being dragged, resized or typed in. */
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const active = useRef<string | null>(null);
  /** The pill pressed now (it shows until the press ends). */
  const pressed = useRef<Pill | null>(null);
  /** Playing and the pointer has rested PILL_IDLE_MS. */
  const resting = useRef(false);
  const memo = useRef<PillMemo<Pill>>(firstPillMemo());
  const menuRef = useRef(menuOpen);
  menuRef.current = menuOpen;
  const idle = useRef<number | undefined>(undefined);
  const leave = useRef<number | undefined>(undefined);
  /** Grips of the selected texts that lie under the pills (rule 6). */
  const [grips, setGrips] = useState<readonly Grip[]>(NO_GRIPS);
  const gripsRef = useRef(grips);
  gripsRef.current = grips;
  /** A grip is kept where it is only because the pointer is on its text (placed again on each move). */
  const sticky = useRef(false);
  /** Takes a press the panel got within a selected text's reach (TextLayer). */
  const grab = useRef<Grab | null>(null);

  /** Works out which pills hide from what is known now. */
  const look = useCallback(() => {
    const el = panel.current;
    if (!el) return;
    const held: Pill[] = [];
    for (const p of el.querySelectorAll<HTMLElement>("[data-pill]")) {
      const name = p.dataset.pill as Pill;
      if (name === pressed.current || (name === "aspect" && menuRef.current) || p.matches(":focus-visible, :has(:focus-visible)")) held.push(name);
    }
    const r = pillVisibility(
      {
        ...boxes.current,
        pointer: pointer.current,
        held,
        resting: resting.current,
        active: active.current,
      },
      memo.current,
    );
    memo.current = r.memo;
    const next = r.hidden;
    setHidden((cur) => (cur.length === next.length && cur.every((n, i) => n === next[i]) ? cur : next.length ? next : NO_HIDDEN));
  }, []);

  /**
   * Measures the pills and texts (TextLayer calls this each time it places them), places the grips of
   * selected texts that lie under the pills, then looks. A grip stays as it is while its text is
   * dragged or typed in, and while the pointer is within its text's reach (look.ts within): it never
   * moves or vanishes from under the mouse, say after a drag that freed the text (R4-F3); it goes to
   * its new spot, or away, once the pointer leaves.
   */
  const placed = useCallback(
    (activeText: string | null) => {
      const el = panel.current;
      if (!el) return;
      active.current = activeText;
      const pills = [...el.querySelectorAll<HTMLElement>("[data-pill]")].map((p) => ({ name: p.dataset.pill as Pill, rect: boxOf(p) }));
      const boxesOfTexts = [...el.querySelectorAll<HTMLElement>(".pv-text")];
      const texts = boxesOfTexts.map((t): PillText => {
        const grip = t.querySelector(":scope > .pv-grip");
        return { id: t.dataset.text ?? "", rect: boxOf(t), selected: t.classList.contains("is-sel"), ...(grip ? { grip: boxOf(grip) } : {}) };
      });
      boxes.current = { pills, texts };
      const frameEl = el.querySelector(".pv-frame");
      const frameBox = frameEl ? boxOf(frameEl) : undefined;
      if (activeText === null) {
        const next: Grip[] = [];
        const p = pointer.current;
        let kept = false;
        texts.forEach((t, i) => {
          if (!t.selected) return;
          const spot = gripFor(t.rect, pills.map((pl) => pl.rect), frameBox);
          const sc = cssScale(boxesOfTexts[i]);
          const want = spot === null ? null : { id: t.id, dx: Math.round(spot.dx / sc), dy: Math.round(spot.dy / sc) };
          const cur = gripsRef.current.find((g) => g.id === t.id);
          if (cur && t.grip && (want === null || want.dx !== cur.dx || want.dy !== cur.dy) && p && within(p.x, p.y, t)) {
            next.push(cur);
            kept = true;
          } else if (want) next.push(want);
        });
        sticky.current = kept;
        const same = (g: Grip, h: Grip) => g.id === h.id && g.dx === h.dx && g.dy === h.dy;
        setGrips((cur) => (cur.length === next.length && cur.every((g, i) => same(g, next[i])) ? cur : next.length ? next : NO_GRIPS));
      }
      look();
    },
    [look],
  );
  useEffect(() => {
    const fonts = document.fonts;
    const again = () => placed(active.current);
    fonts?.addEventListener("loadingdone", again);
    return () => fonts?.removeEventListener("loadingdone", again);
  }, [placed]);
  // The aspect menu opening or closing changes what is held.
  useLayoutEffect(look, [menuOpen, look]);

  // While playing, the pills over a text hide once the pointer rests; any move brings them back.
  const armIdle = useCallback(() => {
    window.clearTimeout(idle.current);
    if (!ed().playing) return;
    idle.current = window.setTimeout(() => {
      resting.current = true;
      look();
    }, PILL_IDLE_MS);
  }, [look]);
  useEffect(() => {
    resting.current = false;
    armIdle();
    look();
    return () => window.clearTimeout(idle.current);
  }, [playing, armIdle, look]);
  useEffect(() => {
    const up = () => {
      if (pressed.current === null) return;
      pressed.current = null;
      look();
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.clearTimeout(leave.current);
    };
  }, [look]);

  /**
   * The pointer is over the panel at (x, y): covering pills show at once (rule 2). `hit`: the browser
   * hit-tested the event into the panel, so it is over it, even a fraction of a pixel past the edge
   * the panel's box reports (R5-REAL-3: a press at 387.0 beside a 387.28 edge is the preview's).
   */
  const pointerAt = (x: number, y: number, hit = false) => {
    window.clearTimeout(leave.current);
    // A text or handle drag holds the pointer and reports moves past the panel's edge (or past the
    // curve of its rounded corners): there the pointer is off the preview at once, so a drag released
    // outside never shows the pills for the leave's grace (R3-REAL-1, R4-REAL-1).
    const el = panel.current;
    if (el && !hit) {
      const b = el.getBoundingClientRect();
      const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
      if (!inRounded(x, y, { left: b.left, top: b.top, width: b.width, height: b.height }, radius)) {
        pointer.current = null;
        if (sticky.current) placed(active.current);
        else look();
        return;
      }
    }
    pointer.current = { x, y };
    resting.current = false;
    armIdle();
    // A grip kept under the pointer goes to its spot once the pointer leaves its text.
    if (sticky.current) placed(active.current);
    else look();
  };
  // The pointer left the panel. A native listener: React's emulated pointerleave missed the leave
  // when the node under the pointer was just replaced (the Pause icon swapped for Play: R1-5).
  // No native drag starts in the panel (the poster picture, a word): the browser would cancel the
  // pointer and fire a leave while the mouse is still over the preview (R2-2). No text selection
  // starts in it either.
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    const gone = () => {
      el.classList.remove("is-take");
      window.clearTimeout(leave.current);
      leave.current = window.setTimeout(() => {
        pointer.current = null;
        if (sticky.current) placed(active.current);
        else look();
      }, PILL_LEAVE_MS);
    };
    // Words being typed in a text: selected and dragged as in any text box (R6-REAL-2).
    const editable = (e: Event) => {
      const n = e.target as Node;
      const at = n.nodeType === Node.ELEMENT_NODE ? (n as HTMLElement) : n.parentElement;
      return at !== null && (at.isContentEditable || at.closest("input, textarea, select") !== null);
    };
    const noDrag = (e: Event) => {
      if (!editable(e)) e.preventDefault();
    };
    // A press-drag that starts on the picture never selects page text (the inspector, the ruler:
    // R5V-F3).
    const noSelect = (e: Event) => {
      if (!editable(e)) e.preventDefault();
    };
    el.addEventListener("pointerleave", gone);
    el.addEventListener("dragstart", noDrag);
    el.addEventListener("selectstart", noSelect);
    return () => {
      el.removeEventListener("pointerleave", gone);
      el.removeEventListener("dragstart", noDrag);
      el.removeEventListener("selectstart", noSelect);
    };
  }, [look, placed]);
  const isHidden = (p: Pill) => hidden.includes(p);
  /** A grip drag ended with the text stopped by the frame's edge: the grip stays under the pointer. */
  const gripRest = useCallback((id: string, dx: number, dy: number) => {
    setGrips((cur) => cur.map((g) => (g.id === id ? { id, dx, dy } : g)));
  }, []);

  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const measure = () => setSize((cur) => (cur.w === el.offsetWidth && cur.h === el.offsetHeight ? cur : { w: el.offsetWidth, h: el.offsetHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement !== null && document.fullscreenElement === panel.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const changeLevel = useCallback((next: Level) => {
    setLevel(next);
    keepLevel(next);
  }, []);

  const frame = frameRect(size.w, size.h, aspect);

  const toggleFull = () => {
    const el = panel.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void el.requestFullscreen().catch(() => undefined);
  };

  const openAspect = (el: HTMLElement) => {
    const pick = (a: Aspect) => () => ed().setAspect(a);
    menu.open(el, t("editor.aspect"), [
      { id: "16x9", label: t("editor.aspect.16x9"), dir: "ltr", onSelect: pick("16x9") },
      { id: "9x16", label: t("editor.aspect.9x16"), dir: "ltr", onSelect: pick("9x16") },
    ]);
  };

  // Clips dragged from the media panel.
  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!hasClipDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!over) setOver(true);
  };
  const onDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
  };
  const onDrop = (e: DragEvent<HTMLElement>) => {
    setOver(false);
    const clip = readClipDrag(e.dataTransfer);
    if (!clip) return;
    e.preventDefault();
    addFromLibrary(clip.clipId, clip.as);
  };

  return (
    <section
      ref={panel}
      className={cx("ed-panel ed-preview pv", over && "is-over", full && "is-full")}
      aria-label={t("editor.preview")}
      onPointerDown={(e) => {
        const target = e.target as Element;
        pressed.current = (target.closest<HTMLElement>("[data-pill]")?.dataset.pill as Pill | undefined) ?? null;
        pointerAt(e.clientX, e.clientY, e.currentTarget.contains(target));
        // A press on the picture (not on a text, a pill or the aspect menu) clears the selection. The
        // menu is drawn outside the panel (inside it in full screen) and its presses bubble here through React.
        // Within a selected text's reach where the frame clips it (beside the frame, in its rounded
        // corner, its snapped edge) the press takes that text instead: a press beside a grip the
        // frame's edge stopped keeps the text (R5-2) and moves it (R6-N1). The topmost text wins.
        if (!e.currentTarget.contains(target) || target.closest(".pv-text, .ed-glass, .pv-error, [role='menu']")) return;
        const near = boxes.current.texts.filter((tx) => tx.selected && within(e.clientX, e.clientY, tx)).at(-1);
        if (near) grab.current?.(e, near.id);
        else ed().clearSelection();
      }}
      onPointerMove={(e) => {
        // A move the browser hit-tested here, not one a drag's pointer capture sends from anywhere.
        const target = e.target as Element;
        const hit = e.currentTarget.contains(target) && !target.hasPointerCapture(e.pointerId);
        pointerAt(e.clientX, e.clientY, hit);
        // On the panel's own surface within a selected text's reach a press takes that text (above):
        // the pointer shows the move shape there too (R7-3).
        const take =
          hit &&
          !target.closest(".pv-text, .ed-glass, .pv-error, [role='menu']") &&
          boxes.current.texts.some((tx) => tx.selected && within(e.clientX, e.clientY, tx));
        e.currentTarget.classList.toggle("is-take", take);
      }}
      onFocus={look}
      onBlur={() => window.setTimeout(look)}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="pv-frame" style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}>
        <Still />
        {fake ? null : <LivePicture level={level} />}
        <TextLayer frame={frame} grips={grips} grab={grab} onPlaced={placed} onGripRest={gripRest} />
      </div>
      {empty ? (
        <p className="pv-empty">
          <span>{t("editor.preview.empty")}</span>
        </p>
      ) : null}
      <button
        type="button"
        className={cx("ed-glass ed-aspect", isHidden("aspect") && "is-hidden")}
        data-pill="aspect"
        aria-label={`${t("editor.aspect")} ${t(`editor.aspect.${aspect}`)}`}
        aria-haspopup="menu"
        onClick={(e) => openAspect(e.currentTarget)}
        {...noMouseFocus}
      >
        <span dir="ltr">{t(`editor.aspect.${aspect}`)}</span>
        <I as={ChevronDown} size={15} />
      </button>
      <PlayPill hidden={isHidden("play")} />
      <div className={cx("ed-glass ed-ptools", isHidden("tools") && "is-hidden")} data-pill="tools">
        <Tool icon={Crop} label={t("editor.crop")} title={t("editor.crop.soon")} size={16} soon onClick={() => soonToast("editor.crop.soon")} />
        <Tool
          icon={SlidersHorizontal}
          label={t("editor.adjust")}
          title={t("editor.adjust.soon")}
          size={16}
          soon
          onClick={() => soonToast("editor.adjust.soon")}
        />
        <Tool
          icon={full ? Minimize : Maximize}
          label={full ? t("editor.exitFullscreen") : t("editor.fullscreen")}
          size={16}
          onClick={toggleFull}
        />
      </div>
      <VolumePill level={level} onChange={changeLevel} hidden={isHidden("volume")} />
      {menu.node}
    </section>
  );
}

/** The picture of the clip at the playhead (the fake engine's picture; the real one's poster); black in a gap. */
function Still() {
  const clipId = useEditor(pictureClip);
  const thumb = useEditor((s) => (clipId ? (s.clips.find((c) => c.id === clipId)?.thumb_path ?? null) : null));
  const url = thumb ? engine().transport.mediaUrl(thumb) : null;
  return <div className="pv-still" style={url ? { backgroundImage: `url("${url}")` } : undefined} />;
}

const NO_VIEW: DeckView = { shown: null, loading: false, error: null };
const sameView = (a: DeckView, b: DeckView) =>
  a.shown === b.shown && a.loading === b.loading && a.error?.clipId === b.error?.clipId && a.error?.code === b.error?.code;

/** The real engine's video: two picture elements, the sound pool, the spinner and the error card. */
function LivePicture({ level }: { level: Level }) {
  const { t, rtl } = useT();
  const transport = engine().transport;
  const videoA = useRef<HTMLVideoElement>(null);
  const videoB = useRef<HTMLVideoElement>(null);
  const pool = useRef<(HTMLAudioElement | null)[]>([]);
  const deck = useRef<PreviewDeck | null>(null);
  const levelRef = useRef(level);
  const runRef = useRef<() => void>(() => undefined);
  const [view, setView] = useState<DeckView>(NO_VIEW);
  const waiting = view.loading && !view.error;
  const badge = useDelayed(waiting, BADGE_MS);

  const urlOf = useCallback((proxyPath: string) => transport.mediaUrl(proxyPath), [transport]);

  useEffect(() => {
    const a = videoA.current;
    const b = videoB.current;
    if (!a || !b) return;
    const audios = pool.current.filter((x): x is HTMLAudioElement => x !== null);
    // The clips one pass asks for: those still waiting to be asked are kept, the rest dropped.
    const asked = new Set<string>();
    // A drag (the ruler, the bar, a block) or a held key may be scrubbing: proxies are asked for only
    // once wanted for WANT_MS then, and at once otherwise (preview/media.ts; the review's R1-1).
    let pressing = false;
    let repeating = false;
    const source = (clipId: string): SourceState => {
      asked.add(clipId);
      const e = previewEntry(clipId, !pressing && !repeating);
      if (e.state === "loading" || e.state === "waiting") return { state: "loading" };
      if (e.state === "error") return { state: "error", code: e.error.code };
      return { state: "ready", source: { url: urlOf(e.reply.proxy_path), t0: e.reply.proxy_t0_s } };
    };
    const d = new PreviewDeck({ videos: [a, b], audios, source, setBuffering: (on) => ed().setBuffering(on) });
    deck.current = d;

    // Store changes, media events and proxy replies all bring the deck in line; a change made while
    // it syncs (its own setBuffering) runs one more pass instead of nesting.
    let busy = false;
    let again = false;
    const run = () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const s = ed();
          if (!s.project) break;
          asked.clear();
          const v = d.sync({ project: s.project, playhead: s.playhead, playing: s.playing, volume: levelRef.current.v, muted: levelRef.current.muted });
          keepPreviews(asked);
          setView((cur) => (sameView(cur, v) ? cur : v));
        } while (again);
      } finally {
        busy = false;
      }
    };
    runRef.current = run;
    const onError = (e: Event) => {
      d.failed(e.currentTarget as HTMLMediaElement);
      run();
    };
    const els: HTMLMediaElement[] = [a, b, ...audios];
    for (const el of els) {
      for (const n of MEDIA_EVENTS) el.addEventListener(n, run);
      el.addEventListener("error", onError);
    }
    const offStore = useEditor.subscribe(run);
    const offPreview = onPreviewSettled(run);
    const down = () => {
      pressing = true;
    };
    const up = () => {
      if (!pressing) return;
      pressing = false;
      run();
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.repeat) repeating = true;
    };
    const keyUp = () => {
      if (!repeating) return;
      repeating = false;
      run();
    };
    const lost = () => {
      pressing = false;
      repeating = false;
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", lost);
    run();
    return () => {
      offStore();
      offPreview();
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", lost);
      for (const el of els) {
        for (const n of MEDIA_EVENTS) el.removeEventListener(n, run);
        el.removeEventListener("error", onError);
      }
      runRef.current = () => undefined;
      deck.current = null;
      d.dispose();
      keepPreviews([]);
    };
  }, [urlOf]);

  useEffect(() => {
    levelRef.current = level;
    runRef.current();
  }, [level]);

  const retry = () => {
    const err = view.error;
    if (!err) return;
    const e = peekPreview(err.clipId);
    if (e?.state === "ready") deck.current?.reset(urlOf(e.reply.proxy_path));
    forgetPreview(err.clipId);
    runRef.current();
  };

  return (
    <>
      <video ref={videoA} className={cx("pv-video", view.shown === 0 && "is-on")} muted playsInline preload="auto" disablePictureInPicture aria-hidden="true" />
      <video ref={videoB} className={cx("pv-video", view.shown === 1 && "is-on")} muted playsInline preload="auto" disablePictureInPicture aria-hidden="true" />
      {Array.from({ length: POOL }, (_, i) => (
        <audio
          key={i}
          ref={(el) => {
            pool.current[i] = el;
          }}
          preload="auto"
          aria-hidden="true"
        />
      ))}
      {waiting ? (
        // With no video up (the clip's proxy is being made or loaded), the clip's own picture is
        // dimmed at once, so it never passes for the frame at the playhead (REAL-8); the badge
        // comes only when the wait is long enough to read it.
        <div className={cx("pv-spin", view.shown === null && "is-wait")} role="status">
          {badge ? (
            <span className="pv-spin-badge" dir={rtl ? "rtl" : "ltr"}>
              <Spinner size={20} />
              <span>{t("editor.preview.loading")}</span>
            </span>
          ) : null}
        </div>
      ) : null}
      {view.error ? (
        <div className="pv-error" role="alert">
          <p>{t("editor.preview.failed")}</p>
          <CodeLine code={view.error.code} />
          <Button icon={RotateCcw} onClick={retry}>
            {t("action.retry")}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** A text drag in progress: moving the box, or resizing it from a handle. */
type TextGesture = {
  id: string;
  pointerId: number;
  startX: number;
  startY: number;
  /** Screen px per CSS px (the demo's zoom). */
  scale: number;
  moved: boolean;
} & (
  | {
      kind: "move";
      x0: number;
      y0: number;
      wFrac: number;
      hFrac: number;
      /** Pressed on the grip: its place then (CSS px, as Grip) and the box's height. */
      grip: { dx: number; dy: number; boxH: number } | null;
    }
  | { kind: "size"; size0: number; cx: number; cy: number; dist0: number }
);

/** What a drag shows before it is committed on release. */
interface TextDraft {
  id: string;
  x?: number;
  y?: number;
  size?: number;
  /** A grip drag the frame's edge stopped: the grip's place, so it stays under the pointer (CSS px, as Grip). */
  grip?: { dx: number; dy: number };
}

const HANDLES = ["tl", "tr", "bl", "br"] as const;

/** One arrow-key step for a focused text box, as a share of the frame (Shift: ten steps). */
const TEXT_NUDGE = 0.005;
const ARROW_MOVE: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/**
 * The text items at the playhead, drawn over the picture; `onPlaced` runs each time they are placed,
 * with the text being dragged, resized or typed in. A selected text that lies under the pills gets
 * its grip (`grips`): drag it to move the text. When the frame's edge stops the text, the grip goes on
 * under the pointer (inside the frame) and stays there after the drag (`onGripRest`), so pressing
 * again without moving takes the text again (R4-F3).
 */
function TextLayer({
  frame,
  grips,
  grab,
  onPlaced,
  onGripRest,
}: {
  frame: Rect;
  grips: readonly Grip[];
  /** Set by the layer: takes a press the panel got for a selected text (see below). */
  grab: MutableRefObject<Grab | null>;
  onPlaced: (active: string | null) => void;
  onGripRest: (id: string, dx: number, dy: number) => void;
}) {
  const { t } = useT();
  const texts = useEditor(useShallow(textsNow));
  const selection = useEditor((s) => s.selection);
  const [draft, setDraft] = useState<TextDraft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const gesture = useRef<TextGesture | null>(null);
  const draftRef = useRef<TextDraft | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  draftRef.current = draft;
  const selected = useMemo(() => new Set(selection), [selection]);

  // Every box stays inside the frame however long its words are (the centre in the project is
  // kept; only the drawing moves). Runs after each render: the boxes' sizes are known then.
  useLayoutEffect(() => {
    const el = layer.current;
    if (el && frame.width > 0 && frame.height > 0) {
      for (const box of el.querySelectorAll<HTMLElement>(".pv-text")) {
        const it = texts.find((x) => x.id === box.dataset.text);
        if (!it) continue;
        const d = draft?.id === it.id ? draft : null;
        box.style.left = `${clampCentre(d?.x ?? it.x, boxShare(box.offsetWidth, frame.width)) * 100}%`;
        box.style.top = `${clampCentre(d?.y ?? it.y, boxShare(box.offsetHeight, frame.height)) * 100}%`;
      }
    }
    onPlaced(draft?.id ?? editing);
  });

  // The edited text left the playhead (or was deleted): typing ends.
  useEffect(() => {
    if (editing && !texts.some((it) => it.id === editing)) setEditing(null);
  }, [editing, texts]);

  // Esc cancels a drag (before the editor's own Esc clears the selection).
  useEffect(() => {
    if (!draft) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !gesture.current) return;
      e.preventDefault();
      gesture.current = null;
      setDraft(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draft]);

  const locked = (it: TextItem) => {
    const p = ed().project;
    return !p || (trackById(p, it.trackId)?.locked ?? true);
  };

  const press = (e: PointerEvent<HTMLElement>, it: TextItem) => {
    if (e.button !== 0) return;
    const s = ed();
    if (e.ctrlKey || e.metaKey) s.select([it.id], "toggle");
    else if (e.shiftKey) s.select([it.id], "add");
    else if (!s.selection.includes(it.id) || s.selection.length > 1) s.select([it.id]);
    return !locked(it);
  };

  /** A press on a text's box (or for it: {@link grab}) starts moving it once it goes DRAG_PX. */
  const startMove = (e: PointerEvent<HTMLElement>, it: TextItem, box: HTMLElement, fromGrip: boolean) => {
    box.setPointerCapture(e.pointerId);
    const onGrip = fromGrip ? grips.find((g) => g.id === it.id) : undefined;
    gesture.current = {
      kind: "move",
      grip: onGrip ? { dx: onGrip.dx, dy: onGrip.dy, boxH: box.offsetHeight } : null,
      id: it.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scale: cssScale(box),
      moved: false,
      // From where the box is drawn (kept inside the frame), not the stored centre.
      x0: parseFloat(box.style.left) / 100 || it.x,
      y0: parseFloat(box.style.top) / 100 || it.y,
      wFrac: boxShare(box.offsetWidth, frame.width),
      hFrac: boxShare(box.offsetHeight, frame.height),
    };
  };

  const onBoxDown = (e: PointerEvent<HTMLDivElement>, it: TextItem) => {
    if (editing === it.id) {
      // A press on the typing box's own edge (its 1-px border; the padding is the words': R7-1) keeps
      // typing: the caret goes to the nearest place in the words instead of focus leaving them.
      const words = e.currentTarget.querySelector<HTMLElement>(".pv-edit");
      if (words && !words.contains(e.target as Node) && e.button === 0) {
        e.preventDefault();
        caretNear(words, e.clientX, e.clientY);
        selectByDrag(words, e.pointerId);
      }
      return;
    }
    // Focus stays where it was (Space keeps playing) and no words get highlighted.
    e.preventDefault();
    if (!press(e, it) || e.ctrlKey || e.metaKey || e.shiftKey) return;
    startMove(e, it, e.currentTarget, (e.target as Element).closest(".pv-grip") !== null);
  };

  // A press the panel got within a selected text's reach, where the frame clips the text's own
  // reach (.pv-reach): beside the frame, or in the last pixel the browser snaps the frame's edge to
  // (R6-N1). It takes the text as a press on its box would.
  useLayoutEffect(() => {
    grab.current = (e, id) => {
      const it = texts.find((x) => x.id === id);
      const box = it ? layer.current?.querySelector<HTMLElement>(`.pv-text[data-text="${CSS.escape(id)}"]`) : null;
      if (!it || !box || editing === id || e.button !== 0) return;
      e.preventDefault();
      if (!press(e, it) || e.ctrlKey || e.metaKey || e.shiftKey) return;
      startMove(e, it, box, false);
    };
  });

  const onHandleDown = (e: PointerEvent<HTMLElement>, it: TextItem) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (locked(it)) return;
    const box = e.currentTarget.parentElement;
    if (!box) return;
    const r = box.getBoundingClientRect();
    const cx0 = r.left + r.width / 2;
    const cy0 = r.top + r.height / 2;
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = {
      kind: "size",
      id: it.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scale: cssScale(box),
      moved: false,
      size0: it.style.size,
      cx: cx0,
      cy: cy0,
      dist0: Math.max(1, Math.hypot(e.clientX - cx0, e.clientY - cy0)),
    };
  };

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    const dx = (e.clientX - g.startX) / g.scale;
    const dy = (e.clientY - g.startY) / g.scale;
    if (!g.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    g.moved = true;
    if (g.kind === "move") {
      if (frame.width <= 0 || frame.height <= 0) return;
      const wantX = g.x0 + dx / frame.width;
      const wantY = g.y0 + dy / frame.height;
      const x = clampCentre(wantX, g.wFrac);
      const y = clampCentre(wantY, g.hFrac);
      const d: TextDraft = { id: g.id, x, y };
      if (g.grip && (x !== wantX || y !== wantY)) {
        // The grip goes on with the pointer as far as the frame lets it (the frame clips the rest).
        const cx = x * frame.width + g.grip.dx;
        const top = y * frame.height - g.grip.boxH / 2 + g.grip.dy - GRIP_H;
        const gx = clamp(cx + (wantX - x) * frame.width, GRIP_W / 2, frame.width - GRIP_W / 2);
        const gt = clamp(top + (wantY - y) * frame.height, 0, frame.height - GRIP_H);
        d.grip = { dx: Math.round(g.grip.dx + gx - cx), dy: Math.round(g.grip.dy + gt - top) };
      }
      setDraft(d);
    } else {
      const k = Math.hypot(e.clientX - g.cx, e.clientY - g.cy) / g.dist0;
      const [lo, hi] = STYLE_LIMITS.size;
      setDraft({ id: g.id, size: Math.round(clamp(g.size0 * k, lo, hi)) });
    }
  };

  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    gesture.current = null;
    const d = draftRef.current;
    setDraft(null);
    if (!g.moved || !d || d.id !== g.id) return;
    if (g.kind === "move" && d.grip) onGripRest(g.id, d.grip.dx, d.grip.dy);
    if (g.kind === "move" && d.x !== undefined && d.y !== undefined) ed().setItemProps(g.id, { x: d.x, y: d.y });
    else if (g.kind === "size" && d.size !== undefined) ed().setItemProps(g.id, { style: { size: d.size } });
  };

  const onCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.pointerId !== e.pointerId) return;
    gesture.current = null;
    setDraft(null);
  };

  const edit = (it: TextItem) => {
    if (locked(it)) return;
    ed().select([it.id]);
    setEditing(it.id);
  };

  const onBoxKey = (e: KeyboardEvent<HTMLDivElement>, it: TextItem) => {
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      edit(it);
      return;
    }
    // Arrows move the focused text (not the playhead): a small step, Shift for ten. One undo
    // step for a run of presses. The frame is LTR in both languages, so → is always right.
    const dir = ARROW_MOVE[e.key];
    if (!dir || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (locked(it) || frame.width <= 0 || frame.height <= 0) return;
    const step = TEXT_NUDGE * (e.shiftKey ? 10 : 1);
    const box = e.currentTarget;
    ed().select([it.id]);
    ed().setItemProps(
      it.id,
      {
        x: clampCentre(it.x + dir[0] * step, boxShare(box.offsetWidth, frame.width)),
        y: clampCentre(it.y + dir[1] * step, boxShare(box.offsetHeight, frame.height)),
      },
      { coalesceKey: `nudge:${it.id}` },
    );
  };

  return (
    <div ref={layer} className="pv-texts" onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel}>
      {texts.map((it) => {
        const d = draft?.id === it.id ? draft : null;
        const size = d?.size ?? it.style.size;
        const css: CSSProperties = {
          ...textCss({ ...it.style, size }, frame.height, it.text),
          left: `${(d?.x ?? it.x) * 100}%`,
          top: `${(d?.y ?? it.y) * 100}%`,
        };
        const sel = selected.has(it.id);
        const typing = editing === it.id;
        const placedGrip = sel && !typing ? grips.find((g) => g.id === it.id) : undefined;
        const grip = placedGrip && d?.grip ? { ...placedGrip, ...d.grip } : placedGrip;
        return (
          <div
            key={it.id}
            className={cx("pv-text", sel && "is-sel", typing && "is-typing", d && "is-dragging")}
            style={css}
            data-text={it.id}
            role={typing ? undefined : "button"}
            tabIndex={typing ? undefined : 0}
            aria-label={typing ? undefined : t("editor.text.box", { name: it.text.trim() || t("editor.text.empty") })}
            onPointerDown={(e) => onBoxDown(e, it)}
            onDoubleClick={() => edit(it)}
            onKeyDown={typing ? undefined : (e) => onBoxKey(e, it)}
          >
            {sel && !typing ? (
              // The text's reach for presses (look.ts within): its box, its grip and everything between
              // them, and TEXT_REACH_PX around, where the pills over it stay hidden (R4-F2). Under the
              // words, handles and grip; a shown pill is above it. Offsets are from the padding box, so
              // the box's 1-px border is counted (-1px: R5V-F2), and PRESS_REACH_PX is 1 px more than
              // TEXT_REACH_PX, so a press on the reach's far edge is still the text's.
              <span
                className="pv-reach"
                style={
                  grip
                    ? {
                        left: `calc(min(-1px, 50% + ${grip.dx - GRIP_W / 2}px) - ${PRESS_REACH_PX}px)`,
                        right: `calc(min(-1px, 50% - ${grip.dx + GRIP_W / 2}px) - ${PRESS_REACH_PX}px)`,
                        top: Math.min(-1, grip.dy - GRIP_H - 1) - PRESS_REACH_PX,
                        bottom: `calc(min(-1px, 100% - ${grip.dy - 1}px) - ${PRESS_REACH_PX}px)`,
                      }
                    : undefined
                }
                aria-hidden="true"
              />
            ) : null}
            {typing ? (
              <EditWords key={it.id} item={it} onDone={() => setEditing(null)} />
            ) : (
              <div className="pv-words" dir="auto">
                {it.text}
              </div>
            )}
            {sel && !typing
              ? HANDLES.map((h) => (
                  <i key={h} className={cx("ed-handle", h)} title={t("editor.text.resize")} onPointerDown={(e) => onHandleDown(e, it)} />
                ))
              : null}
            {grip ? (
              // Above the pills (outside the text's own box, so 1 px for its border).
              <span className="pv-grip" style={{ top: grip.dy - GRIP_H - 1, left: `calc(50% + ${grip.dx}px)` }} title={t("editor.text.grip")} aria-hidden="true">
                <I as={Move} size={13} />
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** Words of a text item from an edit box: its lines as typed. */
function wordsOf(el: HTMLElement): string {
  return el.innerText.replace(/\r\n?/g, "\n");
}

/**
 * Typing on the preview: the words are filled in once and then belong to the browser; every change
 * goes to the project (one undo step while typing goes on). Enter adds a line; Esc or a click away ends.
 */
function EditWords({ item, onDone }: { item: TextItem; onDone: () => void }) {
  const { t } = useT();
  const box = useRef<HTMLDivElement>(null);
  const first = useRef(item.text);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.textContent = first.current;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }, []);

  return (
    <div
      ref={box}
      className="pv-words pv-edit"
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      dir="auto"
      role="textbox"
      aria-multiline="true"
      aria-label={t("editor.text.words")}
      spellCheck={false}
      onInput={(e) => {
        // An emptied box saves nothing: the last words come back when typing ends.
        const words = wordsToCommit(wordsOf(e.currentTarget));
        if (words !== null) ed().setItemProps(item.id, { text: words }, { coalesceKey: `text:${item.id}` });
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      onBlur={onDone}
      onPointerDown={(e) => e.stopPropagation()}
    />
  );
}

/** ⏮ ⏯ ⏭, "mm:ss / mm:ss" and the bar that scrubs; `hidden`: it hides for a text under it. */
function PlayPill({ hidden }: { hidden: boolean }) {
  const { t } = useT();
  const playing = useEditor((s) => s.playing);
  const fps = useEditor((s) => s.project?.fps ?? DEFAULT_FPS);
  const total = useEditor((s) => (s.project ? projectFrames(s.project) : 0));
  const at = useEditor((s) => Math.floor(s.playhead));
  const bar = useRef<HTMLDivElement>(null);
  const scrub = useRef<{ pointerId: number; resume: boolean } | null>(null);

  const seekTo = (clientX: number) => {
    const el = bar.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const f = r.width > 0 ? clamp01((clientX - r.left) / r.width) : 0;
    ed().setPlayhead(Math.round(f * total));
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || total <= 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const s = ed();
    scrub.current = { pointerId: e.pointerId, resume: s.playing };
    if (s.playing) s.pause();
    seekTo(e.clientX);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (scrub.current?.pointerId === e.pointerId) seekTo(e.clientX);
  };
  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    const sc = scrub.current;
    if (sc?.pointerId !== e.pointerId) return;
    scrub.current = null;
    if (sc.resume) ed().play();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const now = Math.round(ed().playhead);
    const to =
      e.key === "ArrowLeft" || e.key === "ArrowDown"
        ? now - fps
        : e.key === "ArrowRight" || e.key === "ArrowUp"
          ? now + fps
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? total
              : null;
    if (to === null) return;
    e.preventDefault();
    ed().setPlayhead(to);
  };

  const cur = fmtClock(at, fps);
  const end = fmtClock(total, fps);
  const pct = total > 0 ? clamp01(at / total) * 100 : 0;
  return (
    <div className={cx("ed-glass ed-play", hidden && "is-hidden")} data-pill="play">
      <Tool icon={SkipBack} label={t("editor.prev")} size={15} onClick={() => ed().seekCut(-1)} />
      <Tool icon={playing ? Pause : Play} label={playing ? t("editor.pause") : t("editor.play")} size={15} onClick={() => ed().toggle()} />
      <Tool icon={SkipForward} label={t("editor.next")} size={15} onClick={() => ed().seekCut(1)} />
      <span className="ed-time" aria-hidden="true">
        {cur} <span>/ {end}</span>
      </span>
      <div
        ref={bar}
        className="ed-progress pv-bar"
        role="slider"
        tabIndex={0}
        aria-label={t("editor.playhead")}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={Math.min(at, total)}
        aria-valuetext={t("editor.preview.time", { cur, total: end })}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onKeyDown={onKey}
      >
        <i style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/**
 * The T1 volume pill: the speaker mutes, the knob sets the preview's volume (0 … 1); `hidden`: it
 * hides for a text under it.
 */
function VolumePill({ level, onChange, hidden }: { level: Level; onChange: (l: Level) => void; hidden: boolean }) {
  const { t } = useT();
  const drag = useRef<number | null>(null);

  const setFrom = (el: HTMLElement, clientY: number) => {
    const r = el.getBoundingClientRect();
    const pad = KNOB_HALF * (el.offsetHeight > 0 ? r.height / el.offsetHeight : 1);
    const span = r.height - 2 * pad;
    const v = span > 0 ? clamp01(1 - (clientY - r.top - pad) / span) : level.v;
    onChange({ v: Math.round(v * 100) / 100, muted: false });
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowUp" || e.key === "ArrowRight" ? LEVEL_STEP : e.key === "ArrowDown" || e.key === "ArrowLeft" ? -LEVEL_STEP : 0;
    const to = step ? clamp01(Math.round((level.v + step) * 100) / 100) : e.key === "Home" ? 0 : e.key === "End" ? 1 : null;
    if (to === null) return;
    e.preventDefault();
    onChange({ v: to, muted: false });
  };

  const shown = level.muted ? 0 : level.v;
  return (
    <div className={cx("ed-glass ed-volume", hidden && "is-hidden")} data-pill="volume" role="group" aria-label={t("editor.volume")}>
      <button
        type="button"
        className="pv-mute"
        aria-label={level.muted ? t("editor.unmute") : t("editor.mute")}
        title={level.muted ? t("editor.unmute") : t("editor.mute")}
        aria-pressed={level.muted}
        onClick={() => onChange({ ...level, muted: !level.muted })}
        {...noMouseFocus}
      >
        <I as={level.muted ? VolumeX : Volume2} size={15} />
      </button>
      <div
        className="ed-vol-track pv-vol"
        role="slider"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t("editor.volume")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(shown * 100)}
        aria-valuetext={`${Math.round(shown * 100)}%`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = e.pointerId;
          setFrom(e.currentTarget, e.clientY);
        }}
        onPointerMove={(e) => {
          if (drag.current === e.pointerId) setFrom(e.currentTarget, e.clientY);
        }}
        onPointerUp={(e) => {
          if (drag.current === e.pointerId) drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onKeyDown={onKey}
      >
        <i style={{ top: `calc(${KNOB_HALF}px + ${1 - shown} * (100% - ${2 * KNOB_HALF}px))` }} />
      </div>
      <I as={Volume1} size={15} />
    </div>
  );
}

/** Where the caret would go in typed words for a point (kept inside the words' box first). */
function caretAt(words: HTMLElement, x: number, y: number): { node: Node; offset: number } | null {
  const r = words.getBoundingClientRect();
  const px = Math.min(Math.max(x, r.left + 1), r.right - 1);
  const py = Math.min(Math.max(y, r.top + 1), r.bottom - 1);
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const pos = doc.caretPositionFromPoint?.(px, py);
  if (pos) return words.contains(pos.offsetNode) ? { node: pos.offsetNode, offset: pos.offset } : null;
  const range = doc.caretRangeFromPoint?.(px, py);
  return range && words.contains(range.startContainer) ? { node: range.startContainer, offset: range.startOffset } : null;
}

/**
 * After a press on the typing box's edge put the caret in (caretNear), a drag from there selects
 * words up to the pointer, as a drag from inside the words does (R7-1).
 */
function selectByDrag(words: HTMLElement, pointerId: number): void {
  const move = (ev: globalThis.PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    const to = caretAt(words, ev.clientX, ev.clientY);
    const sel = window.getSelection();
    if (to && sel && sel.rangeCount > 0) sel.extend(to.node, to.offset);
  };
  const up = (ev: globalThis.PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
}

/**
 * Puts the caret in typed words at the place nearest a point (the point is kept inside the words'
 * box first): for a press on the typing box's edge, which is not part of the words (R7-1).
 */
function caretNear(words: HTMLElement, x: number, y: number): void {
  const at = caretAt(words, x, y);
  words.focus({ preventScroll: true });
  const sel = window.getSelection();
  if (!sel) return;
  if (at) {
    sel.collapse(at.node, at.offset);
    return;
  }
  const end = document.createRange();
  end.selectNodeContents(words);
  end.collapse(false);
  sel.removeAllRanges();
  sel.addRange(end);
}
