/**
 * An in-browser fake engine on the real VOD #1 replies. It answers every command in docs/02 §7 / §7.1
 * (plus job.list) and plays realistic event sequences on a fast timer. Used for screenshots
 * (`?mock=<scenario>`) and tests. Mock media is our own neutral art in public/mock/.
 *
 * Like the engine: one heavy lane (jobs + export batches, one at a time), job.paused repeating while
 * a stage waits for video memory, engine.heartbeat every 5 s (idle too), settings defaults with
 * is_default, uppercase labels.set verdicts, failed export files with path null + error, editor
 * projects (project.get / project.save) kept per job across a restart and removed with their recording,
 * project.save `backup` keeping the replaced row, and a request line over 1 MiB answered with
 * LINE_TOO_LONG (with the request's id when its head carries one) without being read.
 */
import {
  DATA_ROOT,
  DEFAULT_OUT_DIR,
  STAGE_SECONDS,
  clipsFor,
  fixture,
  makeVod,
  mockArtIndex,
  overallPct,
} from "./mockData";
import { buildScenario, type MockJob, type Scenario } from "./mockScenarios";
import { Listeners, type Transport } from "./transport";
import {
  APP_STAGES,
  type ClipRow,
  type Format,
  type JobListRow,
  type ModelRow,
  type StageRun,
  type VodAddReply,
  type VodRow,
  type WireError,
} from "./types";

export interface MockOptions {
  scenario?: string | null;
  /** Commands that never get a reply (loading states). */
  hang?: string[];
  /** Commands that always fail with err.internal (error states). */
  fail?: string[];
  /** Reply latency in ms (default 80). */
  latencyMs?: number;
  /** Event speed multiplier (default 1; higher is faster). */
  speed?: number;
}

export interface MockTransport extends Transport {
  kind: "mock";
  readonly scenario: Scenario;
  /** Lines the app sent (tests). */
  readonly sent: string[];
  /** Rows project.save with `backup: true` kept for a job, oldest first (the engine's project_backups; tests). */
  projectBackups(jobId: string): SavedBackup[];
  simulateDrop(paths: string[]): void;
  /** Stop every timer (tests). */
  dispose(): void;
}

class MockError extends Error {
  constructor(readonly wire: WireError) {
    super(wire.code);
  }
}

const fail = (code: string, key: string, params: Record<string, unknown> = {}): never => {
  throw new MockError({ code, key, params });
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const basename = (p: string) => p.split(/[\\/]/).pop() ?? p;
const nowIso = () => new Date().toISOString();
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const jsonBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

/** Most bytes of project + history JSON one project.save may hold (the engine's PROJECT_MAX_BYTES). */
export const MOCK_PROJECT_MAX_BYTES = 900_000;
/** Longest request line the engine reads, newline included (protocol.MAX_LINE_BYTES). */
export const MOCK_MAX_LINE_BYTES = 1 << 20;
/** The id at the head of a line too long to read (before its "args"), as the engine finds it. */
function idInHead(line: string): string | null {
  const head = line.slice(0, 256).split('"args"', 1)[0];
  return /"id"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/.exec(head)?.[1] ?? null;
}

/** A row of the engine's projects table (docs/05 §7.4). */
interface SavedProject {
  project: unknown;
  history: unknown | null;
  rev: number;
  updated_at: string;
}

/** A row of the engine's project_backups table: a saved project that a `backup` save replaced. */
export interface SavedBackup extends SavedProject {
  backed_up_at: string;
}

/** Defaults the engine returns for unset keys the app uses (is_default: true). */
const SETTING_DEFAULTS: Record<string, unknown> = {
  "ui.lang": "en",
  "export.out_dir": DEFAULT_OUT_DIR,
  "job.mode": "both",
  "job.formats": ["16x9", "9x16"],
  "job.caption_lang": "auto",
  "job.layout": "A",
  "setup.done": false,
};

/** A new recording the mock "Choose file" picks (1080p60 with its own mic track). */
export const MOCK_NEW_VOD_PATH = "C:\\Users\\Player\\Videos\\HELLDIVERS 2_05-12-2024_20-15-07-331.mp4";
export const MOCK_PICKED_FOLDER = "D:\\Clips\\Helldivers 2";

interface Batch {
  kind: "batch";
  id: string;
  files: { clip: ClipRow; format: Format }[];
  outDir: string;
  layout: string;
  done: number;
  ok: number;
  failed: number;
  token: number;
  state: "queued" | "running" | "ended";
}

interface JobRun extends MockJob {
  kind: "job";
  token?: number;
  plan?: Scenario["jobPlan"];
  pausedOnce?: boolean;
}

type LaneItem = JobRun | Batch;

const STAGE_MS: Record<string, number> = { ingest: 300, hear: 900, see: 1300, pick: 250, words: 1000, snap: 250, preview: 500 };
const FAKE_TOTAL_S = 640; // what the ETA counts down from (about 10 min)
const HEARTBEAT_MS = 5000;

export function createMockTransport(opts: MockOptions = {}): MockTransport {
  const scn = buildScenario(opts.scenario);
  const hang = new Set(opts.hang ?? []);
  const failing = new Set(opts.fail ?? []);
  const latency = opts.latencyMs ?? 80;
  const speed = opts.speed && opts.speed > 0 ? opts.speed : 1;

  const lines = new Listeners<[string]>();
  const exits = new Listeners<[{ code: number | null }]>();
  const starts = new Listeners<[]>();
  const drops = new Listeners<[string[]]>();
  const sent: string[] = [];

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  let alive = true;
  let greeted = false;
  let exitedOnce = false;
  let seq = 0;
  let token = 0;
  let downloadFailedOnce = false;

  const settings: Record<string, unknown> = clone(scn.settings);
  const models: ModelRow[] = clone(scn.models);
  const vods: VodRow[] = clone(scn.vods);
  const jobs: JobRun[] = clone(scn.jobs).map((j) => ({ ...j, kind: "job" as const }));
  const batches = new Map<string, Batch>();
  // job id → its saved editor project. Like the engine's DB, it outlives restartEngine.
  const projects = new Map<string, SavedProject>();
  const backups = new Map<string, SavedBackup[]>(); // job id → rows a backup save replaced
  const downloads = new Map<string, number>(); // model name → token of its running download
  const modelTimers = new Map<string, ReturnType<typeof setInterval>>();

  // Heavy lane: one job or batch at a time; the rest wait in order.
  const lane: LaneItem[] = [];
  let current: LaneItem | null = null;

  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, Math.max(0, ms));
    timers.add(t);
    return t;
  };
  const every = (ms: number, fn: () => void) => {
    const t = setInterval(fn, ms);
    intervals.add(t);
    return t;
  };
  const stopEvery = (t: ReturnType<typeof setInterval> | undefined) => {
    if (!t) return;
    clearInterval(t);
    intervals.delete(t);
  };
  const stopAll = () => {
    for (const t of timers) clearTimeout(t);
    for (const t of intervals) clearInterval(t);
    timers.clear();
    intervals.clear();
    modelTimers.clear();
  };

  const out = (obj: unknown) => {
    if (!alive) return;
    lines.emit(JSON.stringify(obj));
  };
  const event = (name: string, data: unknown) => out({ v: 1, event: name, data });

  // --- lookups ------------------------------------------------------------------
  const findJob = (id: unknown): JobRun => {
    const j = jobs.find((x) => x.status.id === id);
    if (!j) fail("NOT_FOUND", "err.not_found", { what: "job", id });
    return j!;
  };
  const findClip = (id: unknown): ClipRow => {
    for (const j of jobs) {
      const c = j.clips.find((x) => x.id === id);
      if (c) return c;
    }
    return fail("NOT_FOUND", "err.not_found", { what: "clip", id });
  };
  const vodById = (id: string) => vods.find((v) => v.id === id);
  const queuePos = (item: LaneItem) => {
    const i = lane.indexOf(item);
    return i < 0 ? 0 : i + 1;
  };
  const setStage = (j: JobRun, stage: string, status: StageRun["status"], dur: number | null) => {
    const row = j.status.stages.find((s) => s.stage === stage);
    if (row) {
      row.status = status;
      row.duration_s = dur;
    } else j.status.stages.push({ stage, status, duration_s: dur });
  };

  // --- heavy lane ---------------------------------------------------------------
  const enqueue = (item: LaneItem) => {
    lane.push(item);
    later(0, pump);
  };
  const pump = () => {
    if (current) return;
    const next = lane.shift();
    if (!next) return;
    current = next;
    if (next.kind === "job") runJob(next);
    else runBatch(next);
  };
  const release = (item: LaneItem) => {
    if (current === item) current = null;
    later(0, pump);
  };

  // --- jobs -----------------------------------------------------------------------
  const runJob = (j: JobRun) => {
    const my = ++token;
    j.token = my;
    j.frozen = false;
    j.status.status = "running";
    j.status.started_at ??= nowIso();
    j.status.finished_at = null;
    j.status.error_code = null;
    const plan = j.plan ?? scn.jobPlan;
    const order = [...APP_STAGES];
    let i = order.findIndex((s) => !j.status.stages.some((r) => r.stage === s && r.status === "done"));
    if (i < 0) i = order.length;
    let pct = 0;
    let found = 0;
    let pauses = 0;
    const tickMs = 110;
    const tick = () => {
      if (j.token !== my || j.status.status !== "running") return;
      if (i >= order.length) return finishJob(j, plan);
      const stage = order[i];
      j.status.stage = stage;
      if (pct === 0) setStage(j, stage, "running", null);
      if (plan === "fail-hear" && stage === "hear" && pct >= 35) {
        return failJob(j, stage, { code: "FFMPEG_FAILED", key: "err.ffmpeg_failed", params: { step: "decode_audio" } });
      }
      if (plan === "pause-words" && stage === "words" && !j.pausedOnce) {
        // Waits for video memory: job.paused twice, then the stage goes on (job.progress ends the pause).
        if (pauses < 2) {
          pauses += 1;
          event("job.paused", { job_id: j.status.id, stage, key: "err.gpu_busy", params: { need_gb: 4.6, free_gb: 1.2 } });
          later(2500 / speed, tick);
          return;
        }
        j.pausedOnce = true;
      }
      pct = Math.min(100, pct + (100 * tickMs * speed) / STAGE_MS[stage]);
      const overall = overallPct(stage, pct);
      event("job.progress", {
        job_id: j.status.id,
        stage,
        stage_pct: Math.round(pct * 10) / 10,
        overall_pct: overall,
        eta_s: overall > 1 ? Math.round((FAKE_TOTAL_S * (100 - overall)) / 100) : null,
      });
      if ((stage === "hear" || stage === "see") && Math.random() < 0.5) {
        found += 1;
        event("job.candidates", { job_id: j.status.id, count: found });
      }
      if (pct >= 100) {
        const dur = STAGE_SECONDS[stage];
        setStage(j, stage, "done", dur);
        event("job.stage_done", { job_id: j.status.id, stage, duration_s: dur });
        i += 1;
        pct = 0;
      }
      later(tickMs, tick);
    };
    later(tickMs, tick);
  };

  const finishJob = (j: JobRun, plan: Scenario["jobPlan"]) => {
    j.status.status = "done";
    j.status.stage = null;
    j.status.finished_at = nowIso();
    j.clips = plan === "zero" ? [] : clipsFor(j.status.id);
    const v = vodById(j.status.vod_id);
    if (v) v.status = "ready";
    event("job.done", { job_id: j.status.id, clips: j.clips.length });
    release(j);
  };

  const failJob = (j: JobRun, stage: string | null, e: WireError) => {
    const cancelled = e.code === "CANCELLED";
    if (stage) setStage(j, stage, cancelled ? "cancelled" : "failed", null);
    j.status.status = cancelled ? "cancelled" : "failed";
    j.status.error_code = cancelled ? null : e.code;
    j.status.finished_at = nowIso();
    j.token = -1;
    event("job.failed", { job_id: j.status.id, stage, ...e });
    release(j);
  };

  // --- models ---------------------------------------------------------------------
  const runDownload = (m: ModelRow) => {
    const my = ++token;
    downloads.set(m.name, my);
    m.state = "downloading";
    const totalMs = m.name === "whisper" ? 2600 : 1500;
    const tickMs = 120;
    const failHere = scn.downloadPlan === "fail-once" && m.name === "whisper" && !downloadFailedOnce;
    const tick = () => {
      if (downloads.get(m.name) !== my || m.state !== "downloading") return;
      m.done_bytes = Math.min(m.size_bytes, m.done_bytes + Math.round((m.size_bytes * tickMs * speed) / totalMs));
      const frac = m.done_bytes / m.size_bytes;
      if (failHere && frac >= 0.37) {
        downloadFailedOnce = true;
        m.state = "partial";
        downloads.delete(m.name);
        event("models.failed", {
          name: m.name,
          code: "MODEL_DOWNLOAD",
          key: "err.model_download",
          params: { model: m.name, file: "model.bin" },
        });
        return;
      }
      event("models.progress", {
        name: m.name,
        done_bytes: m.done_bytes,
        total_bytes: m.size_bytes,
        pct: Math.round(frac * 1000) / 10,
      });
      if (m.done_bytes >= m.size_bytes) {
        m.state = "ready";
        downloads.delete(m.name);
        event("models.done", { name: m.name });
        return;
      }
      later(tickMs, tick);
    };
    later(tickMs, tick);
  };

  // --- export ---------------------------------------------------------------------
  const fileName = (c: ClipRow, fmt: Format, outDir: string) => {
    const t = Math.floor(c.in_s);
    const kind = c.kind === "funny" ? "Funny" : "Skill";
    const mmss = `${Math.floor(t / 60)}m${String(t % 60).padStart(2, "0")}s`;
    return `${outDir}\\Helldivers2_${kind}_${String(c.rank ?? 0).padStart(2, "0")}_${mmss}_${fmt}.mp4`;
  };

  // Like the engine (docs/02 §7): one export.progress as each file starts, no percent inside a file.
  const progress = (b: Batch) => {
    const f = b.files[Math.min(b.done, b.files.length - 1)];
    event("export.progress", {
      batch_id: b.id,
      clip_id: f.clip.id,
      format: f.format,
      files_done: b.done,
      files_total: b.files.length,
      overall_pct: Math.round((b.done / b.files.length) * 1000) / 10,
    });
  };

  const runBatch = (b: Batch) => {
    const my = ++token;
    b.token = my;
    b.state = "running";
    const perFileMs = 650;
    const tickMs = 100;
    let filePct = 0;
    const total = b.files.length;
    const tick = () => {
      if (b.token !== my) return;
      if (b.done >= total) {
        b.state = "ended";
        for (const { clip } of b.files) if (clip.status === "kept") clip.status = "exported";
        event("export.done", { batch_id: b.id, out_dir: b.outDir, files_ok: b.ok, files_failed: b.failed });
        release(b);
        return;
      }
      if (filePct === 0) progress(b);
      if (scn.exportPlan === "freeze" && b.done === 2 && filePct >= 40) {
        // Stays on this file (stable screenshots); its start event repeats.
        const id = every(400, () => (b.token === my ? progress(b) : stopEvery(id)));
        return;
      }
      filePct = Math.min(100, filePct + (100 * tickMs * speed) / perFileMs);
      if (filePct >= 100) {
        const f = b.files[b.done];
        const qcFail = scn.exportPlan === "qc-fail" && b.done === 1;
        const encodeFail = scn.exportPlan === "qc-fail" && b.done === 2;
        const vod = vodById(jobs.find((j) => j.status.id === f.clip.job_id)?.status.vod_id ?? "");
        const lufs = qcFail ? -11.6 : -14 + ((b.done * 7) % 5) / 10;
        const tp = qcFail ? -0.4 : -1.9 + ((b.done * 3) % 3) / 10;
        if (encodeFail) {
          event("export.file", {
            batch_id: b.id,
            clip_id: f.clip.id,
            format: f.format,
            path: null,
            lufs: null,
            true_peak_db: null,
            qc_pass: false,
            captions: "none",
            error: { code: "FFMPEG_FAILED", key: "err.ffmpeg_failed", params: { step: "encoder" } },
          });
        } else {
          event("export.file", {
            batch_id: b.id,
            clip_id: f.clip.id,
            format: f.format,
            path: fileName(f.clip, f.format, b.outDir),
            lufs: Math.round(lufs * 10) / 10,
            true_peak_db: Math.round(tp * 10) / 10,
            qc_pass: !qcFail,
            target_lufs: -14,
            tp_max_db: -1,
            captions: vod?.mic_track == null ? "srt" : "burned",
          });
        }
        if (qcFail || encodeFail) b.failed += 1;
        else b.ok += 1;
        b.done += 1;
        filePct = 0;
        if (scn.exportPlan === "disk-low" && b.done === 2) {
          b.token = -1;
          b.state = "ended";
          event("export.failed", { batch_id: b.id, code: "DISK_LOW", key: "err.disk_low", params: { need_gb: 3.2, drive: "C:" } });
          release(b);
          return;
        }
      }
      later(tickMs, tick);
    };
    later(tickMs, tick);
  };

  // --- commands -------------------------------------------------------------------
  const vodAddReply = (v: VodRow, existing: boolean): VodAddReply => {
    const warnings: string[] = [];
    if (!v.tracks.length) warnings.push("warn.no_audio");
    else if (v.mic_track == null) warnings.push("warn.no_mic_track");
    if ((v.height ?? 0) > 0 && (v.height ?? 0) < 1080) warnings.push("warn.low_res_916");
    return {
      vod_id: v.id,
      probe: {
        duration_s: v.duration_s,
        fps: v.fps_num && v.fps_den ? [v.fps_num, v.fps_den] : null,
        is_16x9: true,
        hdr: false,
        chapters: [],
        width: v.width ?? 0,
        height: v.height ?? 0,
        vcodec: v.vcodec,
        is_vfr: !!v.is_vfr,
        keyframe_gap_s: v.keyframe_gap_s,
        size_bytes: v.size_bytes,
      },
      game: { id: v.game_id, source: v.game_source, confidence: v.game_confidence },
      tracks: v.tracks.map((t) => ({
        index: t.index,
        role: t.role,
        lufs: t.lufs,
        speech_share: null,
        duplicate_of: t.duplicate_of ?? null,
      })),
      mic_track: v.mic_track,
      warnings,
      existing,
      thumb_path: v.thumb_path ?? null,
    };
  };

  const handlers: Record<string, (a: Record<string, unknown>) => unknown> = {
    hello: () => {
      greeted = true;
      afterHello();
      return { engine_version: fixture.hello.engine_version, protocol: scn.protocol, pid: fixture.hello.pid };
    },
    shutdown: () => ({ stopping: true }),
    "system.hardware": () => {
      if ("code" in scn.hardware) throw new MockError(scn.hardware);
      return clone(scn.hardware);
    },
    "models.status": () => ({
      models: clone(models),
      ready: models.filter((m) => m.needed).every((m) => m.state === "ready"),
    }),
    "models.download": (a) => {
      const m = models.find((x) => x.name === a.name);
      if (!m) return fail("NOT_FOUND", "err.not_found", { what: "model", id: a.name });
      stopEvery(modelTimers.get(m.name));
      modelTimers.delete(m.name);
      if (!downloads.has(m.name)) {
        if (m.state === "ready" || m.state === "broken") m.done_bytes = 0; // Repair = download again
        runDownload(m);
      }
      return { name: m.name, state: "downloading" };
    },
    "models.cancel": (a) => {
      const m = models.find((x) => x.name === a.name);
      if (!m) return fail("NOT_FOUND", "err.not_found", { what: "model", id: a.name });
      const t = modelTimers.get(m.name);
      if (m.state !== "downloading" && !t) return { name: m.name, state: m.state };
      downloads.delete(m.name);
      stopEvery(t);
      modelTimers.delete(m.name);
      later(250, () => {
        m.state = "partial"; // the partial file is kept: the next download resumes
        event("models.failed", { name: m.name, code: "CANCELLED", key: "err.cancelled", params: {} });
      });
      return { name: m.name, state: "cancelling" };
    },
    "vod.add": (a) => {
      const path = a.path;
      if (typeof path !== "string" || !/^([A-Za-z]:\\|\/)/.test(path)) return fail("BAD_ARGS", "err.bad_args", { arg: "path" });
      if (scn.vodAddError) throw new MockError(scn.vodAddError);
      let vod = vods.find((v) => v.path === path);
      const existing = !!vod;
      if (!vod) {
        const name = basename(path);
        const isHd2 = /hell\s*divers\s*(2|ii)/i.test(name);
        vod = makeVod(`v_${(0x5d1e0000 + vods.length * 7919).toString(16)}a1b2`, name, {
          path,
          game_id: isHd2 ? "helldivers2" : "generic",
          game_source: isHd2 ? "filename" : null,
          game_confidence: isHd2 ? 1 : 0,
          status: "new",
          created_at: nowIso(),
          updated_at: nowIso(),
        });
        if (scn.vodAddNoAudio) {
          vod.tracks = [];
          vod.mic_track = null;
        }
        vods.unshift(vod);
      }
      return vodAddReply(vod, existing);
    },
    "vod.list": () => ({ vods: clone(vods) }),
    "vod.remove": (a) => {
      const v = vods.find((x) => x.id === a.vod_id);
      if (!v) return fail("NOT_FOUND", "err.not_found", { what: "vod", id: a.vod_id });
      if (jobs.some((j) => j.status.vod_id === v.id && (j.status.status === "running" || j.status.status === "queued"))) {
        return fail("BUSY", "err.busy", { vod_id: v.id });
      }
      vods.splice(vods.indexOf(v), 1);
      for (let i = jobs.length - 1; i >= 0; i--) {
        if (jobs[i].status.vod_id !== v.id) continue;
        projects.delete(jobs[i].status.id); // the engine's rows cascade: vods → jobs → projects (+ backups)
        backups.delete(jobs[i].status.id);
        jobs.splice(i, 1);
      }
      return { vod_id: v.id, removed: true };
    },
    "job.start": (a) => {
      const vod = vods.find((v) => v.id === a.vod_id);
      if (!vod) return fail("NOT_FOUND", "err.not_found", { what: "vod", id: a.vod_id });
      const mode = a.mode ?? "both";
      if (!["skill", "funny", "both"].includes(String(mode))) return fail("BAD_ARGS", "err.bad_args", { arg: "mode" });
      const formats = (a.formats ?? ["16x9", "9x16"]) as string[];
      if (!Array.isArray(formats) || !formats.length || formats.some((f) => f !== "16x9" && f !== "9x16")) {
        return fail("BAD_ARGS", "err.bad_args", { arg: "formats" });
      }
      const capLang = a.caption_lang ?? "auto";
      if (!["auto", "en", "ar"].includes(String(capLang))) return fail("BAD_ARGS", "err.bad_args", { arg: "caption_lang" });
      const id = `j_${(++seq).toString(16).padStart(4, "0")}${Date.now().toString(16).slice(-8)}`;
      const job: JobRun = {
        kind: "job",
        status: {
          ...clone(fixture.job),
          id,
          vod_id: vod.id,
          mode: mode as "both",
          caption_lang: capLang as "auto",
          profile_id: vod.game_id === "helldivers2" ? "helldivers2" : "generic",
          tier: "T1",
          status: "queued",
          stage: null,
          error_code: null,
          created_at: nowIso(),
          started_at: null,
          finished_at: null,
          options_json: "{}",
          formats: formats as Format[],
          stages: [],
          queue_position: 0,
        },
        clips: [],
      };
      jobs.unshift(job);
      vod.status = "processing";
      const pos = current ? lane.length + 1 : 0;
      enqueue(job);
      return { job_id: id, queue_position: pos };
    },
    "job.cancel": (a) => {
      const j = findJob(a.job_id);
      if (j.status.status === "queued") {
        const i = lane.indexOf(j);
        if (i >= 0) lane.splice(i, 1);
        j.status.status = "cancelled";
        j.status.finished_at = nowIso();
        return { job_id: j.status.id, status: "cancelled" };
      }
      if (j.status.status === "running" || j.status.status === "paused") {
        const stage = j.status.stage;
        j.token = -1;
        later(300, () => failJob(j, stage, { code: "CANCELLED", key: "err.cancelled", params: {} }));
        return { job_id: j.status.id, status: "cancelling" };
      }
      return fail("NOT_FOUND", "err.not_found", { what: "running job", id: a.job_id });
    },
    "job.resume": (a) => {
      const j = findJob(a.job_id);
      if (!["interrupted", "failed", "cancelled", "paused"].includes(j.status.status)) {
        return fail("BAD_ARGS", "err.bad_args", { arg: "job_id", status: j.status.status });
      }
      j.status.status = "queued";
      j.status.error_code = null;
      j.status.finished_at = null;
      j.paused = undefined;
      j.plan = "normal";
      j.status.stages = j.status.stages.filter((s) => s.status === "done");
      const pos = current ? lane.length + 1 : 0;
      enqueue(j);
      return { job_id: j.status.id, queue_position: pos };
    },
    "job.status": (a) => {
      const j = findJob(a.job_id);
      return { ...clone(j.status), queue_position: queuePos(j) };
    },
    "job.list": (a) => {
      const limit = typeof a.limit === "number" ? a.limit : 20;
      const rows: JobListRow[] = [...jobs]
        .sort((x, y) => y.status.created_at.localeCompare(x.status.created_at))
        .slice(0, limit)
        .map((j) => {
          const v = vodById(j.status.vod_id);
          return {
            job_id: j.status.id,
            vod_id: j.status.vod_id,
            vod_name: v ? basename(v.path) : "",
            vod_path: v?.path ?? "",
            status: j.status.status,
            stage: j.status.stage,
            mode: j.status.mode,
            formats: j.status.formats,
            created_at: j.status.created_at,
            finished_at: j.status.finished_at,
            error_code: j.status.error_code,
            clips: j.clips.length,
            kept: j.clips.filter((c) => c.status === "kept" || c.status === "exported").length,
            deleted: j.clips.filter((c) => c.status === "deleted").length,
          };
        });
      return { jobs: rows };
    },
    "clips.list": (a) => {
      const j = findJob(a.job_id);
      return { clips: clone(j.clips).sort((x, y) => (x.rank ?? 99) - (y.rank ?? 99)) };
    },
    "clip.preview": (a) => {
      const c = findClip(a.clip_id);
      if (scn.previewError) throw new MockError(scn.previewError);
      const t0 = c.proxy_t0_s ?? Math.max(0, c.in_s - 10);
      const dir = (c.thumb_path ?? `${DATA_ROOT}\\cache\\previews\\${c.id}\\thumb.jpg`).replace(/\\thumb\.jpg$/, "");
      return {
        clip_id: c.id,
        proxy_path: c.proxy_path ?? `${dir}\\proxy.mp4`,
        proxy_t0_s: t0,
        proxy_duration_s: Math.round((c.out_s + 10 - t0) * 1000) / 1000,
        thumb_path: c.thumb_path ?? `${dir}\\thumb.jpg`,
        wave_path: `${dir}\\wave.json`,
      };
    },
    // The fake engine's proxies are made at once: nothing to stop.
    "clip.preview.cancel": (a) => {
      findClip(a.clip_id);
      return { clip_id: a.clip_id, cancelled: 0 };
    },
    "labels.set": (a) => {
      const c = findClip(a.clip_id);
      if (a.verdict !== "KEEP" && a.verdict !== "DELETE" && a.verdict !== "NONE") return fail("BAD_ARGS", "err.bad_args", { arg: "verdict" });
      // NONE = un-keep: a candidate again, no label (docs/02 §7.1).
      c.status = a.verdict === "KEEP" ? "kept" : a.verdict === "DELETE" ? "deleted" : "candidate";
      c.updated_by = "user";
      c.updated_at = nowIso();
      return { clip_id: c.id, verdict: a.verdict };
    },
    "project.get": (a) => {
      if (typeof a.job_id !== "string") return fail("BAD_ARGS", "err.bad_args", { arg: "job_id" });
      findJob(a.job_id);
      const saved = projects.get(a.job_id);
      return saved ? clone(saved) : { project: null, rev: 0, history: null, updated_at: null };
    },
    "project.save": (a) => {
      // The engine's order: argument types, then the project checks and size, then the job.
      const { job_id: jobId, project: p, history: h = null, backup = null } = a;
      if (typeof jobId !== "string") return fail("BAD_ARGS", "err.bad_args", { arg: "job_id" });
      if (!isObject(p)) return fail("BAD_ARGS", "err.bad_args", { arg: "project" });
      if (h !== null && !isObject(h)) return fail("BAD_ARGS", "err.bad_args", { arg: "history" });
      if (backup !== null && typeof backup !== "boolean") return fail("BAD_ARGS", "err.bad_args", { arg: "backup" });
      if (p.v !== 1 || p.jobId !== jobId || !Array.isArray(p.tracks) || !Array.isArray(p.items)) {
        return fail("BAD_ARGS", "err.bad_args", { arg: "project" });
      }
      const size = jsonBytes(p);
      if (size > MOCK_PROJECT_MAX_BYTES) return fail("BAD_ARGS", "err.bad_args", { arg: "project" });
      if (h !== null && size + jsonBytes(h) > MOCK_PROJECT_MAX_BYTES) return fail("BAD_ARGS", "err.bad_args", { arg: "history" });
      findJob(jobId);
      // Stored as a copy: nothing the app holds can change the saved state.
      const old = projects.get(jobId);
      if (backup === true && old) backups.set(jobId, [...(backups.get(jobId) ?? []), { ...clone(old), backed_up_at: nowIso() }]);
      const rev = (old?.rev ?? 0) + 1;
      const row: SavedProject = { project: clone(p), history: clone(h), rev, updated_at: nowIso() };
      projects.set(jobId, row);
      return { rev, updated_at: row.updated_at };
    },
    "export.start": (a) => {
      const ids = a.clip_ids;
      if (!Array.isArray(ids) || !ids.length) return fail("BAD_ARGS", "err.bad_args", { arg: "clip_ids" });
      const formats = a.formats as Format[];
      if (!Array.isArray(formats) || !formats.length || formats.some((f) => f !== "16x9" && f !== "9x16")) {
        return fail("BAD_ARGS", "err.bad_args", { arg: "formats" });
      }
      if (a.layout !== "A" && a.layout !== "C") return fail("BAD_ARGS", "err.bad_args", { arg: "layout" });
      if (typeof a.out_dir !== "string" || !a.out_dir) return fail("BAD_ARGS", "err.bad_args", { arg: "out_dir" });
      const clips = ids.map((id) => findClip(id));
      const files: Batch["files"] = [];
      for (const clip of clips) for (const format of formats) files.push({ clip, format });
      const b: Batch = {
        kind: "batch",
        id: `b_${(++seq).toString(16).padStart(4, "0")}e1c7`,
        files,
        outDir: a.out_dir,
        layout: String(a.layout),
        done: 0,
        ok: 0,
        failed: 0,
        token: 0,
        state: "queued",
      };
      batches.set(b.id, b);
      const pos = current ? lane.length + 1 : 0;
      enqueue(b);
      return { batch_id: b.id, queue_position: pos };
    },
    "export.cancel": (a) => {
      const b = batches.get(String(a.batch_id));
      if (!b) return fail("NOT_FOUND", "err.not_found", { what: "batch", id: a.batch_id });
      if (b.state === "ended") return { batch_id: b.id, status: "cancelled" };
      const wasQueued = b.state === "queued";
      const i = lane.indexOf(b);
      if (i >= 0) lane.splice(i, 1);
      b.token = -1;
      b.state = "ended";
      later(wasQueued ? 0 : 300, () => {
        event("export.failed", { batch_id: b.id, code: "CANCELLED", key: "err.cancelled", params: {} });
        release(b);
      });
      return { batch_id: b.id, status: wasQueued ? "cancelled" : "cancelling" };
    },
    "settings.get": (a) => {
      const key = String(a.key ?? "");
      if (key in settings) return { key, value: settings[key], is_default: false };
      if (key in SETTING_DEFAULTS) return { key, value: clone(SETTING_DEFAULTS[key]), is_default: true };
      return { key, value: null, is_default: true };
    },
    "settings.set": (a) => {
      const key = a.key;
      if (typeof key !== "string" || !/^[a-z0-9_.]{1,64}$/.test(key)) return fail("BAD_ARGS", "err.bad_args", { arg: "key" });
      settings[key] = a.value;
      return { key, value: a.value };
    },
    "logs.export": () => ({ zip_path: `${DATA_ROOT}\\exports\\logs-20261204-0912.zip` }),
  };

  const afterHello = () => {
    // The scenario's running job holds the heavy lane; queued jobs wait behind it.
    current = null;
    lane.length = 0;
    for (const j of [...jobs].sort((x, y) => x.status.created_at.localeCompare(y.status.created_at))) {
      if (j.status.status === "running") current = j;
      else if (j.status.status === "queued") lane.push(j);
    }
    const run = current as JobRun | null;
    if (run?.live) {
      const live = run.live;
      if (run.paused) {
        // Waiting for video memory: one progress line (for the bar), then job.paused every 5 s.
        const paused = run.paused;
        const send = () => event("job.paused", { job_id: run.status.id, stage: live.stage, ...paused });
        later(30, () => event("job.progress", { job_id: run.status.id, ...live }));
        later(60, send);
        every(HEARTBEAT_MS / speed, send);
      } else if (run.frozen) {
        // A frozen job repeats its numbers (job.status carries no percentages).
        later(30, () => event("job.progress", { job_id: run.status.id, ...live }));
        every(400, () => event("job.progress", { job_id: run.status.id, ...live }));
      }
    } else if (run) {
      runJob(run);
    } else {
      later(0, pump);
    }
    // A download already under way: slow and steady (0.3 % of the file a second, about 4.8 MB/s for
    // whisper), so the screen shows a measured speed and time left while the bar barely moves.
    for (const name of scn.frozenModels ?? []) {
      const m = models.find((x) => x.name === name);
      if (!m) continue;
      const send = () =>
        event("models.progress", {
          name: m.name,
          done_bytes: m.done_bytes,
          total_bytes: m.size_bytes,
          pct: Math.round((m.done_bytes / m.size_bytes) * 1000) / 10,
        });
      const step = () => {
        m.done_bytes = Math.min(m.size_bytes - 1, m.done_bytes + Math.round(m.size_bytes * 0.0012 * speed));
        send();
      };
      later(30, send);
      modelTimers.set(name, every(400, step));
    }
    every(HEARTBEAT_MS, () => {
      const item = current;
      event("engine.heartbeat", {
        job_id: item?.kind === "job" ? item.status.id : null,
        batch_id: item?.kind === "batch" ? item.id : null,
        stage: item?.kind === "job" ? item.status.stage : item?.kind === "batch" ? "export" : null,
        downloads: [...downloads.keys(), ...modelTimers.keys()],
      });
    });
    if (scn.exitAfterHelloMs && !exitedOnce) {
      exitedOnce = true;
      later(scn.exitAfterHelloMs, () => {
        stopAll();
        alive = false;
        greeted = false;
        exits.emit({ code: 1 });
      });
    }
  };

  const latencyFor = (cmd: string) => {
    if (cmd === "vod.add") return 900 / speed;
    if (cmd === "logs.export") return 700 / speed;
    if (cmd === "clip.preview") return 350 / speed;
    if (cmd === "system.hardware") return 400 / speed;
    return latency;
  };

  const transport: MockTransport = {
    kind: "mock",
    scenario: scn,
    sent,
    projectBackups: (jobId: string) => clone(backups.get(jobId) ?? []),
    async send(line: string) {
      sent.push(line);
      if (!alive) throw new Error("engine not running");
      if (line.length * 3 + 1 > MOCK_MAX_LINE_BYTES && new TextEncoder().encode(line).length + 1 > MOCK_MAX_LINE_BYTES) {
        // Like the engine: the line is skipped unread and answered from its head.
        const error = { code: "LINE_TOO_LONG", key: "err.protocol", params: { max_bytes: MOCK_MAX_LINE_BYTES } };
        later(latency, () => out({ v: 1, id: idInHead(line), ok: false, error }));
        return;
      }
      let msg: { v?: unknown; id?: unknown; cmd?: unknown; args?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        later(latency, () => out({ v: 1, id: null, ok: false, error: { code: "BAD_JSON", key: "err.protocol", params: {} } }));
        return;
      }
      const id = typeof msg.id === "string" ? msg.id : null;
      const cmd = typeof msg.cmd === "string" ? msg.cmd : "";
      if (hang.has(cmd)) return;
      later(cmd === "hello" ? latency : latencyFor(cmd), () => {
        if (!alive) return;
        if (msg.v !== 1) {
          out({ v: 1, id, ok: false, error: { code: "PROTOCOL_MISMATCH", key: "err.protocol_mismatch", params: { engine: 1, got: msg.v } } });
          return;
        }
        if (cmd !== "hello" && !greeted) {
          out({ v: 1, id, ok: false, error: { code: "HELLO_REQUIRED", key: "err.protocol", params: {} } });
          return;
        }
        if (failing.has(cmd)) {
          out({ v: 1, id, ok: false, error: { code: "INTERNAL", key: "err.internal", params: {} } });
          return;
        }
        const h = handlers[cmd];
        if (!h) {
          out({ v: 1, id, ok: false, error: { code: "UNKNOWN_COMMAND", key: "err.protocol", params: { cmd } } });
          return;
        }
        try {
          const data = h((msg.args && typeof msg.args === "object" ? msg.args : {}) as Record<string, unknown>);
          out({ v: 1, id, ok: true, data: data ?? {} });
        } catch (e) {
          const wire = e instanceof MockError ? e.wire : { code: "INTERNAL", key: "err.internal", params: {} };
          if (!(e instanceof MockError)) console.error("[mock] handler failed", e);
          out({ v: 1, id, ok: false, error: wire });
        }
      });
    },
    onLine: (cb) => lines.add(cb),
    onExit: (cb) => exits.add(cb),
    onStarted: (cb) => starts.add(cb),
    async restartEngine() {
      stopAll(); // the old process and its timers are gone
      alive = false;
      later(500 / speed, () => {
        alive = true;
        greeted = false;
        // Like the engine: a job that was running when the process died is now interrupted.
        for (const j of jobs) {
          if (j.status.status === "running") {
            j.status.status = "interrupted";
            j.token = -1;
            j.frozen = false;
            if (j.status.stage) setStage(j, j.status.stage, "cancelled", null);
          }
        }
        for (const b of batches.values()) if (b.state !== "ended") b.state = "ended";
        current = null;
        lane.length = 0;
        starts.emit();
      });
    },
    mediaUrl(absPath: string) {
      const base = import.meta.env?.BASE_URL ?? "/";
      // A recording's picture (cache\<hex>\poster.jpg): the same neutral art, picked by its fingerprint.
      const poster = /cache[\\/]([0-9a-f]+)[\\/]poster\.jpg$/i.exec(absPath);
      if (poster) return `${base}mock/thumb-${mockArtIndex(poster[1])}.svg`;
      const m = /(c_[0-9a-f]+)[\\/][^\\/]+$/i.exec(absPath);
      let art = 1;
      if (m) {
        for (const j of jobs) {
          const c = j.clips.find((x) => x.id === m[1]);
          if (c) {
            art = (((c.rank ?? 1) - 1) % 10) + 1;
            break;
          }
        }
      }
      return `${base}mock/thumb-${art}.svg`;
    },
    async pickVideo() {
      await new Promise((r) => later(200, () => r(null)));
      return MOCK_NEW_VOD_PATH;
    },
    async pickFolder() {
      await new Promise((r) => later(200, () => r(null)));
      return MOCK_PICKED_FOLDER;
    },
    async showInFolder(absPath: string) {
      console.info("[mock] show in folder", absPath);
    },
    async logsFolder() {
      return `${DATA_ROOT}\\logs`;
    },
    onFileDrop: (cb) => drops.add(cb),
    simulateDrop(paths: string[]) {
      drops.emit(paths);
    },
    dispose() {
      stopAll();
      alive = false;
    },
  };
  return transport;
}
