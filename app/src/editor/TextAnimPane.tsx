/**
 * The Text pane (docs/05 §8.7): Add text (T2), Word-by-word captions, and the 9 text animation tiles.
 *
 * - Each tile shows a characteristic still of its animation at rest (Pop at its peak, Typewriter half
 *   typed, Glitch with its ghosts, Slide part-way in), drawn by the real text drawing
 *   (preview/graphics.ts) on a sample line in the UI's language; hovered or focused it plays at most
 *   3 times; under reduced motion it stays still. Grey until the line's font has loaded.
 * - Click → that In animation on the selected text (its Animation tab opens), or a new text at the
 *   playhead that has it (one undo step). The tile of the selected text's In animation is marked.
 * - Word-by-word captions: the words heard in the selected clips (or every clip on the timeline)
 *   become word-by-word texts on a Captions track. None heard: `editor.text.noWords` says why.
 */
import { Captions, Type } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cx } from "../components/ui";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { addText } from "./model/ops";
import { setTextAnim } from "./model/captions";
import { TEXT_ANIM_TILES, animDefaultFrames, textAnimKind } from "./model/catalog";
import { REST, TILE_STILL_Q, animAtQ, kineticTimes, popFrames, textAnimAt } from "./model/textAnim";
import { DEFAULT_TEXT_STYLE, type Project, type TextItem } from "./model/types";
import { drawTextState } from "./preview/graphics";
import { ensureFonts, layoutText } from "./preview/textLayout";
import { I } from "./parts";
import { useEditor } from "./state";
import { openAnimTab } from "./AnimationCard";
import { reducedMotion } from "./TransitionPane";

const ed = useEditor.getState;

/** The tile's frame of reference: a 16:9 output this size, drawn to fit the tile. */
const TILE_OUT_W = 480;
const TILE_OUT_H = 270;
/** The tile's loop: frames per second, frames held at rest after the animation. */
const TILE_FPS = 30;
const TILE_HOLD = 18;
const TILE_LOOPS = 3;

/** The sample text a tile draws: the default text look, larger, in the UI language's face. */
function sampleItem(kind: string, text: string, arabic: boolean): TextItem {
  const anim = animDefaultFrames(kind, TILE_FPS);
  const inDur = anim ?? 36;
  const dur = inDur + TILE_HOLD;
  return {
    id: `tile-${kind}`,
    kind: "text",
    trackId: "",
    start: 0,
    dur,
    text,
    style: { ...DEFAULT_TEXT_STYLE, font: arabic ? "Cairo" : "Nunito", size: 300, letterSpacing: 0, border: "#000000", borderOpacity: 1 },
    x: 0.5,
    y: 0.5,
    animIn: { kind, dur: kind === "kinetic" ? dur : inDur },
    animOut: null,
    wordAt: null,
    at916: null,
  };
}

/** Draws `item` at item frame `frame` (null: the tile's still) on a tile canvas; false until fonts are in. */
function paintTile(canvas: HTMLCanvasElement, item: TextItem, kind: string, frame: number | null): boolean {
  const layout = layoutText(item, "16x9", TILE_OUT_W, TILE_OUT_H);
  const ctx = canvas.getContext("2d");
  if (!layout || !ctx) return false;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(2, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(2, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const scale = Math.min(w / TILE_OUT_W, h / TILE_OUT_H);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.setTransform(scale, 0, 0, scale, (w - TILE_OUT_W * scale) / 2, (h - TILE_OUT_H * scale) / 2);
  let st;
  if (frame !== null) st = textAnimAt(item, frame, TILE_FPS);
  else if (kind === "kinetic") {
    // The last word mid-pop, the ones before it shown.
    const at = kineticTimes(item, TILE_FPS);
    st = textAnimAt(item, (at[at.length - 1] ?? 0) + Math.floor(popFrames(TILE_FPS) / 2), TILE_FPS);
  }
  else st = animAtQ(kind, TILE_STILL_Q[kind] ?? 1, item);
  drawTextState(ctx, item, layout, st ?? REST, scale);
  return true;
}

/** The selected text item (one, on an unlocked track), or null. */
function selectedText(p: Project, selection: readonly string[]): TextItem | null {
  if (selection.length !== 1) return null;
  const it = p.items.find((x) => x.id === selection[0]);
  if (it?.kind !== "text") return null;
  return p.tracks.find((tr) => tr.id === it.trackId)?.locked ? null : it;
}

/** A tile click: the In animation on the selected text, or a new text at the playhead that has it. */
function applyIn(kind: string, newText: string): void {
  const s = ed();
  const p = s.project;
  if (s.status !== "ready" || !p) return;
  const sel = selectedText(p, s.selection);
  if (sel) {
    s.setTextAnim(sel.id, "in", { kind });
  } else {
    const r = addText(p, Math.round(s.playhead), newText);
    const q = setTextAnim(r.project, r.id, "in", { kind });
    s.apply(() => q, { select: [r.id] });
  }
  openAnimTab();
}

export function TextAnimPane() {
  const { t, lang } = useT();
  const project = useEditor((s) => s.project) as Project;
  const selection = useEditor((s) => s.selection);
  const [busy, setBusy] = useState(false);
  const sel = selectedText(project, selection);
  const currentFamily = sel?.animIn ? textAnimKind(sel.animIn.kind)?.family : undefined;
  const sample = t("editor.anim.sample");

  const captions = async () => {
    const s = ed();
    const p = s.project;
    if (!p || busy) return;
    const chosen = s.selection.filter((id) => p.items.find((x) => x.id === id)?.kind === "media");
    const ids = chosen.length ? chosen : p.items.filter((x) => x.kind === "media").map((x) => x.id);
    setBusy(true);
    try {
      const r = await s.captionsToText(ids);
      const toast = useApp.getState().toastShow;
      if (r.ids.length) toast({ tone: "ok", msg: { key: "editor.text.captionsDone", params: { n: r.ids.length } } });
      else if (r.why === "noWords") toast({ tone: "info", msg: { key: "editor.text.noWords" } });
      else if (r.why === "error" && r.error) toast({ tone: "error", msg: { key: r.error.key, params: r.error.params }, detail: { key: "err.code", params: { code: r.error.code } } });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mp-pane ta-pane">
      <h2>{t("editor.rail.text")}</h2>
      <button type="button" className="mp-big mp-primary ta-big" onClick={() => ed().addTextAtPlayhead(t("editor.text.new"))}>
        <I as={Type} size={18} />
        {t("editor.text.add")}
      </button>
      <p>{t("editor.text.addNote")}</p>
      <button type="button" className="mp-big ta-big" aria-busy={busy || undefined} disabled={busy} onClick={() => void captions()}>
        {busy ? <span className="spin ta-spin" aria-hidden="true" /> : <I as={Captions} size={18} />}
        {busy ? t("editor.text.captionsBusy") : t("editor.text.captions")}
      </button>
      <p>{t("editor.text.captionsNote")}</p>
      <h3 className="ta-head">{t("editor.text.animPane")}</h3>
      <p>{t("editor.text.animHint")}</p>
      <div className="ed-tiles ta-tiles">
        {TEXT_ANIM_TILES.map((tile) => (
          <AnimTile
            key={`${tile.family}-${lang}`}
            kind={tile.kinds[0]}
            name={t(`editor.anim.kind.${tile.family}`)}
            sample={sample}
            arabic={lang === "ar"}
            current={currentFamily === tile.family}
            onPick={() => applyIn(tile.kinds[0], t("editor.text.new"))}
          />
        ))}
      </div>
    </div>
  );
}

/** One animation tile: its still (grey until the font loads), the loop on hover / focus, its name. */
function AnimTile({ kind, name, sample, arabic, current, onPick }: { kind: string; name: string; sample: string; arabic: boolean; current: boolean; onPick: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const raf = useRef(0);
  const [ready, setReady] = useState(false);
  const item = useRef<TextItem>(sampleItem(kind, sample, arabic));

  useEffect(() => {
    item.current = sampleItem(kind, sample, arabic);
    let alive = true;
    setReady(false);
    void ensureFonts(item.current.style, item.current.text).then(() => {
      if (!alive || !canvas.current) return;
      setReady(paintTile(canvas.current, item.current, kind, null));
    });
    return () => {
      alive = false;
    };
  }, [kind, sample, arabic]);

  const stop = () => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
    if (canvas.current && ready) paintTile(canvas.current, item.current, kind, null);
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const start = () => {
    if (!ready || raf.current || reducedMotion()) return;
    const t0 = performance.now();
    const total = item.current.dur * TILE_LOOPS;
    const step = (now: number) => {
      const f = Math.floor(((now - t0) / 1000) * TILE_FPS);
      const el = canvas.current;
      if (!el || f >= total) {
        raf.current = 0;
        if (el) paintTile(el, item.current, kind, null);
        return;
      }
      paintTile(el, item.current, kind, f % item.current.dur);
      raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
  };

  return (
    <button
      type="button"
      className={cx("ed-tile tp-tile ta-tile", current && "is-current")}
      aria-pressed={current}
      aria-label={name}
      title={name}
      onClick={onPick}
      onPointerEnter={start}
      onPointerLeave={stop}
      onFocus={start}
      onBlur={stop}
    >
      <span className={cx("ed-tile-pic tp-pic", !ready && "is-loading")} aria-hidden="true">
        <canvas ref={canvas} className={ready ? undefined : "is-off"} />
      </span>
      <span className="tp-name" aria-hidden="true">
        {name}
      </span>
    </button>
  );
}
