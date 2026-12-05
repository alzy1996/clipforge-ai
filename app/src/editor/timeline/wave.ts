/**
 * Waveforms for audio blocks. The engine writes each clip's game sound as peaks (wave.json: one
 * absolute peak per `step_s` from `t0_s`, stages/preview.py); `clip.preview` says where the file is
 * (asked once per clip for the waveforms and the preview: preview/media.ts).
 * The fake engine has no files: its blocks get sample bars seeded by the clip id. In the real app a
 * missing file draws a flat line. Files are fetched one at a time and kept for the session.
 *
 * T5 (docs/05 §9.2): an imported file or SFX (its id is a source of kind "file" / "sfx", or the
 * engine listed its media) draws the wave.json the engine made at import (preview/assetMedia.ts),
 * from t0 0, with no `clip.preview` call. It is fetched from the `asset:` protocol, which the
 * production CSP allows in connect-src. An asset not listed yet draws nothing until it is.
 */
import { useEffect, useState } from "react";
import { engine } from "../../engine";
import { assetMedia, onAssetMedia } from "../preview/assetMedia";
import { clipPreview } from "../preview/media";
import { useEditor } from "../state";
import { waveBars } from "../sample";

/** A clip's wave.json. */
export interface Wave {
  t0_s: number;
  step_s: number;
  peaks: number[];
}

/** One bar + its gap on screen (px), as in T1. */
export const BAR_PITCH_PX = 6;
/** Most bars one block draws (the rest of a very long block is drawn wider). */
export const MAX_BARS = 1200;
/** The shortest bar, as a share of the full height, so quiet parts still show. */
const MIN_BAR = 0.06;

const cache = new Map<string, Promise<Wave | null>>();
let chain: Promise<unknown> = Promise.resolve();

/** A parsed wave.json, or null when it is not one. */
export function readWave(x: unknown): Wave | null {
  if (typeof x !== "object" || x === null) return null;
  const { t0_s, step_s, peaks } = x as Record<string, unknown>;
  if (typeof t0_s !== "number" || typeof step_s !== "number" || !(step_s > 0) || !Array.isArray(peaks)) return null;
  return { t0_s, step_s, peaks: peaks.map((p) => (typeof p === "number" && Number.isFinite(p) ? Math.abs(p) : 0)) };
}

/**
 * Bar heights (MIN_BAR … 1) for the source span [srcIn, srcIn + srcLen) in `count` bars: the
 * loudest peak in each bar's slice, scaled to the file's loudest peak (square root, so speech and
 * quiet game sound still show).
 */
export function sampleWave(w: Wave, srcIn: number, srcLen: number, count: number): number[] {
  const n = Math.max(0, Math.floor(count));
  if (!n || !(srcLen > 0)) return [];
  const top = w.peaks.reduce((m, p) => Math.max(m, p), 0);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = srcIn + (i / n) * srcLen;
    const b = srcIn + ((i + 1) / n) * srcLen;
    const from = Math.max(0, Math.floor((a - w.t0_s) / w.step_s));
    const to = Math.min(w.peaks.length, Math.max(from + 1, Math.ceil((b - w.t0_s) / w.step_s)));
    let peak = 0;
    for (let k = from; k < to; k++) peak = Math.max(peak, w.peaks[k]);
    out.push(top > 0 ? Math.max(MIN_BAR, Math.sqrt(peak / top)) : MIN_BAR);
  }
  return out;
}

/**
 * The source span (s) under a wave drawn from `x0` to `x0 + w` px on a block `blockW` px wide that
 * plays [srcIn, srcIn + srcLen): the wave stops before the block's name and chip (T1), and its bars
 * are the sound under them, so they keep time with the ruler and the picture.
 */
export function waveSpan(srcIn: number, srcLen: number, blockW: number, x0: number, w: number): { srcIn: number; srcLen: number } {
  if (!(blockW > 0) || !(w > 0) || !(srcLen > 0)) return { srcIn, srcLen: 0 };
  const a = Math.max(0, Math.min(1, x0 / blockW));
  const b = Math.max(a, Math.min(1, (x0 + w) / blockW));
  return { srcIn: srcIn + a * srcLen, srcLen: (b - a) * srcLen };
}

/** A small stable number from a clip id (the fake engine's sample bars). */
export function seedOf(id: string): number {
  let h = 7;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 2147483647;
  return h;
}

/** Fake engine: sample bars for a block, seeded by its clip and shifted by where it starts in the clip. */
export function fakeBars(clipId: string, srcIn: number, count: number): number[] {
  return waveBars(Math.max(0, Math.floor(count)), seedOf(clipId) + Math.round(srcIn * 10));
}

async function fetchPath(path: string): Promise<Wave | null> {
  const res = await fetch(engine().transport.mediaUrl(path));
  return res.ok ? readWave(await res.json()) : null;
}

async function fetchWave(clipId: string): Promise<Wave | null> {
  const reply = await clipPreview(clipId);
  if (!reply.wave_path) return null;
  return fetchPath(reply.wave_path);
}

/** Whether a source id is an imported file or SFX (not a scanned clip: no clip.preview for it). */
export function isAssetId(id: string, kindOf: (id: string) => string | undefined = (x) => useEditor.getState().ctx.sources[x]?.kind): boolean {
  const k = kindOf(id);
  return (k !== undefined && k !== "clip") || assetMedia(id) !== undefined;
}

/**
 * The key a wave is cached under and how to fetch it: a clip by id (clip.preview), an asset by its
 * wave.json path; null for an asset with no wave yet (not listed, or the engine made none).
 */
export function waveKey(id: string, asset: boolean): { key: string; path: string | null } | null {
  if (!asset) return { key: id, path: null };
  const w = assetMedia(id)?.wave;
  return w ? { key: `asset:${w}`, path: w } : null;
}

/** The clip's or asset's wave (null: none, or the fake engine); one fetch per file per session, one at a time. */
function loadWave(clipId: string): Promise<Wave | null> {
  const k = waveKey(clipId, isAssetId(clipId));
  if (!k) return Promise.resolve(null);
  let p = cache.get(k.key);
  if (!p) {
    const path = k.path;
    p = chain.then(() => (path ? fetchPath(path) : fetchWave(clipId))).catch(() => null);
    chain = p;
    cache.set(k.key, p);
  }
  return p;
}

/** The clip's wave once loaded; null while loading, when there is none, and in the fake engine. */
export function useWave(clipId: string, fake: boolean): Wave | null {
  const [wave, setWave] = useState<Wave | null>(null);
  // An asset's wave path comes with the asset rows: look again when they change.
  const [rows, setRows] = useState(0);
  useEffect(() => onAssetMedia(() => setRows((n) => n + 1)), []);
  useEffect(() => {
    if (fake) return;
    let alive = true;
    void loadWave(clipId).then((w) => {
      if (alive) setWave(w);
    });
    return () => {
      alive = false;
    };
  }, [clipId, fake, rows]);
  return wave;
}
