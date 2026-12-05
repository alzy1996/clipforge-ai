/**
 * T5 (docs/05 §9.2): engine rows → the editor's audio context.
 *
 * asset.list / sfx.list rows become `AssetInfo` (editor/model/types.ts), job.speech spans become
 * `SpeechSpan` (VOD seconds), job.loudness becomes L_game (LUFS). `loadAudioCtx` asks the engine for all
 * of them at once and returns the patch `store.setAudioCtx` takes. Asset ids are the engine's ("a_…"), SFX
 * ids "<kind>_<variant>": neither can collide with clip ids ("c_…").
 */
import type { AssetInfo, SpeechSpan } from "../editor/model/types";
import type { ArgsOf, AssetRow, CommandName, JobLoudnessReply, JobSpeechReply, ReplyOf, SfxRow } from "./types";

type Call = <C extends CommandName>(cmd: C, args: ArgsOf<C>) => Promise<ReplyOf<C>>;

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** An imported file as the editor knows it. */
export function assetInfoOf(r: AssetRow): AssetInfo {
  const out: AssetInfo = {
    id: r.asset_id,
    kind: "file",
    media: r.kind,
    name: r.name,
    duration: r.kind === "image" || !finite(r.duration_s) ? 0 : Math.max(0, r.duration_s),
    lufs: finite(r.lufs) ? r.lufs : null,
    missing: r.missing === true,
  };
  if (r.kind === "video") out.hasAudio = r.has_audio === true;
  // T6: a song's beats (beats.py at import, package B), seconds into the file; kept when given.
  const beats = (r as { beats?: unknown }).beats;
  if (r.kind === "audio" && Array.isArray(beats)) out.beats = beats.filter(finite);
  return out;
}

/** An SFX made in code as the editor knows it (the same id and kind / variant as catalogSfx()). */
export function sfxInfoOf(r: SfxRow): AssetInfo {
  return {
    id: r.sfx_id,
    kind: "sfx",
    media: "audio",
    name: r.sfx_id,
    duration: finite(r.duration_s) ? r.duration_s : 0,
    lufs: finite(r.lufs) ? r.lufs : null,
    missing: false,
    sfxKind: r.kind,
    variant: r.variant,
  };
}

/** Speech spans of a job.speech reply; null before HEAR has run (unknown, not "no speech"). */
export function speechOf(r: JobSpeechReply): SpeechSpan[] | null {
  if (!r.ready) return null;
  return r.spans.filter((s) => finite(s.t0_s) && finite(s.t1_s) && s.t1_s > s.t0_s).map((s) => ({ t0: s.t0_s, t1: s.t1_s }));
}

/** L_game of a job.loudness reply (LUFS), null when unknown or silent. */
export function loudnessOf(r: JobLoudnessReply): number | null {
  return finite(r.lufs) ? r.lufs : null;
}

/** The files the app plays / draws for an asset or SFX id: the engine's copy and its waveform. */
export interface AssetFiles {
  path: string | null;
  wavePath: string | null;
}

export function assetFilesOf(assets: readonly AssetRow[], sfx: readonly SfxRow[]): Record<string, AssetFiles> {
  const out: Record<string, AssetFiles> = {};
  for (const s of sfx) out[s.sfx_id] = { path: s.path, wavePath: s.wave_path };
  for (const a of assets) out[a.asset_id] = { path: a.proxy_path, wavePath: a.wave_path };
  return out;
}

export interface AudioCtxPatch {
  assets: AssetInfo[];
  speech?: SpeechSpan[] | null;
  loudness?: number | null;
}

/**
 * Everything `store.setAudioCtx` needs: imported files + SFX always; with a job, its speech and loudness.
 * A failing speech / loudness call leaves that field unknown (null) rather than failing the whole patch;
 * a failing asset.list or sfx.list rejects (the caller keeps the assets it has).
 */
export async function loadAudioCtx(call: Call, jobId?: string): Promise<AudioCtxPatch & { files: Record<string, AssetFiles> }> {
  const [assets, sfx, speech, loud] = await Promise.all([
    call("asset.list", {}),
    call("sfx.list", {}),
    jobId ? call("job.speech", { job_id: jobId }).catch(() => null) : Promise.resolve(undefined),
    jobId ? call("job.loudness", { job_id: jobId }).catch(() => null) : Promise.resolve(undefined),
  ]);
  const patch: AudioCtxPatch & { files: Record<string, AssetFiles> } = {
    assets: [...sfx.sfx.map(sfxInfoOf), ...assets.assets.map(assetInfoOf)],
    files: assetFilesOf(assets.assets, sfx.sfx),
  };
  if (speech !== undefined) patch.speech = speech ? speechOf(speech) : null;
  if (loud !== undefined) patch.loudness = loud ? loudnessOf(loud) : null;
  return patch;
}
