/**
 * Preview sound levels (docs/05 §9.2 "Preview"): every element of the sound pool plays through
 * WebAudio, `MediaElementSource → GainNode → destination`, and the deck sets the node's gain on every
 * pass (each store tick, so once per animation frame while playing) from model/audio.ts `gainAt`
 * × the preview's master volume. A GainNode can go above 1 (a song at +6 dB, a volume line above
 * 0 dB), which `element.volume` cannot.
 *
 * WebAudio reads the element's samples, so it needs the same CORS as the WebGL compositor: a pool
 * element carries crossOrigin="anonymous" (LivePicture), and after the session's first CORS failure
 * (media.ts) the pool is mounted again without it and this graph never captures those elements.
 * Then, and with no WebAudio at all, the level falls back to `element.volume`, clamped to 1: gains
 * above 0 dB play at 0 dB, and a quiet one-time note says so (`limited()`, the console).
 *
 * An element is captured at most once (createMediaElementSource may be called once per element);
 * the context is made on the first level that needs it and resumed when it was suspended (autoplay
 * policy: the first play follows a click). No DOM types: the context and elements are the small
 * interfaces below, so the unit tests drive the graph with fakes.
 */
import type { MediaEl } from "./deck";

/** Sounds the preview plays at once on the pool (docs/05 §9.2 "audio pool 6"); more are not played. */
export const AUDIO_POOL = 6;
/**
 * The highest gain the preview sets: VOLUME_MAX (2) × +6 dB (≈ 2) × master 1. Anything above is a
 * bug upstream, kept from blowing up the speakers.
 */
export const GAIN_MAX = 4;

/** The parts of an AudioParam the graph uses. */
export interface ParamLike {
  value: number;
}
/** The parts of a GainNode the graph uses. */
export interface GainNodeLike {
  readonly gain: ParamLike;
  connect(dest: unknown): unknown;
}
/** The parts of a MediaElementAudioSourceNode the graph uses. */
export interface SourceNodeLike {
  connect(dest: unknown): unknown;
}
/** The parts of an AudioContext the graph uses. */
export interface AudioContextLike {
  readonly state: string;
  readonly destination: unknown;
  createGain(): GainNodeLike;
  createMediaElementSource(el: never): SourceNodeLike;
  resume(): Promise<void>;
}

/** What the graph asks of the outside (the real ones by default). */
export interface AudioGraphDeps {
  /** Makes the context (null: no WebAudio). Called once, on the first level that needs it. */
  context?: () => AudioContextLike | null;
  /** Whether cross-origin reads are refused this session (media.ts corsFailed). */
  corsBlocked?: () => boolean;
  /** The one-time note when a level had to be clamped to 1 (default: console.info). */
  note?: (msg: string) => void;
}

/** How the graph drives an element. */
export type GraphMode = "webaudio" | "element";

const clamp = (x: number, lo: number, hi: number) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo);

/** The gain node value for a linear gain (muted: 0; clamped to 0 … GAIN_MAX). */
export function nodeGain(gain: number, muted: boolean): number {
  return muted ? 0 : clamp(gain, 0, GAIN_MAX);
}

/** The element volume for a linear gain on the fallback path (an element cannot go above 1). */
export function elementVolume(gain: number): number {
  return clamp(gain, 0, 1);
}

/** The default context: the browser's AudioContext, or null when there is none or it cannot start. */
function defaultContext(): AudioContextLike | null {
  const w = globalThis as unknown as { AudioContext?: new () => AudioContextLike; webkitAudioContext?: new () => AudioContextLike };
  const C = w.AudioContext ?? w.webkitAudioContext;
  if (!C) return null;
  try {
    return new C();
  } catch {
    return null;
  }
}

/** The pool's levels: WebAudio gain per element, else element.volume (see the file comment). */
export class AudioGraph {
  private ctx: AudioContextLike | null | undefined = undefined;
  private readonly nodes = new WeakMap<object, GainNodeLike>();
  private readonly refused = new WeakSet<object>();
  private clipped = false;
  private readonly makeContext: () => AudioContextLike | null;
  private readonly corsBlocked: () => boolean;
  private readonly note: (msg: string) => void;

  constructor(deps: AudioGraphDeps = {}) {
    this.makeContext = deps.context ?? defaultContext;
    this.corsBlocked = deps.corsBlocked ?? (() => false);
    this.note = deps.note ?? ((m) => console.info(m));
  }

  /** How `el` is (or would be) driven: WebAudio once captured, or while allowed; else element.volume. */
  modeOf(el: MediaEl): GraphMode {
    if (this.nodes.has(el)) return "webaudio";
    return this.refused.has(el) || this.corsBlocked() || this.context() === null ? "element" : "webaudio";
  }

  /** Whether a level above 0 dB has been clamped this session (the fallback's quiet note). */
  limited(): boolean {
    return this.clipped;
  }

  /**
   * Sets an element's level: `gain` is linear (master × gainAt, may be above 1), `muted` silences it.
   * The first call for an element decides its path (see the file comment).
   */
  level(el: MediaEl, gain: number, muted: boolean): void {
    const node = this.nodeOf(el);
    if (node) {
      // The element itself plays at full level into the graph; the node carries the gain.
      if (el.volume !== 1) el.volume = 1;
      if (el.muted !== muted) el.muted = muted;
      const g = nodeGain(gain, muted);
      if (Math.abs(node.gain.value - g) > 1e-4) node.gain.value = g;
      if (!muted && g > 0 && this.ctx && this.ctx.state === "suspended") this.ctx.resume().catch(() => undefined);
      return;
    }
    const v = elementVolume(gain);
    if (!muted && gain > 1 + 1e-6 && !this.clipped) {
      this.clipped = true;
      this.note("preview: WebAudio is not available for these sounds; levels above 0 dB play at 0 dB (the export is exact)");
    }
    if (Math.abs(el.volume - v) > 1e-3) el.volume = v;
    if (el.muted !== muted) el.muted = muted;
  }

  private context(): AudioContextLike | null {
    if (this.ctx === undefined) this.ctx = this.makeContext();
    return this.ctx;
  }

  /** The element's gain node, capturing it on first use when WebAudio is allowed. */
  private nodeOf(el: MediaEl): GainNodeLike | null {
    const known = this.nodes.get(el);
    if (known) return known;
    if (this.refused.has(el) || this.corsBlocked()) return null;
    const ctx = this.context();
    if (!ctx) return null;
    try {
      const src = ctx.createMediaElementSource(el as never);
      const gain = ctx.createGain();
      src.connect(gain);
      gain.connect(ctx.destination);
      this.nodes.set(el, gain);
      return gain;
    } catch {
      // Already captured elsewhere, or the context refused: this element stays on element.volume.
      this.refused.add(el);
      return null;
    }
  }
}
