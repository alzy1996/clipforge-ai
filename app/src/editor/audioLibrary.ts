/**
 * T5 (docs/05 §9.2): the editor's link to the engine for imported files and SFX.
 *
 * - `refreshAudioCtx(jobId)`: asset.list + sfx.list + job.speech + job.loudness → the preview's file
 *   table (preview/assetMedia.ts) and `store.setAudioCtx`. Called when a scan's project is ready and
 *   after every import.
 * - `removeAsset(id)`: asset.remove, then the same refresh (the file's items stay, drawn missing).
 * - `importMedia(kind)`: the OS picker (transport.pickMedia), asset.import of each file, one at a
 *   time; a refused file says why in a toast and the rest still come in. Returns the new asset ids.
 * - `audition(id)`: plays an imported sound or SFX once in the media panel (its 44 px play button);
 *   another press, or another sound, stops it. The fake engine has no files: it only shows the state.
 */
import { create } from "zustand";
import { engine } from "../engine";
import { loadAudioCtx } from "../engine/assets";
import { toastError } from "../state/engineSync";
import { call } from "../state/actions";
import { useApp } from "../state/store";
import { putAssetMedia, assetMedia } from "./preview/assetMedia";
import { useEditor } from "./state";

interface AudioLibState {
  /** asset.import in progress (the Import buttons show a spinner and are disabled). */
  importing: boolean;
  /** The asset / SFX id whose sound plays in the panel. */
  playing: string | null;
}

export const useAudioLib = create<AudioLibState>()(() => ({ importing: false, playing: null }));

let refreshSeq = 0;

/** Loads the imported files, SFX, speech and loudness into the editor (see the file comment). */
export async function refreshAudioCtx(jobId?: string | null, send: typeof call = call): Promise<void> {
  const seq = ++refreshSeq;
  try {
    const patch = await loadAudioCtx(send, jobId ?? undefined);
    if (seq !== refreshSeq) return;
    putAssetMedia(Object.entries(patch.files).map(([id, f]) => ({ asset_id: id, proxy_path: f.path, wave_path: f.wavePath })));
    useEditor.getState().setAudioCtx({ assets: patch.assets, speech: patch.speech, loudness: patch.loudness });
  } catch {
    // The engine's lists failed: keep what the editor has (the catalog SFX are always there).
  }
}

/** Forgets an imported file (asset.remove) and reloads the lists; false (with a toast) when refused. */
export async function removeAsset(assetId: string, send: typeof call = call): Promise<boolean> {
  try {
    await send("asset.remove", { asset_id: assetId });
  } catch (e) {
    toastError(e);
    return false;
  }
  await refreshAudioCtx(useEditor.getState().jobId, send);
  return true;
}

/** Picks files and imports them (see the file comment). */
export async function importMedia(kind: "music" | "any"): Promise<string[]> {
  const t = engine().transport;
  if (useAudioLib.getState().importing) return [];
  if (!t.pickMedia) {
    useApp.getState().toastShow({ tone: "info", msg: { key: "editor.import.noPicker" } });
    return [];
  }
  let paths: string[];
  try {
    paths = await t.pickMedia(kind);
  } catch (e) {
    toastError(e);
    return [];
  }
  if (!paths.length) return [];
  useAudioLib.setState({ importing: true });
  const ids: string[] = [];
  let again = 0;
  try {
    for (const path of paths) {
      try {
        const r = await call("asset.import", { path });
        ids.push(r.asset.asset_id);
        if (r.existing) again++;
      } catch (e) {
        toastError(e);
      }
    }
    await refreshAudioCtx(useEditor.getState().jobId);
  } finally {
    useAudioLib.setState({ importing: false });
  }
  const fresh = ids.length - again;
  if (fresh > 0) useApp.getState().toastShow({ tone: "ok", msg: { key: "editor.import.done", params: { n: fresh } } });
  else if (again > 0) useApp.getState().toastShow({ tone: "info", msg: { key: "editor.import.already", params: { n: again } } });
  return ids;
}

let player: HTMLAudioElement | null = null;
let fakeTimer: ReturnType<typeof setTimeout> | null = null;

/** Stops the panel's sound. */
export function stopAudition(): void {
  if (player) {
    player.pause();
    player.removeAttribute("src");
    player = null;
  }
  if (fakeTimer) clearTimeout(fakeTimer);
  fakeTimer = null;
  if (useAudioLib.getState().playing !== null) useAudioLib.setState({ playing: null });
}

/** Plays (or, pressed again, stops) an imported sound or SFX in the panel. */
export function audition(id: string): void {
  const was = useAudioLib.getState().playing;
  stopAudition();
  if (was === id) return;
  const info = useEditor.getState().ctx.assets?.[id];
  const t = engine().transport;
  const file = assetMedia(id)?.proxy ?? null;
  useAudioLib.setState({ playing: id });
  if (t.kind === "mock" || !file) {
    // No file to play (the fake engine): show the playing state for the sound's length, at most 3 s.
    fakeTimer = setTimeout(stopAudition, Math.min(3, Math.max(0.3, info?.duration ?? 1)) * 1000);
    return;
  }
  const a = new Audio(t.mediaUrl(file));
  player = a;
  a.onended = () => {
    if (player === a) stopAudition();
  };
  a.onerror = () => {
    if (player === a) stopAudition();
  };
  a.play().catch(() => {
    if (player === a) stopAudition();
  });
}
