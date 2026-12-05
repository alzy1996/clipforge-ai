/**
 * The real engine's video in the preview: three picture elements (docs/05 §8.4: two layers in a
 * transition, one preloading) and a small sound pool driven by preview/deck.ts, the "Loading the
 * clip…" badge and the error card with Retry. The store's clock is the master.
 *
 * T3: inside a transition window (or an edge fade) the frame is drawn by the WebGL compositor
 * (gl.ts) on `<canvas class="pv-gl">` above the elements: each layer is the frame its element
 * shows (uploaded on a new video frame or `seeked`), else the last frame of the same clip, else the
 * clip's poster; with none of those the canvas hides and T2's element shows (never another clip).
 * Outside windows the elements show as in T2. With no WebGL2, after a lost context and, for the
 * rest of the session, after the first CORS failure (media.ts), the preview is T2's DOM path (hard
 * cuts) and a quiet one-time `noWebgl` chip says so when the project has transitions.
 *
 * T5 (docs/05 §9.2): the sound pool has AUDIO_POOL (6) elements, each played through the WebAudio
 * graph (audioGraph.ts: a GainNode per element, set on every deck pass from gainAt × the master
 * level). They carry crossOrigin="anonymous" like the picture elements; after the session's first
 * CORS failure the pool is mounted again without it and plays on element.volume (clamped to 1).
 * Imported files and SFX play from the engine's copies (assetMedia.ts), never via clip.preview.
 *
 * DemoPicture: the browser demo has no video; layers are the clips' posters, so transitions still
 * play on the fake clock.
 */
import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Button, CodeLine, Spinner, cx, useDelayed } from "../../components/ui";
import { engine } from "../../engine";
import { useT } from "../../i18n/useT";
import { previewPlan } from "../model/frame";
import { hasTransitions, needsCompositor, planAt, type FxAt, type LayerAt, type RenderPlan } from "../model/plan";
import type { Project } from "../model/types";
import { useEditor } from "../state";
import { assetMedia, onAssetMedia } from "./assetMedia";
import { AUDIO_POOL, AudioGraph } from "./audioGraph";
import { PreviewDeck, type DeckView, type LayerSlot, type SourceState } from "./deck";
import { backingSize, cropOnTexture } from "./framing";
import { Compositor, loadLook, type DrawFx, type DrawLayer, type TexId } from "./gl";
import "./gl.css";
import { corsFailed, forgetPreview, keepPreviews, markCorsFailed, onCorsFailed, onPreviewSettled, peekPreview, previewEntry, probeCors } from "./media";

const ed = useEditor.getState;

/** The preview's own volume (not part of the project), kept in this browser. */
export interface Level {
  /** 0 … 1. */
  v: number;
  muted: boolean;
}
/** Size of the sound pool (sounds on audio tracks at one moment; more are not played). */
const POOL = AUDIO_POOL;
/** The page's one WebAudio graph (one AudioContext for the session; elements are captured once). */
const graph = new AudioGraph({ corsBlocked: corsFailed });
/** Code shown when an imported file or SFX has no playable copy listed (yet). */
const NO_ASSET_PROXY = "ASSET_NOT_READY";
/** Code shown for an imported image on the video path (the picture elements cannot show an image). */
const IMAGE_ASSET = "ASSET_IMAGE";
/**
 * Picture elements (docs/05 §9.1 "4 decoder slots"): MEDIA 1, a transition's other side or a layer
 * over it (PiP on MEDIA 2), and one preloading.
 */
const SLOTS = 4;
/** How long the `noWebgl` chip stays (ms); it shows once per session. */
const CHIP_MS = 8_000;
let chipShown = false;
/**
 * The "Loading the clip…" badge appears when a clip's video takes longer than this (ms), fading in,
 * so a proxy already made never blinks it; the clip's picture is dimmed at once (REAL-8).
 */
const BADGE_MS = 700;
/** Media events after which the deck looks again. */
const MEDIA_EVENTS = ["loadeddata", "canplay", "canplaythrough", "seeked", "waiting", "playing"] as const;

const NO_VIEW: DeckView = { shown: null, loading: false, error: null };
const sameView = (a: DeckView, b: DeckView) =>
  a.shown === b.shown && a.image === b.image && a.loading === b.loading && a.error?.clipId === b.error?.clipId && a.error?.code === b.error?.code;

/** The real engine's video: two picture elements, the sound pool, the spinner and the error card. */
export function LivePicture({ level }: { level: Level }) {
  const { t, rtl } = useT();
  const transport = engine().transport;
  const videos = useRef<(HTMLVideoElement | null)[]>([]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pool = useRef<(HTMLAudioElement | null)[]>([]);
  const deck = useRef<PreviewDeck | null>(null);
  const levelRef = useRef(level);
  const runRef = useRef<() => void>(() => undefined);
  const [view, setView] = useState<DeckView>(NO_VIEW);
  // After the session's first CORS failure the sound pool mounts again without crossOrigin (new elements).
  const [corsOff, setCorsOff] = useState(corsFailed);
  useEffect(() => onCorsFailed(() => setCorsOff(true)), []);
  const waiting = view.loading && !view.error;
  const badge = useDelayed(waiting, BADGE_MS);

  const urlOf = useCallback((proxyPath: string) => transport.mediaUrl(proxyPath), [transport]);

  const gl = useGlStage(canvas, (stage) => {
    const d = deck.current;
    const s = ed();
    if (!d || !s.project) return false;
    const els = videos.current;
    return stage.drawPlan(s.project, s.playhead, (l) => {
      const slot = d.layerSlots().find((x) => x.itemId === l.item);
      return { video: slot ? videoOf(slot, els) : null, poster: slot?.image ?? posterOf(l.clip) };
    });
  });

  useEffect(() => {
    const vs = videos.current.filter((x): x is HTMLVideoElement => x !== null);
    if (vs.length < SLOTS) return;
    let probed = corsFailed();
    const audios = pool.current.filter((x): x is HTMLAudioElement => x !== null);
    // The clips one pass asks for: those still waiting to be asked are kept, the rest dropped.
    const asked = new Set<string>();
    // A drag (the ruler, the bar, a block) or a held key may be scrubbing: proxies are asked for only
    // once wanted for WANT_MS then, and at once otherwise (preview/media.ts; the review's R1-1).
    let pressing = false;
    let repeating = false;
    const source = (clipId: string): SourceState => {
      // An imported file or SFX: the engine's copy from t0 0 (no clip.preview, no proxy queue).
      const src = ed().ctx.sources[clipId];
      if ((src !== undefined && src.kind !== "clip") || assetMedia(clipId)) {
        const m = assetMedia(clipId);
        // An imported image: drawn by the compositor from its PNG / JPEG copy (never on a video element).
        if (src?.media === "image") return m?.proxy ? { state: "image", url: urlOf(m.proxy) } : { state: "error", code: IMAGE_ASSET };
        return m?.proxy ? { state: "ready", source: { url: urlOf(m.proxy), t0: 0 } } : { state: "error", code: NO_ASSET_PROXY };
      }
      asked.add(clipId);
      const e = previewEntry(clipId, !pressing && !repeating);
      if (e.state === "loading" || e.state === "waiting") return { state: "loading" };
      if (e.state === "error") return { state: "error", code: e.error.code };
      const url = urlOf(e.reply.proxy_path);
      if (!probed) {
        // One probe per session: a proxy served without CORS headers switches the preview to the
        // DOM path before a transition would need its pixels (docs/05 §8.4 "CORS").
        probed = true;
        void probeCors(url).then((r) => {
          if (r === "cors") markCorsFailed();
        });
      }
      // T4: the game-only sound proxy, when the engine made one (a recording with a separate mic track).
      const game = (e.reply as { proxy_game_path?: string | null }).proxy_game_path;
      return { state: "ready", source: { url, t0: e.reply.proxy_t0_s, ...(game ? { gameUrl: urlOf(game) } : {}) } };
    };
    const d = new PreviewDeck({
      videos: vs,
      audios,
      source,
      setBuffering: (on) => ed().setBuffering(on),
      soundLevel: (el, gain, muted) => graph.level(el, gain, muted),
    });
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
          const v = d.sync({ project: s.project, playhead: s.playhead, playing: s.playing, volume: levelRef.current.v, muted: levelRef.current.muted, ctx: s.ctx });
          keepPreviews(asked);
          setView((cur) => (sameView(cur, v) ? cur : v));
          gl.dirty();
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
    const els: HTMLMediaElement[] = [...vs, ...audios];
    const offFrames = vs.map((v) => gl.watch(v));
    for (const el of els) {
      for (const n of MEDIA_EVENTS) el.addEventListener(n, run);
      el.addEventListener("error", onError);
    }
    const offStore = useEditor.subscribe(run);
    const offPreview = onPreviewSettled(run);
    const offAssets = onAssetMedia(run);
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
      offAssets();
      for (const off of offFrames) off();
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
    // gl is stable (one stage per mount); corsOff: the sound pool was mounted again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlOf, corsOff]);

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
      {Array.from({ length: SLOTS }, (_, i) => (
        // crossOrigin before src: the compositor reads these pixels (docs/05 §8.4 "CORS").
        <video
          key={i}
          ref={(el) => {
            videos.current[i] = el;
          }}
          className={cx("pv-video", view.shown === i && "is-on")}
          crossOrigin="anonymous"
          muted
          playsInline
          preload="auto"
          disablePictureInPicture
          aria-hidden="true"
        />
      ))}
      {view.image && !gl.on ? (
        // An imported image with the compositor off (no WebGL, CORS): shown as it is.
        <img className="pv-video is-on" src={view.image} alt="" aria-hidden="true" />
      ) : null}
      <canvas ref={canvas} className={cx("pv-gl", gl.on && "is-on")} aria-hidden="true" />
      <NoWebglChip show={gl.chip} />
      {Array.from({ length: POOL }, (_, i) => (
        // crossOrigin before src: WebAudio reads these samples (audioGraph.ts); dropped after a CORS failure.
        <audio
          key={`${corsOff ? "dom" : "cors"}-${i}`}
          ref={(el) => {
            pool.current[i] = el;
          }}
          crossOrigin={corsOff ? undefined : "anonymous"}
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

// ------------------------------------------------------------------------------- WebGL picture

const ed2 = useEditor.getState;

/** A layer's picture sources: the element holding it (when it has one) and the clip's poster URL. */
interface LayerSource {
  video: { el: HTMLVideoElement; clipId: string } | null;
  poster: string | null;
}

/** The element holding a deck layer, when it has one. */
function videoOf(slot: LayerSlot, els: readonly (HTMLVideoElement | null)[]): LayerSource["video"] {
  const el = slot.slot !== null ? els[slot.slot] : null;
  return el ? { el, clipId: slot.clipId } : null;
}

/** The clip's poster URL (clips.list thumb_path through the transport), or null. */
function posterOf(clipId: string): string | null {
  const thumb = ed2().clips.find((c) => c.id === clipId)?.thumb_path ?? null;
  return thumb ? engine().transport.mediaUrl(thumb) : null;
}

/** An element has a decoded frame at its current time (docs/05 §8.4 "Exact paused frames"). */
const hasFrame = (el: HTMLVideoElement) => !el.seeking && el.readyState >= 2;

interface VideoTex {
  tex: TexId;
  /** Bumped on each new video frame / seek; uploaded when it differs from `up`. */
  ver: number;
  up: number;
  /** The clip whose frame the texture holds (null before the first upload). */
  clip: string | null;
  src: string;
}

interface PosterTex {
  tex: TexId | null;
  failed: boolean;
}

/** The compositor, its textures and the preview box (one per mounted picture). */
class GlStage {
  private readonly videoTex = new Map<HTMLVideoElement, VideoTex>();
  private readonly posters = new Map<string, PosterTex>();
  private readonly stills = new Map<string, TexId>();
  private readonly lookAsked = new Set<string>();
  private box = { w: 0, h: 0 };
  private constructor(
    readonly comp: Compositor,
    private readonly changed: () => void,
  ) {}

  static create(canvas: HTMLCanvasElement, changed: () => void): GlStage | null {
    const comp = Compositor.create(canvas);
    if (!comp) return null;
    if (comp.software) console.info(`preview: software WebGL (${comp.renderer}), canvas capped at 960 × 540`);
    return new GlStage(comp, changed);
  }

  resize(w: number, h: number): void {
    this.box = { w, h };
  }

  /** A new frame (rVFC, seeked, loadeddata) on an element. */
  bump(el: HTMLVideoElement): void {
    const v = this.videoTex.get(el);
    if (v) v.ver++;
  }

  dispose(): void {
    this.comp.dispose();
    this.videoTex.clear();
    this.posters.clear();
    this.stills.clear();
  }

  /**
   * Draws the frame at `playhead` when it needs the compositor (a transition, an edge fade, T4 layers:
   * a box, turn, opacity, corners, colour, a still, layers over MEDIA 1, effects) and MEDIA 1's layers
   * have a picture of their own clip; false otherwise (the canvas hides and the elements show, as in
   * T2). A layer over MEDIA 1 without a picture yet is left out for that frame. Plan numbers (export
   * px) are scaled to the canvas. A SecurityError from an upload is the session's CORS failure.
   */
  drawPlan(p: Project, playhead: number, sourceOf: (l: LayerAt) => LayerSource): boolean {
    if (this.comp.lost || corsFailed()) return false;
    const plan: RenderPlan = previewPlan(p);
    const fr = planAt(plan, playhead);
    if (!needsCompositor(fr)) return false;
    const out = backingSize(plan.out, this.box.w, this.box.h, window.devicePixelRatio || 1, this.comp.software);
    this.comp.setSize(out.w, out.h);
    const sx = out.w / plan.out.w;
    const sy = out.h / plan.out.h;
    const base = fr.trans ? 2 : 0;
    const layers: DrawLayer[] = [];
    for (let i = 0; i < fr.layers.length; i++) {
      const l = fr.layers[i];
      const required = i < base || (base === 0 && i === 0);
      if (l === "black") {
        layers.push({ tex: null });
        continue;
      }
      const tex = this.layerTex(l, sourceOf(l));
      const size = tex === null || tex === "cors" ? null : this.comp.texSize(tex);
      if (tex === "cors") return false;
      if (tex === null || !size || size.w < 2) {
        if (required) return false;
        continue;
      }
      if (l.color?.look) this.wantLook(l.color.look);
      layers.push({
        tex,
        crop: cropOnTexture(l.crop, plan.src, size.w, size.h),
        ...(l.tf ? { rect: { x: l.tf.x * sx, y: l.tf.y * sy, w: l.tf.w * sx, h: l.tf.h * sy }, rot: l.tf.rot, op: l.tf.op } : {}),
        ...(l.radius ? { radius: l.radius } : {}),
        ...(l.color ? { color: l.color } : {}),
      });
    }
    const fx: DrawFx[] = fr.fx.map((f): FxAt => {
      switch (f.fx) {
        case "shake":
          return { fx: "shake", sw: f.sw * sx, sh: f.sh * sy, x: f.x * sx, y: f.y * sy };
        case "blur":
          return { fx: "blur", r: Math.round(f.r * sy) };
        case "glow":
          return { fx: "glow", r: Math.max(1, Math.round(f.r * sy)), t: f.t, amount: f.amount };
        case "rgbSplit":
          return { fx: "rgbSplit", d: Math.round(f.d * sx) };
      }
    });
    if (fr.trans) {
      this.comp.draw({ layers: layers.slice(0, 2), over: layers.slice(2), trans: { kind: fr.trans.kind, k: fr.trans.k, n: fr.trans.n }, edge: fr.trans.params.edge ?? 0, fx });
    } else {
      this.comp.draw({ layers, fx });
    }
    return true;
  }

  /** Loads a look's cube once (vite import), then draws again. */
  private wantLook(id: string): void {
    if (this.comp.hasLook(id) || this.lookAsked.has(id)) return;
    this.lookAsked.add(id);
    void loadLook(id).then((cube) => {
      if (!cube || this.comp.lost) return;
      this.comp.setLook(id, cube);
      this.changed();
    });
  }

  /** A still's picture, captured once from a paused element on its frame (docs/05 §9.1). */
  private stillTex(l: LayerAt, s: LayerSource): TexId | null {
    const key = `${l.clip}@${l.srcFrame}`;
    const have = this.stills.get(key);
    if (have !== undefined) return have;
    const v = s.video;
    if (v && v.clipId === l.clip && v.el.paused && hasFrame(v.el)) {
      const tex = this.comp.texture();
      try {
        this.comp.upload(tex, v.el);
      } catch (e) {
        this.comp.deleteTexture(tex);
        if (e instanceof DOMException && e.name === "SecurityError") markCorsFailed();
        return this.poster(s.poster);
      }
      if (this.stills.size >= 16) {
        for (const t of this.stills.values()) this.comp.deleteTexture(t);
        this.stills.clear();
      }
      this.stills.set(key, tex);
      return tex;
    }
    return this.poster(s.poster);
  }

  /** The texture for a layer: its element's frame, else that element's last frame of the clip, else the poster. */
  private layerTex(l: LayerAt, s: LayerSource): TexId | null | "cors" {
    if (l.still) return this.stillTex(l, s);
    const v = s.video;
    if (v && v.clipId === l.clip) {
      let t = this.videoTex.get(v.el);
      if (!t) {
        t = { tex: this.comp.texture(), ver: 1, up: 0, clip: null, src: "" };
        this.videoTex.set(v.el, t);
      }
      const src = v.el.currentSrc || v.el.src;
      if (hasFrame(v.el)) {
        // Without requestVideoFrameCallback a playing element uploads on every draw.
        if (typeof (v.el as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback !== "function" && !v.el.paused) t.ver++;
        if (t.up !== t.ver || t.src !== src || t.clip !== l.clip) {
          try {
            this.comp.upload(t.tex, v.el);
          } catch (e) {
            if (e instanceof DOMException && e.name === "SecurityError") {
              markCorsFailed();
              return "cors";
            }
            return this.poster(s.poster);
          }
          t.up = t.ver;
          t.src = src;
          t.clip = l.clip;
        }
        return t.tex;
      }
      // Seeking / loading: the last frame of the same clip on this element, if any.
      if (t.clip === l.clip && t.src === src) return t.tex;
    }
    return this.poster(s.poster);
  }

  /** A poster's texture once loaded (loads it on first use; null until then). */
  private poster(url: string | null): TexId | null {
    if (!url) return null;
    const have = this.posters.get(url);
    if (have) return have.tex;
    const entry: PosterTex = { tex: null, failed: false };
    this.posters.set(url, entry);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => {
      if (this.comp.lost) return;
      try {
        const tex = this.comp.texture();
        this.comp.upload(tex, img);
        entry.tex = tex;
      } catch {
        entry.failed = true;
      }
      this.changed();
    };
    img.onerror = () => {
      entry.failed = true;
    };
    img.src = url;
    return null;
  }
}

/** What useGlStage gives a picture: whether the canvas shows, the chip, and stable callbacks. */
interface GlHandle {
  on: boolean;
  chip: boolean;
  /** Something changed (the store, a media event): draw at the next animation frame. */
  dirty: () => void;
  /** Watches an element's new frames (rVFC, seeked, loadeddata); returns the unwatch. */
  watch: (el: HTMLVideoElement) => () => void;
}

/**
 * One GlStage on `canvas` for the picture's lifetime: at most one draw per animation frame (a dirty
 * flag), the backing size from a ResizeObserver, context loss (the DOM path until restored, then a
 * new stage) and the CORS switch. `draw` returns whether it drew.
 */
function useGlStage(canvas: RefObject<HTMLCanvasElement | null>, draw: (stage: GlStage) => boolean): GlHandle {
  const [on, setOn] = useState(false);
  const [chip, setChip] = useState(false);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const live = useRef<{ dirty: () => void; stage: GlStage | null }>({ dirty: () => undefined, stage: null });
  const dirty = useCallback(() => live.current.dirty(), []);
  const watch = useCallback((el: HTMLVideoElement) => {
    let stopped = false;
    const bump = () => {
      live.current.stage?.bump(el);
      live.current.dirty();
    };
    type Rvfc = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number; cancelVideoFrameCallback?: (h: number) => void };
    const v = el as Rvfc;
    let handle = 0;
    const onFrame = () => {
      if (stopped) return;
      bump();
      handle = v.requestVideoFrameCallback?.(onFrame) ?? 0;
    };
    handle = v.requestVideoFrameCallback?.(onFrame) ?? 0;
    el.addEventListener("seeked", bump);
    el.addEventListener("loadeddata", bump);
    return () => {
      stopped = true;
      if (handle) v.cancelVideoFrameCallback?.(handle);
      el.removeEventListener("seeked", bump);
      el.removeEventListener("loadeddata", bump);
    };
  }, []);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    let raf = 0;
    let box = { w: 0, h: 0 };
    const make = () => {
      if (corsFailed()) return null;
      const s = GlStage.create(c, () => live.current.dirty());
      s?.resize(box.w, box.h);
      return s;
    };
    let stage = make();
    live.current.stage = stage;
    const tick = () => {
      raf = 0;
      let drawn = false;
      if (stage && !stage.comp.lost) {
        try {
          drawn = drawRef.current(stage);
        } catch (e) {
          console.warn("preview: WebGL draw failed", e);
          drawn = false;
        }
      }
      setOn(drawn);
      // The quiet one-time chip: transitions in the project and no WebGL picture for them.
      if ((!stage || corsFailed()) && !chipShown) {
        const p = ed2().project;
        if (p && hasTransitions(previewPlan(p))) {
          chipShown = true;
          setChip(true);
          window.setTimeout(() => setChip(false), CHIP_MS);
        }
      }
    };
    const kick = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };
    live.current.dirty = kick;
    const ro = new ResizeObserver((entries) => {
      const r = entries[entries.length - 1]?.contentRect;
      if (!r) return;
      box = { w: r.width, h: r.height };
      stage?.resize(box.w, box.h);
      kick();
    });
    ro.observe(c);
    const lost = (e: Event) => {
      e.preventDefault();
      stage?.comp.markLost();
      kick();
    };
    const restored = () => {
      stage = make();
      live.current.stage = stage;
      kick();
    };
    c.addEventListener("webglcontextlost", lost);
    c.addEventListener("webglcontextrestored", restored);
    const offCors = onCorsFailed(() => {
      stage?.dispose();
      stage = null;
      live.current.stage = null;
      kick();
    });
    kick();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      offCors();
      c.removeEventListener("webglcontextlost", lost);
      c.removeEventListener("webglcontextrestored", restored);
      stage?.dispose();
      live.current = { dirty: () => undefined, stage: null };
    };
  }, [canvas]);

  return { on, chip, dirty, watch };
}

/** The quiet one-time chip: this PC cannot preview transitions, so they show as cuts here. */
function NoWebglChip({ show }: { show: boolean }) {
  const { t, rtl } = useT();
  if (!show) return null;
  return (
    <div className="pv-glchip" role="status" dir={rtl ? "rtl" : "ltr"}>
      {t("editor.trans.noWebgl")}
    </div>
  );
}

/**
 * The browser demo's picture (no video): inside a transition window the layers are the clips'
 * posters, drawn by the compositor on the fake clock; elsewhere the poster under it shows.
 */
export function DemoPicture() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const gl = useGlStage(canvas, (stage) => {
    const s = ed2();
    if (!s.project) return false;
    return stage.drawPlan(s.project, s.playhead, (l) => ({ video: null, poster: posterOf(l.clip) }));
  });
  const { dirty } = gl;
  useEffect(() => useEditor.subscribe(dirty), [dirty]);
  return (
    <>
      <canvas ref={canvas} className={cx("pv-gl", gl.on && "is-on")} aria-hidden="true" />
      <NoWebglChip show={gl.chip} />
    </>
  );
}
