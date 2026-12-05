/**
 * Where the engine keeps each imported file's and SFX's playable copy and waveform (docs/05 §9.2):
 * the preview's sound pool and picture elements play `proxy` (asset.list `proxy_path`: the 44.1 kHz
 * audio.m4a or the 540p proxy.mp4; sfx.list `path`: the SFX .wav) from t0 = 0, and the timeline draws
 * `wave` (wave.json, the clip waveform format). Model AssetInfo rows carry no paths, so whoever maps
 * asset.list / sfx.list (state wiring) also calls {@link putAssetMedia} with the raw rows.
 */

/** An asset's engine copies (absolute paths; null: not made, or gone). */
export interface AssetMedia {
  proxy: string | null;
  wave: string | null;
}

/** The asset.list / sfx.list row fields this module reads (others are ignored). */
export interface AssetMediaRow {
  /** asset.list. */
  asset_id?: string;
  /** sfx.list. */
  sfx_id?: string;
  /** asset.list: the engine's playable copy. */
  proxy_path?: string | null;
  /** sfx.list: the .wav (it is its own playable copy). */
  path?: string | null;
  wave_path?: string | null;
}

const known = new Map<string, AssetMedia>();
const listeners = new Set<() => void>();

/** Adds or replaces the media of the rows' assets (asset.list `assets`, sfx.list `sfx`). */
export function putAssetMedia(rows: readonly AssetMediaRow[]): void {
  let changed = false;
  for (const r of rows) {
    const id = r.asset_id ?? r.sfx_id;
    if (!id) continue;
    const proxy = (r.asset_id ? r.proxy_path : (r.path ?? r.proxy_path)) ?? null;
    const m = { proxy, wave: r.wave_path ?? null };
    const old = known.get(id);
    if (old && old.proxy === m.proxy && old.wave === m.wave) continue;
    known.set(id, m);
    changed = true;
  }
  if (changed) for (const fn of [...listeners]) fn();
}

/** An asset's media, or undefined when no row has named it yet. */
export function assetMedia(id: string): AssetMedia | undefined {
  return known.get(id);
}

/** Calls `fn` whenever rows change; returns the unsubscribe function. */
export function onAssetMedia(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Tests only: forgets every row. */
export function resetAssetMediaForTests(): void {
  known.clear();
}
