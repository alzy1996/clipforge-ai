/**
 * Protocol shapes (docs/02 §7 + §7.1), checked against the real VOD #1 replies in
 * fixtures/vod1_samples.json. One JSON object per line, `"v": 1` on every message.
 */

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// Wire envelopes
// ---------------------------------------------------------------------------

export interface WireCommand {
  v: number;
  id: string;
  cmd: string;
  args: Record<string, unknown>;
}

export interface WireError {
  code: string;
  key: string;
  params: Record<string, unknown>;
}

export interface WireReplyOk {
  v: number;
  id: string | null;
  ok: true;
  data: unknown;
}

export interface WireReplyErr {
  v: number;
  id: string | null;
  ok: false;
  error: WireError;
}

export interface WireEvent {
  v: number;
  event: string;
  data: unknown;
}

export type WireMessage = WireReplyOk | WireReplyErr | WireEvent;

// ---------------------------------------------------------------------------
// Shared enums
// ---------------------------------------------------------------------------

export type Mode = "skill" | "funny" | "both";
export type Format = "16x9" | "9x16";
export type CaptionLang = "auto" | "en" | "ar";
export type Layout916 = "A" | "C";
export type UiLang = "en" | "ar";

/** Stage order of a job started from the app (docs/02 §7.1: it stops after PREVIEW). */
export const APP_STAGES = ["ingest", "hear", "see", "pick", "words", "snap", "preview"] as const;
export type AppStage = (typeof APP_STAGES)[number];
/** Every stage the engine knows (render only runs for command-line jobs). */
export type StageName = AppStage | "render" | "director";

export type JobStatus = "queued" | "running" | "paused" | "done" | "failed" | "cancelled" | "interrupted";
export type StageRunStatus = "running" | "done" | "failed" | "skipped" | "cancelled";
export type VodStatus = "new" | "processing" | "ready" | "interrupted" | "failed" | "missing";
export type ClipStatus = "candidate" | "kept" | "deleted" | "exported";
export type ClipKind = "skill" | "funny" | "mark";
export type ModelState = "missing" | "partial" | "downloading" | "ready" | "broken";
export type ModelKind = "model" | "gpu_lib";
export type CaptionsOutcome = "burned" | "srt" | "none";

// ---------------------------------------------------------------------------
// Command replies
// ---------------------------------------------------------------------------

/** `hello {app_version}` */
export interface HelloReply {
  engine_version: string;
  protocol: number;
  pid: number;
}

export interface Gpu {
  name: string;
  vendor: string;
  vram_mb: number;
  driver: string;
}

/** `system.hardware` */
export interface HardwareReply {
  gpus: Gpu[];
  tier: string;
  cuda_ok: boolean;
  vulkan_ok: boolean | null;
  /** The H.264 encoder RENDER will use, or [] (none found). */
  encoders: string[];
  disk_free_mb: number;
  /** Oldest NVIDIA driver the CUDA pack works with (Windows, e.g. "527.41"); cuda_ok is false below it. */
  driver_min?: string | null;
}

export interface ModelRow {
  name: string;
  kind: ModelKind;
  size_bytes: number;
  done_bytes: number;
  state: ModelState;
  needed: boolean;
}

/** `models.status` */
export interface ModelsStatusReply {
  models: ModelRow[];
  ready: boolean;
}

/** `models.download {name}` */
export interface ModelsDownloadReply {
  name: string;
  state: "downloading";
}

/** `models.cancel {name}` → "cancelling" while downloading; models.failed {code: "CANCELLED"} follows. */
export interface ModelsCancelReply {
  name: string;
  state: ModelState | "cancelling";
}

export interface Track {
  index: number;
  role: string; // "mix" | "game" | "mic" | "silent" | "duplicate" | …
  lufs: number | null;
  speech_share?: number | null;
  duplicate_of?: number | null;
}

/** `vod.add` reply → probe */
export interface VodProbe {
  duration_s: number;
  fps: [number, number] | null;
  is_16x9: boolean;
  hdr: boolean;
  chapters: { start_s: number; end_s: number; title?: string | null }[];
  width: number;
  height: number;
  vcodec: string | null;
  is_vfr: boolean;
  keyframe_gap_s: number | null;
  size_bytes: number;
}

export interface GameMatch {
  id: string | null;
  source: string | null; // "filename" | "folder" | "vlm" | "manual"
  confidence: number | null;
}

/** `vod.add {path}` */
export interface VodAddReply {
  vod_id: string;
  probe: VodProbe;
  game: GameMatch;
  tracks: Track[];
  mic_track: number | null;
  warnings: string[];
  existing: boolean;
  /** The recording's picture (320×180 JPEG, cache\<fingerprint>\poster.jpg), or null when ffmpeg could not make one. */
  thumb_path: string | null;
}

/** A row of `vod.list` (fixture `vods[]`). */
export interface VodRow {
  id: string;
  fingerprint: string;
  path: string;
  size_bytes: number;
  mtime_utc: string | null;
  duration_s: number;
  width: number | null;
  height: number | null;
  fps_num: number | null;
  fps_den: number | null;
  is_vfr: number;
  vcodec: string | null;
  keyframe_gap_s: number | null;
  mic_track: number | null;
  start_utc: string | null;
  start_source: string | null;
  game_id: string | null;
  game_source: string | null;
  game_confidence: number | null;
  status: VodStatus;
  created_at: string;
  updated_at: string;
  tracks: (Track & { codec?: string; channels?: number; rate?: number })[];
  /** The recording's picture, as on `vod.add`; null when there is none yet. */
  thumb_path: string | null;
}

export interface VodListReply {
  vods: VodRow[];
}

/** `vod.remove {vod_id, delete_cache?}` */
export interface VodRemoveReply {
  vod_id: string;
  removed: true;
}

/** `job.start` / `job.resume` */
export interface JobStartReply {
  job_id: string;
  queue_position: number;
}

/** `job.cancel` */
export interface JobCancelReply {
  job_id: string;
  status: "cancelled" | "cancelling";
}

export interface StageRun {
  stage: StageName | string;
  status: StageRunStatus;
  duration_s: number | null;
}

/** `job.status {job_id}` (fixture `job`) */
export interface JobStatusReply {
  id: string;
  vod_id: string;
  mode: Mode | "marked_only";
  caption_lang: CaptionLang;
  profile_id: string;
  profile_version: number;
  tier: string;
  engine_version: string;
  status: JobStatus;
  stage: StageName | string | null;
  error_code: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  options_json: string;
  formats: Format[];
  stages: StageRun[];
  queue_position: number;
}

/** A row of `job.list {limit?}` (added for v0.1; shape from the lead). */
export interface JobListRow {
  job_id: string;
  vod_id: string;
  vod_name: string;
  vod_path: string;
  status: JobStatus;
  stage: string | null;
  mode: Mode | "marked_only";
  formats: Format[];
  created_at: string;
  finished_at: string | null;
  error_code: string | null;
  clips: number;
  kept: number;
  deleted: number;
}

export interface JobListReply {
  jobs: JobListRow[];
}

export interface Anchor {
  t: number;
  kind: string; // "loud" | "laugh" | "scream" | "cheer" | "action" | "hud" | …
  value: number;
  name?: string;
  side?: "skill" | "funny";
}

export interface ClipSignals {
  signals: Record<string, number>;
  anchors: Anchor[];
  weights: { funny?: Record<string, number>; skill?: Record<string, number> };
  inactive?: number;
  window?: [number, number];
  pick_span?: [number, number];
  snap?: { from?: [number, number]; why_in?: string; why_out?: string[] };
}

/** A row of `clips.list {job_id}` (fixture `clips[]`). */
export interface ClipRow {
  id: string;
  job_id: string;
  rank: number | null;
  kind: ClipKind;
  anchor_s: number;
  in_s: number;
  out_s: number;
  user_in_s: number | null;
  user_out_s: number | null;
  s_funny: number | null;
  s_skill: number | null;
  s_pre: number;
  vlm_keep: number | null;
  vlm_score: number | null;
  vlm_kind: string | null;
  s_final: number;
  title: string | null;
  hook: string | null;
  reason: string | null;
  captions_on: number;
  caption_lang: string | null;
  status: ClipStatus;
  updated_by: "engine" | "user";
  created_at: string;
  updated_at: string;
  signals: ClipSignals;
  thumb_path: string | null;
  proxy_path: string | null;
  proxy_t0_s: number | null;
}

export interface ClipsListReply {
  clips: ClipRow[];
}

/** `clip.preview {clip_id}` */
export interface ClipPreviewReply {
  clip_id: string;
  proxy_path: string;
  proxy_t0_s: number;
  proxy_duration_s: number;
  thumb_path: string | null;
  wave_path: string | null;
}

/** `clip.preview.cancel {clip_id}`: the clip.preview calls for the clip stop (they answer CANCELLED). */
export interface ClipPreviewCancelReply {
  clip_id: string;
  /** How many calls were stopped (0: none was building or waiting). */
  cancelled: number;
}

/** `labels.set {clip_id, verdict}` */
export interface LabelsSetReply {
  clip_id: string;
  verdict: "KEEP" | "DELETE" | "NONE";
}

/** `export.start {clip_ids, formats, layout, out_dir}` */
export interface ExportStartReply {
  batch_id: string;
  queue_position: number;
}

/** `export.cancel {batch_id}` */
export interface ExportCancelReply {
  batch_id: string;
  status: "cancelled" | "cancelling";
}

// --- the montage export (docs/05 §8.8): stage the plans + sprites, then one batch on the heavy lane ---

/** `export.stage {job_id}` → a folder in the engine's cache the montage's files are put into. */
export interface ExportStageReply {
  stage_id: string;
}

/** `export.put {stage_id, name, data, part?, parts?}`: `data` = base64 (≤ 700,000 chars); a bigger
 *  file comes in numbered parts 0 … parts − 1, in order. `bytes` = the file's size so far. */
export interface ExportPutReply {
  bytes: number;
}

export interface ExportStageDropReply {
  stage_id: string;
  dropped: boolean;
}

/** `export.timeline {stage_id, job_id, rev, formats, out_dir}`: the stage holds plan_<fmt>.json,
 *  gfx_<fmt>.json and its PNGs for each format. */
export interface ExportTimelineReply {
  batch_id: string;
  queue_position: number;
}

export interface ExportTimelineCancelReply {
  batch_id: string;
  status: "cancelled" | "cancelling";
}

/** `settings.get {key}`: unset keys the app uses come back with their default and is_default: true. */
export interface SettingsGetReply<T = unknown> {
  key: string;
  value: T | null;
  is_default: boolean;
}

/** `settings.set {key, value}` */
export interface SettingsSetReply<T = unknown> {
  key: string;
  value: T;
}

/** `logs.export` */
export interface LogsExportReply {
  zip_path: string;
}

/**
 * `project.get {job_id}` (docs/05 §7.4): the scan's saved editor project and undo history. A scan never
 * saved has project, history and updated_at null and rev 0. The engine stores both as given; the editor
 * checks their shape (app/src/editor/model/types.ts).
 */
export interface ProjectGetReply {
  project: unknown | null;
  rev: number;
  history: unknown | null;
  updated_at: string | null;
}

/**
 * `project.save {job_id, project, history?, backup?}`: rev goes up by one per save. Each save replaces both
 * the project and the history (no history = none kept). `backup: true` first copies the row it replaces
 * into the engine's project_backups table (the editor asks for it when the saved project could not be
 * opened). BAD_ARGS {arg: "project" | "history" | "backup"} when the project's `v` is not an integer in
 * 1 … PROJECT_VERSION (app/src/editor/model/types.ts; a newer project is refused) or not of this job,
 * history is not an object, backup is not a boolean, or their JSON passes 900 000 bytes.
 */
export interface ProjectSaveReply {
  rev: number;
  updated_at: string;
}

// --- T5 audio (docs/05 §9.2): imported files, SFX made in code, the scan's speech and loudness ---

export type AssetKind = "video" | "image" | "audio";

/**
 * An imported file (asset.import / asset.list). `path` is the user's own file (never moved or deleted by
 * the engine); `proxy_path` is the engine's copy the app plays / shows: video → 540p H.264 + 44.1 kHz AAC
 * MP4; image → PNG (with alpha) or JPEG, longest side ≤ 4,096 px; audio → 44.1 kHz stereo AAC M4A.
 * `wave_path` = peaks every 20 ms ({t0_s: 0, step_s, peaks}, the clip waveform format) when it has sound.
 * `missing` = the user's file or the engine's copy is gone (the editor keeps its items, marked).
 */
export interface AssetRow {
  asset_id: string;
  kind: AssetKind;
  name: string;
  path: string;
  size_bytes: number;
  /** Seconds; 0 for an image. */
  duration_s: number;
  width: number | null;
  height: number | null;
  fps_num: number | null;
  fps_den: number | null;
  has_audio: boolean;
  /** Integrated loudness of its sound (ebur128 I), LUFS; null when silent or none. */
  lufs: number | null;
  proxy_path: string | null;
  wave_path: string | null;
  missing: boolean;
  created_at: string;
  /**
   * T6: a song's beats, seconds into the file (engine beats.py, detected once at import and cached);
   * null for images and videos, and for a song whose beats are not known.
   */
  beats?: number[] | null;
  /** T6: the song's tempo from those beats; null when not known. */
  bpm?: number | null;
}

/**
 * `asset.import {path}`: probe + the engine's copies (can take minutes for a long video). The same path
 * again answers its row with `existing: true` (made again when the file changed). Errors: BAD_ARGS {arg:
 * path} (not absolute), NOT_FOUND {what: "file"}, ASSET_UNREADABLE {reason: "format" | "codec" | "empty"}
 * (only H.264 / HEVC / AV1 video, PNG / JPEG images, AAC / MP3 / FLAC / PCM / Vorbis / Opus sound in
 * MP4 / MOV, MKV, MP3, WAV, FLAC, Ogg or a single image; WebP is refused), FFMPEG_FAILED.
 */
export interface AssetImportReply {
  asset: AssetRow;
  existing: boolean;
}

export interface AssetListReply {
  assets: AssetRow[];
}

/** `asset.remove {asset_id}`: forgets it and deletes the engine's copies (never the user's file). */
export interface AssetRemoveReply {
  asset_id: string;
  removed: true;
}

/** One SFX made in code (engine sfx.py): 16-bit stereo 44.1 kHz WAV, peak −3 dBFS. id = "<kind>_<variant>". */
export interface SfxRow {
  sfx_id: string;
  kind: string;
  variant: number;
  duration_s: number;
  peak_dbfs: number | null;
  /** Integrated loudness; null for a sound shorter than one 400 ms gating block (hit). */
  lufs: number | null;
  rate: number;
  path: string;
  wave_path: string;
}

export interface SfxListReply {
  sfx: SfxRow[];
}

/**
 * `job.speech {job_id}`: speech on the voice track (the mic when there is one, else the mix), VOD seconds,
 * sorted, not overlapping. From HEAR's speech scores ≥ the profile's threshold; `ready: false` (no spans)
 * before HEAR has run. `mic` = the recording has a separate mic track (duck default).
 */
export interface JobSpeechReply {
  job_id: string;
  ready: boolean;
  threshold: number;
  mic: boolean;
  track: number | null;
  spans: { t0_s: number; t1_s: number }[];
}

/**
 * `job.loudness {job_id}`: integrated loudness (LUFS) of the recording's programme sound (the mix, else
 * the game track) = L_game for the default music level. `source` "hear" (from the whole recording's
 * momentary loudness) or "ingest" (three 60-s samples, before HEAR ran); lufs null when silent / unknown.
 */
export interface JobLoudnessReply {
  job_id: string;
  lufs: number | null;
  track: number | null;
  source: "hear" | "ingest" | null;
}

/** One caption word (clip.words): VOD seconds; the user's own text when they edited it. */
export interface WordRow {
  i: number;
  t0_s: number;
  t1_s: number;
  text: string;
}

/**
 * The job profile's caption preset as clip.words sends it (docs/05 §8.2): the profile's
 * `tuning.captions` without its font fields, plus `caption_y` from its `vertical` block.
 */
export interface CaptionPresetWire {
  words_per_line: [number, number];
  gap_new_line_s: number;
  hold_after_s: number;
  min_line_s: number;
  uppercase_en: boolean;
  strip_chars: string;
  colors: { text: string; current: string; outline: string };
  size_pct: { "916": { en: number; ar: number }; "169": { en: number; ar: number } };
  caption_y: Record<string, number>;
}

/**
 * `clip.words {clip_id}` (docs/05 §8.2): the clip's caption words (VOD seconds), in order, hidden and
 * empty words left out, the user's own text winning; [] when it has none. `captions` is the job
 * profile's preset.
 * NOT_FOUND for an unknown clip.
 */
export interface ClipWordsReply {
  words: WordRow[];
  captions: CaptionPresetWire;
}

/** Command name → [args, reply]. */
export interface CommandMap {
  hello: [{ app_version: string }, HelloReply];
  shutdown: [Record<string, never>, { stopping: boolean }];
  "system.hardware": [Record<string, never>, HardwareReply];
  "models.status": [Record<string, never>, ModelsStatusReply];
  "models.download": [{ name: string }, ModelsDownloadReply];
  "models.cancel": [{ name: string }, ModelsCancelReply];
  "vod.add": [{ path: string }, VodAddReply];
  "vod.list": [Record<string, never>, VodListReply];
  "vod.remove": [{ vod_id: string; delete_cache?: boolean }, VodRemoveReply];
  "job.start": [{ vod_id: string; mode: Mode; formats: Format[]; caption_lang: CaptionLang }, JobStartReply];
  "job.cancel": [{ job_id: string }, JobCancelReply];
  "job.resume": [{ job_id: string }, JobStartReply];
  "job.status": [{ job_id: string }, JobStatusReply];
  "job.list": [{ limit?: number }, JobListReply];
  "clips.list": [{ job_id: string }, ClipsListReply];
  "clip.preview": [{ clip_id: string }, ClipPreviewReply];
  "clip.preview.cancel": [{ clip_id: string }, ClipPreviewCancelReply];
  "clip.words": [{ clip_id: string }, ClipWordsReply];
  "labels.set": [{ clip_id: string; verdict: "KEEP" | "DELETE" | "NONE" }, LabelsSetReply];
  "project.get": [{ job_id: string }, ProjectGetReply];
  "project.save": [{ job_id: string; project: unknown; history?: unknown; backup?: boolean }, ProjectSaveReply];
  "export.start": [{ clip_ids: string[]; formats: Format[]; layout: Layout916; out_dir: string }, ExportStartReply];
  "export.cancel": [{ batch_id: string }, ExportCancelReply];
  "export.stage": [{ job_id: string }, ExportStageReply];
  "export.put": [{ stage_id: string; name: string; data: string; part?: number; parts?: number }, ExportPutReply];
  "export.stage.drop": [{ stage_id: string }, ExportStageDropReply];
  "export.timeline": [
    { stage_id: string; job_id: string; rev: number; formats: Format[]; out_dir: string },
    ExportTimelineReply,
  ];
  "export.timeline.cancel": [{ batch_id: string }, ExportTimelineCancelReply];
  "settings.get": [{ key: string }, SettingsGetReply];
  "settings.set": [{ key: string; value: unknown }, SettingsSetReply];
  "logs.export": [Record<string, never>, LogsExportReply];
  "asset.import": [{ path: string }, AssetImportReply];
  "asset.list": [Record<string, never>, AssetListReply];
  "asset.remove": [{ asset_id: string }, AssetRemoveReply];
  "sfx.list": [Record<string, never>, SfxListReply];
  "job.speech": [{ job_id: string }, JobSpeechReply];
  "job.loudness": [{ job_id: string }, JobLoudnessReply];
}

export type CommandName = keyof CommandMap;
export type ArgsOf<C extends CommandName> = CommandMap[C][0];
export type ReplyOf<C extends CommandName> = CommandMap[C][1];

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface JobProgressEvent {
  job_id: string;
  stage: StageName | string;
  stage_pct: number;
  overall_pct: number;
  eta_s: number | null;
}

export interface JobStageDoneEvent {
  job_id: string;
  stage: StageName | string;
  duration_s: number;
}

export interface JobCandidatesEvent {
  job_id?: string;
  count: number;
}

/** Repeats every 5 s while a stage waits for video memory; the next job.progress ends the pause. */
export interface JobPausedEvent {
  job_id: string;
  stage?: string | null;
  key: string;
  params: { need_gb?: number; free_gb?: number } & Record<string, unknown>;
}

export interface JobDoneEvent {
  job_id: string;
  clips: number;
}

export interface JobFailedEvent extends WireError {
  job_id: string;
  stage: StageName | string | null;
}

export interface ModelsProgressEvent {
  name: string;
  done_bytes: number;
  total_bytes: number;
  pct: number;
}

export interface ModelsDoneEvent {
  name: string;
}

export interface ModelsFailedEvent extends WireError {
  name: string;
}

export interface ExportProgressEvent {
  batch_id: string;
  clip_id: string;
  format: Format;
  files_done: number;
  files_total: number;
  overall_pct: number;
}

export interface ExportFileEvent {
  batch_id: string;
  clip_id: string;
  format: Format;
  path: string | null;
  lufs: number | null;
  true_peak_db: number | null;
  qc_pass: boolean;
  /** The sound check's targets (game profile); null when the file failed before the check. */
  target_lufs?: number | null;
  tp_max_db?: number | null;
  captions: CaptionsOutcome;
  /** A file that failed: path is null and error says why. The batch goes on. */
  error?: WireError | null;
}

export interface ExportDoneEvent {
  batch_id: string;
  out_dir: string;
  files_ok: number;
  files_failed: number;
}

export interface ExportFailedEvent extends WireError {
  batch_id: string;
}

/** Montage export events (docs/05 §8.8): their own names, so T2's per-clip rows are never touched. */
export type TimelineExportStage = "audio" | "video" | "qc";

export interface TimelineProgressEvent {
  batch_id: string;
  /** null while the sound (shared by both formats) is mixed. */
  format: Format | null;
  stage: TimelineExportStage;
  files_done: number;
  files_total: number;
  file_pct: number;
  overall_pct: number;
  /** T6: while a long montage renders in chunks (docs/05 §9.3), the chunk under way (1-based) of how many. */
  chunk?: number;
  chunks?: number;
}

export interface TimelineFileEvent {
  batch_id: string;
  format: Format;
  path: string | null;
  frames: number | null;
  duration_s: number | null;
  lufs: number | null;
  true_peak_db: number | null;
  qc_pass: boolean;
  encoder: string | null;
  size_bytes: number | null;
  /** The file failed (path null) or its check failed (QC_FAILED {what}). */
  error: WireError | null;
  /** T6: the first render failed QC, so this format was rendered once more (the report says so). */
  rerendered?: boolean;
}

export interface TimelineDoneEvent {
  batch_id: string;
  out_dir: string;
  files_ok: number;
  files_failed: number;
  /** Parts whose source timestamps were not steady (the timestamp frame pick was used). */
  timestamp_parts?: number;
}

export interface TimelineFailedEvent extends WireError {
  batch_id: string;
}

/** Every 5 s, idle too: the "engine alive" signal. stage is "export" during an export batch
 *  (a clip export or a montage export: batch_id names it). */
export interface HeartbeatEvent {
  job_id?: string | null;
  batch_id?: string | null;
  stage?: string | null;
  downloads?: unknown[];
}

export interface EventMap {
  "job.progress": JobProgressEvent;
  "job.stage_done": JobStageDoneEvent;
  "job.candidates": JobCandidatesEvent;
  "job.paused": JobPausedEvent;
  "job.done": JobDoneEvent;
  "job.failed": JobFailedEvent;
  "models.progress": ModelsProgressEvent;
  "models.done": ModelsDoneEvent;
  "models.failed": ModelsFailedEvent;
  "export.progress": ExportProgressEvent;
  "export.file": ExportFileEvent;
  "export.done": ExportDoneEvent;
  "export.failed": ExportFailedEvent;
  "export.timeline.progress": TimelineProgressEvent;
  "export.timeline.file": TimelineFileEvent;
  "export.timeline.done": TimelineDoneEvent;
  "export.timeline.failed": TimelineFailedEvent;
  "engine.heartbeat": HeartbeatEvent;
}

export type EventName = keyof EventMap;

/** Settings keys the app uses (docs/02 §7.1). */
export const SETTINGS_KEYS = {
  lang: "ui.lang",
  outDir: "export.out_dir",
  mode: "job.mode",
  formats: "job.formats",
  captionLang: "job.caption_lang",
  layout: "job.layout",
  setupDone: "setup.done",
} as const;
