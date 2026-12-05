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
 * T4: the toolbar's Crop opens Crop mode on the selected clip (else the MEDIA 1 clip under the
 * playhead; CropOverlay.tsx), Adjust opens that clip's Colour tab.
 *
 * The panel keeps the left-to-right order of the video controls in Arabic (editor.css .ed-preview).
 */
import "./t4.css";
import {
  ChevronDown,
  Crop,
  Maximize,
  Minimize,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent } from "react";
import { cx, noMouseFocus } from "../components/ui";
import { engine } from "../engine";
import { useT } from "../i18n/useT";
import { resolveFrame } from "./model/frame";
import { projectFrames } from "./model/ops";
import { DEFAULT_FPS, fmtClock } from "./model/time";
import type { Aspect } from "./model/types";
import { I, Tool, addFromLibrary, useMenu } from "./parts";
import { CropDone, CropLayer } from "./CropOverlay";
import { startAdjust, startCrop, useT4Ui } from "./t4store";
import { DemoPicture, LivePicture, type Level } from "./preview/LivePicture";
import { firstPillMemo, frameRect, gripFor, inRounded, pillVisibility, within, type PillMemo, type PillText, type Rect } from "./preview/look";
import { TextLayer, type Grab, type Grip } from "./preview/TextLayer";
import "./preview/textFonts.css";
import { useEditor, type EditorStore } from "./state";
import { hasClipDrag, readClipDrag } from "./timeline/dnd";
import { cssScale } from "./timeline/geometry";

const ed = useEditor.getState;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const clamp01 = (x: number) => clamp(x, 0, 1);

const LEVEL_KEY = "clipforge.editor.volume";
/** One arrow-key press on the volume slider. */
const LEVEL_STEP = 0.05;
/** The T1 volume knob's half height: its centre stays this far inside the track (px). */
const KNOB_HALF = 11;

/** The glass pills over the picture, by their `data-pill` name. */
type Pill = "aspect" | "play" | "tools" | "volume";
/** While playing, the pills over a text hide once the pointer rests this long (ms). */
const PILL_IDLE_MS = 2000;
/** The pointer counts as off the preview this long after it leaves (ms), so its edge never flickers. */
const PILL_LEAVE_MS = 250;
const NO_HIDDEN: readonly Pill[] = [];
const NO_GRIPS: readonly Grip[] = [];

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
  const cropping = useT4Ui((s) => s.cropId !== null);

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
      className={cx("ed-panel ed-preview pv", over && "is-over", full && "is-full", cropping && "is-cropping")}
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
        if (!e.currentTarget.contains(target) || target.closest(".pv-text, .ed-glass, .pv-error, .cr-layer, [role='menu']")) return;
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
        {fake ? <DemoPicture /> : <LivePicture level={level} />}
        <TextLayer frame={frame} grips={grips} grab={grab} onPlaced={placed} onGripRest={gripRest} />
        <CropLayer />
      </div>
      <CropDone />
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
        <Tool icon={Crop} label={t("editor.crop")} title={t("editor.crop.hint")} size={16} onClick={startCrop} />
        <Tool icon={SlidersHorizontal} label={t("editor.adjust")} title={t("editor.adjust.hint")} size={16} onClick={startAdjust} />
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

