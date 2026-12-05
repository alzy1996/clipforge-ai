/**
 * Mock scenarios, chosen with `?mock=<name>`. Each one is a starting engine state plus a few
 * behaviour switches. Shapes always come from the fixture (mockData.ts).
 */
import {
  DEFAULT_OUT_DIR,
  VOD_B_NAME,
  VOD_C_NAME,
  VOD_D_NAME,
  baseModels,
  clipsFor,
  fixture,
  hardwareBelowMin,
  hardwareCloud,
  hardwareSam,
  makeJob,
  makeVod,
  overallPct,
  stagesUpTo,
  vod1,
  vod1Job,
} from "./mockData";
import type { ClipRow, HardwareReply, JobStatusReply, ModelRow, VodRow, WireError } from "./types";

export interface MockJob {
  status: JobStatusReply;
  clips: ClipRow[];
  /** Live numbers for a job shown mid-run (job.status has no percentages). */
  live?: { stage: string; stage_pct: number; overall_pct: number; eta_s: number | null };
  /** A frozen job repeats its live progress and never moves on (stable screenshots). */
  frozen?: boolean;
  /** For a paused job: the job.paused payload. */
  paused?: { key: string; params: Record<string, unknown> };
}

export type JobPlan = "normal" | "fail-hear" | "pause-words" | "zero";
export type ExportPlan = "normal" | "qc-fail" | "disk-low" | "freeze";
export type DownloadPlan = "normal" | "fail-once" | "freeze";

export interface Scenario {
  name: string;
  settings: Record<string, unknown>;
  hardware: HardwareReply | WireError;
  models: ModelRow[];
  /** Model names already downloading at start: slow, steady progress (0.3 % a second), so screenshots show a speed and time left. */
  frozenModels?: string[];
  vods: VodRow[];
  jobs: MockJob[];
  protocol: number;
  exitAfterHelloMs?: number;
  vodAddError?: WireError;
  vodAddNoAudio?: boolean;
  jobPlan: JobPlan;
  previewError?: WireError;
  exportPlan: ExportPlan;
  downloadPlan: DownloadPlan;
  /** The job deep links open when none is named. */
  focusJob?: string;
}

export const SCENARIOS = [
  "default",
  "first-run",
  "downloading",
  "download-failed",
  "models-ready",
  "below-min",
  "no-gpu",
  "hw-error",
  "model-broken",
  "no-jobs",
  "still-recording",
  "unreadable",
  "no-audio",
  "running",
  "queued",
  "gpu-busy",
  "job-failed",
  "interrupted",
  "cancelled",
  "zero-clips",
  "no-funny",
  "all-deleted",
  "preview-failed",
  "export-running",
  "export-qc",
  "export-failed",
  "export-empty",
  "engine-exit",
  "protocol-mismatch",
] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

const J1 = fixture.job.id; // j_4968e5f1a9ef — VOD #1, done
const VB = "v_7e21c04a9b3d";
const VC = "v_1f0d9a6e2c55";
const VD = "v_b83a5f10d7e4";
export const JOB_IDS = {
  vod1: J1,
  b: "j_5a0e7c2d91f4",
  c: "j_c2f1980ab6e3",
  d: "j_0d4e6b3f7a12",
} as const;

function err(code: string, key: string, params: Record<string, unknown> = {}): WireError {
  return { code, key, params };
}

function standardVods(): VodRow[] {
  return [
    vod1(),
    makeVod(VB, VOD_B_NAME, { created_at: "2026-12-04T07:40:02.000Z", updated_at: "2026-12-04T07:52:40.000Z" }),
    makeVod(VC, VOD_C_NAME, {
      game_id: "generic",
      game_source: null,
      game_confidence: 0,
      width: 2560,
      height: 1440,
      created_at: "2026-12-01T21:03:55.000Z",
      updated_at: "2026-12-01T21:05:10.000Z",
      status: "failed",
      // ffmpeg could not make its picture: Home shows the film icon instead.
      thumb_path: null,
    }),
    makeVod(VD, VOD_D_NAME, { created_at: "2026-11-29T20:11:30.000Z", updated_at: "2026-11-29T20:40:02.000Z" }),
  ];
}

/** VOD #1 done (mixed verdicts), VOD B interrupted, VOD C failed, VOD D done (nothing kept). */
function standardJobs(): MockJob[] {
  return [
    { status: vod1Job(), clips: clipsFor(J1, { 1: "kept", 2: "kept", 4: "kept", 8: "deleted" }) },
    {
      status: makeJob(JOB_IDS.b, VB, {
        status: "interrupted",
        stage: "see",
        created_at: "2026-12-04T07:40:05.000Z",
        started_at: "2026-12-04T07:40:05.000Z",
        finished_at: null,
        stages: stagesUpTo("see", "cancelled"),
      }),
      clips: [],
    },
    {
      status: makeJob(JOB_IDS.c, VC, {
        status: "failed",
        stage: "hear",
        error_code: "FFMPEG_FAILED",
        profile_id: "generic",
        created_at: "2026-12-01T21:04:00.000Z",
        started_at: "2026-12-01T21:04:00.000Z",
        finished_at: "2026-12-01T21:05:10.000Z",
        stages: stagesUpTo("hear", "failed"),
      }),
      clips: [],
    },
    {
      status: makeJob(JOB_IDS.d, VD, {
        status: "done",
        stage: null,
        created_at: "2026-11-29T20:11:33.000Z",
        started_at: "2026-11-29T20:11:33.000Z",
        finished_at: "2026-11-29T20:40:02.000Z",
        stages: stagesUpTo(null),
      }),
      clips: clipsFor(JOB_IDS.d).slice(0, 8),
    },
  ];
}

function base(name: string): Scenario {
  return {
    name,
    settings: { "setup.done": true },
    hardware: hardwareSam(),
    models: baseModels(),
    vods: standardVods(),
    jobs: standardJobs(),
    protocol: 1,
    jobPlan: "normal",
    exportPlan: "normal",
    downloadPlan: "normal",
    focusJob: J1,
  };
}

function runningJob(id: string, vodId: string, stage: string, stagePct: number, eta: number | null): MockJob {
  return {
    status: makeJob(id, vodId, {
      status: "running",
      stage,
      created_at: "2026-12-04T08:02:12.000Z",
      started_at: "2026-12-04T08:02:12.000Z",
      finished_at: null,
      stages: stagesUpTo(stage, "running"),
    }),
    clips: [],
    live: { stage, stage_pct: stagePct, overall_pct: overallPct(stage, stagePct), eta_s: eta },
    frozen: true,
  };
}

export function buildScenario(nameIn: string | null | undefined): Scenario {
  const name = (SCENARIOS as readonly string[]).includes(nameIn ?? "") ? (nameIn as ScenarioName) : "default";
  const s = base(name);
  const jobB = () => s.jobs.find((j) => j.status.id === JOB_IDS.b)!;
  switch (name) {
    case "default":
      break;
    case "first-run":
      s.settings = {};
      s.models = baseModels().map((m) => ({ ...m, done_bytes: 0, state: "missing" }));
      s.jobs = [];
      s.vods = [];
      break;
    case "downloading":
      s.settings = {};
      s.models = baseModels().map((m) =>
        m.name === "whisper"
          ? { ...m, done_bytes: Math.round(m.size_bytes * 0.42), state: "downloading" }
          : { ...m, done_bytes: 0, state: "missing" },
      );
      s.frozenModels = ["whisper"];
      s.jobs = [];
      s.vods = [];
      break;
    case "download-failed":
      s.settings = {};
      s.models = baseModels().map((m) => ({ ...m, done_bytes: 0, state: "missing" }));
      s.downloadPlan = "fail-once";
      s.jobs = [];
      s.vods = [];
      break;
    case "models-ready":
      s.settings = {};
      s.jobs = [];
      s.vods = [];
      break;
    case "below-min":
      s.settings = {};
      s.hardware = hardwareBelowMin();
      s.jobs = [];
      s.vods = [];
      break;
    case "no-gpu":
      s.settings = {};
      s.hardware = hardwareCloud();
      s.models = baseModels().map((m) =>
        m.name === "cuda" ? { ...m, done_bytes: 0, state: "missing", needed: false } : m,
      );
      s.jobs = [];
      s.vods = [];
      break;
    case "hw-error":
      s.settings = {};
      s.hardware = err("INTERNAL", "err.internal");
      s.jobs = [];
      s.vods = [];
      break;
    case "model-broken":
      s.models = baseModels().map((m) => (m.name === "whisper" ? { ...m, state: "broken" } : m));
      break;
    case "no-jobs":
      s.jobs = [];
      s.vods = [];
      break;
    case "still-recording":
      s.vodAddError = err("VOD_STILL_RECORDING", "err.vod_still_recording");
      break;
    case "unreadable":
      s.vodAddError = err("VOD_UNREADABLE", "err.vod_unreadable", { codec: "ProRes 4444" });
      break;
    case "no-audio":
      s.vodAddNoAudio = true;
      break;
    case "running":
      s.jobs = [runningJob(JOB_IDS.b, VB, "see", 42, 610), ...s.jobs.filter((j) => j.status.id !== JOB_IDS.b)];
      s.focusJob = JOB_IDS.b;
      break;
    case "queued": {
      const run = runningJob(JOB_IDS.b, VB, "words", 64, 290);
      const q: MockJob = {
        status: makeJob("j_93bd0e17c4a8", VD, {
          status: "queued",
          stage: null,
          created_at: "2026-12-04T08:15:40.000Z",
          started_at: null,
          finished_at: null,
          stages: [],
          queue_position: 1,
        }),
        clips: [],
      };
      s.jobs = [q, run, ...s.jobs.filter((j) => j.status.id !== JOB_IDS.b && j.status.id !== JOB_IDS.d)];
      s.focusJob = q.status.id;
      break;
    }
    case "gpu-busy": {
      // WORDS waits for video memory: job.paused repeats every 5 s until a job.progress ends it.
      const j = jobB();
      j.status = {
        ...j.status,
        status: "running",
        stage: "words",
        stages: stagesUpTo("words", "running"),
        finished_at: null,
      };
      j.live = { stage: "words", stage_pct: 0, overall_pct: overallPct("words", 0), eta_s: null };
      j.paused = { key: "err.gpu_busy", params: { need_gb: 4.6, free_gb: 1.2 } };
      s.focusJob = JOB_IDS.b;
      break;
    }
    case "job-failed":
      s.focusJob = JOB_IDS.c;
      break;
    case "interrupted":
      s.focusJob = JOB_IDS.b;
      break;
    case "cancelled": {
      const j = jobB();
      j.status = { ...j.status, status: "cancelled", finished_at: "2026-12-04T07:52:40.000Z" };
      s.focusJob = JOB_IDS.b;
      break;
    }
    case "zero-clips": {
      const j = jobB();
      j.status = {
        ...j.status,
        status: "done",
        stage: null,
        stages: stagesUpTo(null),
        finished_at: "2026-12-04T07:58:10.000Z",
      };
      j.clips = [];
      s.jobPlan = "zero";
      s.focusJob = JOB_IDS.b;
      break;
    }
    case "no-funny": {
      const j = s.jobs[0];
      j.clips = j.clips.filter((c) => c.kind === "skill").map((c, i) => ({ ...c, rank: i + 1 }));
      break;
    }
    case "all-deleted": {
      const j = s.jobs[0];
      j.clips = j.clips.map((c) => ({ ...c, status: "deleted", updated_by: "user" }));
      break;
    }
    case "preview-failed":
      s.previewError = err("FFMPEG_FAILED", "err.ffmpeg_failed");
      break;
    case "export-running":
      s.exportPlan = "freeze";
      break;
    case "export-qc":
      s.exportPlan = "qc-fail";
      break;
    case "export-failed":
      s.exportPlan = "disk-low";
      break;
    case "export-empty": {
      const j = s.jobs[0];
      j.clips = j.clips.map((c) => ({ ...c, status: "candidate", updated_by: "engine" }));
      break;
    }
    case "engine-exit":
      s.exitAfterHelloMs = 700;
      break;
    case "protocol-mismatch":
      s.protocol = 2;
      break;
  }
  return s;
}

export { DEFAULT_OUT_DIR };
