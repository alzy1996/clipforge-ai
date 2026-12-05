/**
 * Text sprites for the montage export (docs/05 §8.6, "Export of text"). The app draws every text;
 * the engine only lays finished full-frame RGBA pictures over the video:
 *
 *   ffconcat (`option framerate num/den` per entry) → fps → scale=in_range=pc:out_range=tv:
 *   out_color_matrix=bt709 → format=yuva444p → overlay=0:0:format=yuv444:eof_action=pass
 *
 * The run list is computed ANALYTICALLY, not by hashing frames: a text changes only inside its In /
 * Out windows and its words' pops (textAnim.ts changeFrames); elsewhere it is static. The timeline
 * is cut at every start, end and change frame; one sprite per static run, one per frame inside an
 * animated window; identical static runs (no text at all, say) share one file.
 *
 * T4: the overlay also holds stickers, and texts / stickers may carry keys. A keyed item changes
 * on every frame strictly inside a moving key segment (its own sprite each) and at each key; a kill
 * badge also at each count step (graphics.ts overlayChangeFrames / overlayKey).
 *
 * `gfx_<aspect>.json` (what E's engine reads) = {@link GfxManifest}: `runs` cover [0, frames) without
 * gaps, each naming one of `files` (PNG names allowed by export.put: ^[a-z0-9_.-]{1,64}\.png$).
 */
import { projectFrames } from "../model/ops";
import { currentColorOf } from "../model/textAnim";
import { srcRate } from "../model/time";
import type { Aspect, Ctx, Project, Rate } from "../model/types";
import { BADGE_FONT, badgeText, drawGraphics, drawSticker, overlayAt, overlayChangeFrames, overlayKey, type OverlayItem } from "../preview/graphics";
import { OUT_SIZE, ensureFonts, layoutText, loadFont, styleFor } from "../preview/textLayout";

/** A stretch of frames [f0, f1) that one sprite covers. */
export interface SpriteRun {
  f0: number;
  f1: number;
  /** Equal keys draw the same picture ("" = no text). */
  key: string;
  /** One frame inside an animation (its own sprite). */
  animated: boolean;
  /** The texts and stickers drawn, bottom first, at which item frame (the run's first). */
  texts: { id: string; k: number }[];
}

/**
 * The sprite runs of a project's texts and stickers (see the file comment): a gap-free cover of
 * [0, frames), frames = the project's length. Items are those of graphics.ts overlayAt (visible TEXT
 * tracks, TEXT 1 lowest), so the export shows exactly the preview's overlay.
 */
export function spriteRuns(p: Project, frames = projectFrames(p)): SpriteRun[] {
  const rate = srcRate(p);
  const shown = new Set(p.tracks.filter((t) => t.kind === "text" && !t.hidden).map((t) => t.id));
  const cuts = new Set<number>([0, frames]);
  for (const it of p.items) {
    if ((it.kind !== "text" && it.kind !== "sticker") || !shown.has(it.trackId)) continue;
    cuts.add(it.start);
    cuts.add(it.start + it.dur);
    for (const f of overlayChangeFrames(it, rate)) cuts.add(it.start + f);
  }
  const at = [...cuts].filter((f) => f >= 0 && f <= frames).sort((a, b) => a - b);
  const runs: SpriteRun[] = [];
  for (let i = 0; i + 1 < at.length; i++) {
    const f0 = at[i];
    const f1 = at[i + 1];
    if (f1 <= f0) continue;
    const texts = overlayAt(p, f0);
    const parts: string[] = [];
    let animated = false;
    for (const it of texts) {
      const k = overlayKey(it, f0 - it.start, rate);
      if (k === null) animated = true;
      parts.push(`${it.id}:${k ?? `@${f0 - it.start}`}`);
    }
    const key = parts.join("|");
    const list = texts.map((it) => ({ id: it.id, k: f0 - it.start }));
    if (animated) {
      // Every frame inside a window is its own cut, so this is one frame; split to be sure.
      for (let f = f0; f < f1; f++) {
        const ts = overlayAt(p, f);
        runs.push({
          f0: f,
          f1: f + 1,
          key: ts.map((it) => `${it.id}:@${f - it.start}`).join("|"),
          animated: true,
          texts: ts.map((it) => ({ id: it.id, k: f - it.start })),
        });
      }
      continue;
    }
    const prev = runs[runs.length - 1];
    if (prev && !prev.animated && prev.key === key && prev.f1 === f0) prev.f1 = f1;
    else runs.push({ f0, f1, key, animated: false, texts: list });
  }
  return runs;
}

/** How many PNG files a run list needs: one per distinct picture. */
export function spriteCount(runs: readonly SpriteRun[]): number {
  return new Set(runs.map((r) => r.key)).size;
}

/** gfx_<aspect>.json: the overlay of one format (see the file comment). */
export interface GfxManifest {
  v: 1;
  aspect: Aspect;
  w: number;
  h: number;
  /** The project's exact rate: each run lasts (f1 − f0) frames of it. */
  rate: Rate;
  frames: number;
  /** PNG names in order of first use. */
  files: string[];
  /** Gap-free, sorted cover of [0, frames). */
  runs: { f0: number; f1: number; file: string }[];
}

/** A file name for a sprite: t16x9_00012.png; the no-text picture t16x9_blank.png. */
export function spriteName(aspect: Aspect, n: number | "blank"): string {
  return `t${aspect}_${n === "blank" ? "blank" : String(n).padStart(5, "0")}.png`;
}

/** The manifest of a run list and which run draws each file (pure). */
export function spritePlan(
  p: Project,
  aspect: Aspect,
  runs: readonly SpriteRun[] = spriteRuns(p),
  out = OUT_SIZE[aspect],
): { manifest: GfxManifest; draw: Map<string, SpriteRun> } {
  const byKey = new Map<string, string>();
  const draw = new Map<string, SpriteRun>();
  let n = 0;
  const manifest: GfxManifest = {
    v: 1,
    aspect,
    w: out.w,
    h: out.h,
    rate: { ...p.rate },
    frames: runs.length ? runs[runs.length - 1].f1 : 0,
    files: [],
    runs: [],
  };
  for (const r of runs) {
    let name = byKey.get(r.key);
    if (!name) {
      name = r.key === "" ? spriteName(aspect, "blank") : spriteName(aspect, n++);
      byKey.set(r.key, name);
      draw.set(name, r);
      manifest.files.push(name);
    }
    manifest.runs.push({ f0: r.f0, f1: r.f1, file: name });
  }
  return { manifest, draw };
}

/** A text font that would not load: the export stops (err.font_missing, {font}). */
export class FontMissingError extends Error {
  readonly code = "FONT_MISSING";
  constructor(readonly font: string) {
    super(`FONT_MISSING: ${font}`);
    this.name = "FontMissingError";
  }
}

/** One rendered sprite. */
export interface SpriteFile {
  name: string;
  blob: Blob;
}

export interface RenderOptions {
  out?: { w: number; h: number };
  /** Called after each file (done of total). */
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/**
 * Renders a format's sprites (needs a document: the layout is measured by the DOM). Every text's
 * fonts are loaded WITH its text first; one that cannot be had throws FontMissingError. Returns the
 * manifest and the PNGs in the manifest's file order.
 */
export async function renderSprites(
  p: Project,
  ctx: Pick<Ctx, "captionPreset">,
  aspect: Aspect,
  opts: RenderOptions = {},
): Promise<{ manifest: GfxManifest; files: SpriteFile[] }> {
  const out = opts.out ?? OUT_SIZE[aspect];
  const runs = spriteRuns(p);
  const { manifest, draw } = spritePlan(p, aspect, runs, out);
  const byId = new Map(p.items.filter((it): it is OverlayItem => it.kind === "text" || it.kind === "sticker").map((it) => [it.id, it]));

  const used = new Set(runs.flatMap((r) => r.texts.map((t) => t.id)));
  for (const id of used) {
    const it = byId.get(id);
    if (!it) continue;
    if (it.kind === "sticker") {
      if (it.shape !== "killBadge") continue;
      // Every count the badge shows, with its digits.
      const words = [0, ...(it.counts ?? []).map((c) => c.n)].map(badgeText).join(" ");
      if (!(await ensureFonts(BADGE_FONT, words))) throw new FontMissingError(loadFont(BADGE_FONT));
      continue;
    }
    const { style } = styleFor(it, aspect);
    if (!(await ensureFonts(style, it.text))) throw new FontMissingError(loadFont(style));
  }

  const rate = srcRate(p);
  const canvas: HTMLCanvasElement | OffscreenCanvas =
    typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(out.w, out.h)
      : Object.assign(document.createElement("canvas"), { width: out.w, height: out.h });
  const g = canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!g) throw new Error("no 2D canvas");
  const files: SpriteFile[] = [];
  let done = 0;
  for (const name of manifest.files) {
    if (opts.signal?.aborted) throw new DOMException("cancelled", "AbortError");
    const r = draw.get(name);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, out.w, out.h);
    for (const t of r?.texts ?? []) {
      const it = byId.get(t.id);
      if (it?.kind === "sticker") {
        drawSticker(g, it, t.k, out.w, out.h);
        continue;
      }
      const layout = it ? layoutText(it, aspect, out.w, out.h) : null;
      if (!it || !layout) {
        if (it) throw new FontMissingError(loadFont(styleFor(it, aspect).style));
        continue;
      }
      drawGraphics(g, it, layout, t.k, rate, 1, { currentColor: currentColorOf(p, ctx, it) });
    }
    files.push({ name, blob: await toPng(canvas) });
    opts.onProgress?.(++done, manifest.files.length);
  }
  return { manifest, files };
}

/** A canvas as a PNG (straight alpha). */
async function toPng(c: HTMLCanvasElement | OffscreenCanvas): Promise<Blob> {
  if ("convertToBlob" in c) return c.convertToBlob({ type: "image/png" });
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encode failed"))), "image/png"));
}
