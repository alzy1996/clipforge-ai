/**
 * Data for the in-browser fake engine. Everything starts from the REAL VOD #1 replies in
 * fixtures/vod1_samples.json; scenarios only change values, never shapes.
 */
import fixtureJson from "./fixtures/vod1_samples.json";
import {
  APP_STAGES,
  type ClipRow,
  type ClipStatus,
  type HardwareReply,
  type HelloReply,
  type JobStatusReply,
  type ModelRow,
  type StageRun,
  type VodRow,
  type WireError,
} from "./types";

interface Fixture {
  hello: HelloReply;
  hardware_cloud: HardwareReply;
  hardware_sam_pc: HardwareReply;
  vods: VodRow[];
  job: JobStatusReply;
  clips: ClipRow[];
  error_examples: WireError[];
}

export const fixture = fixtureJson as unknown as Fixture;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export const DATA_ROOT = "C:\\Users\\Player\\AppData\\Local\\ClipForge";
export const VIDEOS = "C:\\Users\\Player\\Videos";
export const DEFAULT_OUT_DIR = `${VIDEOS}\\ClipForge`;

// Sizes from the engine (2026-12-04): Whisper 1,622 MB; the "cuda" pack is cuBLAS only, one 553 MB file.
const MB = 1_000_000;
const CUDA_BYTES = 553_162_896;
export function baseModels(): ModelRow[] {
  return [
    { name: "whisper", kind: "model", size_bytes: 1622 * MB, done_bytes: 1622 * MB, state: "ready", needed: true },
    { name: "cuda", kind: "gpu_lib", size_bytes: CUDA_BYTES, done_bytes: CUDA_BYTES, state: "ready", needed: true },
  ];
}

/** Windows: the oldest NVIDIA driver the CUDA pack works with. */
export const DRIVER_MIN = "527.41";

export function hardwareSam(): HardwareReply {
  return { ...clone(fixture.hardware_sam_pc), driver_min: DRIVER_MIN, encoders: ["h264_nvenc"] };
}

export function hardwareCloud(): HardwareReply {
  return { ...clone(fixture.hardware_cloud), driver_min: DRIVER_MIN };
}

/** Below minimum: 6 GB of video memory and a driver older than DRIVER_MIN (so cuda_ok is false). */
export function hardwareBelowMin(): HardwareReply {
  return {
    gpus: [{ name: "NVIDIA GeForce GTX 1660 SUPER", vendor: "nvidia", vram_mb: 6144, driver: "512.95" }],
    tier: "T0",
    cuda_ok: false,
    vulkan_ok: null,
    encoders: ["h264_nvenc"],
    disk_free_mb: 41_200,
    driver_min: DRIVER_MIN,
  };
}

/** Where the engine keeps a recording's picture: <data>\cache\<fingerprint hex>\poster.jpg (paths.poster_for). */
export function posterPath(fingerprint: string): string {
  return `${DATA_ROOT}\\cache\\${fingerprint.split(":").pop()}\\poster.jpg`;
}

/** VOD #1 from the fixture (recorded before pictures existed, so its poster path is added here). */
export function vod1(): VodRow {
  const v = clone(fixture.vods[0]);
  return { ...v, thumb_path: v.thumb_path ?? posterPath(v.fingerprint) };
}

/** Another recording, same shapes (1080p60 with a separate mic track). */
export function makeVod(id: string, name: string, opts: Partial<VodRow> = {}): VodRow {
  const base = vod1();
  const fingerprint = `sha256:${id.slice(2).padEnd(64, "0")}`;
  return {
    ...base,
    id,
    fingerprint,
    thumb_path: posterPath(fingerprint),
    path: `${VIDEOS}\\${name}`,
    size_bytes: 3_412_665_210,
    duration_s: 3127.4,
    width: 1920,
    height: 1080,
    fps_num: 60,
    fps_den: 1,
    mic_track: 1,
    tracks: [
      { index: 0, codec: "aac", channels: 2, rate: 48000, lufs: -23.4, role: "game" },
      { index: 1, codec: "aac", channels: 1, rate: 48000, lufs: -27.9, role: "mic" },
    ],
    status: "ready",
    created_at: "2026-12-02T19:20:11.000Z",
    updated_at: "2026-12-02T19:20:11.000Z",
    ...opts,
  };
}

export const VOD_B_NAME = "HELLDIVERS 2_06-12-2024_21-14-03-112.mp4";
export const VOD_C_NAME = "Desktop 2026.11.28 - 20.41.10.02.mkv";
export const VOD_D_NAME = "HELLDIVERS 2_29-11-2024_19-02-44-501.mp4";

/** Measured stage times on VOD #1 (docs/02 §18), seconds. */
export const STAGE_SECONDS: Record<string, number> = {
  ingest: 5.1,
  hear: 35.8,
  see: 72.1,
  pick: 0.1,
  words: 96.7,
  snap: 0.1,
  preview: 3.4,
};

/** Share of run time per stage, for overall_pct (same weights as the engine, render excluded). */
export const STAGE_WEIGHT: Record<string, number> = {
  ingest: 1,
  hear: 15,
  see: 30,
  pick: 1,
  words: 25,
  snap: 2,
  preview: 6,
};

export function overallPct(stage: string, stagePct: number): number {
  const total = APP_STAGES.reduce((a, s) => a + STAGE_WEIGHT[s], 0);
  let done = 0;
  for (const s of APP_STAGES) {
    if (s === stage) break;
    done += STAGE_WEIGHT[s];
  }
  return Math.round(((done + (STAGE_WEIGHT[stage] ?? 0) * (stagePct / 100)) / total) * 1000) / 10;
}

/** Stage rows for a job that has finished `doneUntil` (exclusive) and is at `current`. */
export function stagesUpTo(current: string | null, currentStatus: StageRun["status"] = "running"): StageRun[] {
  const out: StageRun[] = [];
  for (const s of APP_STAGES) {
    if (s === current) {
      out.push({ stage: s, status: currentStatus, duration_s: null });
      break;
    }
    out.push({ stage: s, status: "done", duration_s: STAGE_SECONDS[s] });
  }
  return out;
}

export function makeJob(id: string, vodId: string, opts: Partial<JobStatusReply> = {}): JobStatusReply {
  const base = clone(fixture.job);
  return {
    ...base,
    id,
    vod_id: vodId,
    tier: "T1",
    options_json: "{}",
    stages: stagesUpTo(null),
    queue_position: 0,
    ...opts,
  };
}

/** VOD #1's job from the fixture, as an app job (no render stage). */
export function vod1Job(): JobStatusReply {
  const j = clone(fixture.job);
  j.stages = j.stages.filter((s) => s.stage !== "render");
  j.tier = "T1";
  return j;
}

/** Fixture clips, re-keyed for another job; statuses applied by rank. */
export function clipsFor(jobId: string, statuses: Partial<Record<number, ClipStatus>> = {}, fallback: ClipStatus = "candidate"): ClipRow[] {
  const same = jobId === fixture.job.id;
  return clone(fixture.clips).map((c) => {
    const id = same ? c.id : `c_${jobId.slice(2, 8)}${c.id.slice(2, 8)}`;
    const rank = c.rank ?? 0;
    const status = statuses[rank] ?? fallback;
    return {
      ...c,
      id,
      job_id: jobId,
      status,
      updated_by: status === "candidate" ? "engine" : "user",
      thumb_path: c.thumb_path?.replace(c.id, id) ?? null,
      proxy_path: c.proxy_path?.replace(c.id, id) ?? null,
    };
  });
}

/** Neutral generated art for a clip (our own SVGs in public/mock/). */
export function mockArtIndex(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return (h % 10) + 1;
}
