import { describe, expect, it } from "vitest";
import strings from "./strings.json";
import { CODE_KEYS } from "../i18n/i18n";
import { formatMessage, paramNames, stripIsolates } from "../i18n/message";

const EN = (strings as { en: Record<string, string> }).en;
const AR = (strings as { ar: Record<string, string> }).ar;

/** The engine's code → key table (engine/clipforge_engine/errors.py, docs/02 §7.1). */
const ENGINE_ERRORS: Record<string, string> = {
  VOD_STILL_RECORDING: "err.vod_still_recording",
  VOD_UNREADABLE: "err.vod_unreadable",
  GPU_BUSY: "err.gpu_busy",
  DISK_LOW: "err.disk_low",
  DRIVER_OLD: "err.driver_old",
  MODEL_MISSING: "err.model_missing",
  MODEL_DOWNLOAD: "err.model_download",
  ENGINE_RESTARTED: "err.engine_restarted",
  BAD_JSON: "err.protocol",
  BAD_REQUEST: "err.protocol",
  LINE_TOO_LONG: "err.protocol",
  PROTOCOL_MISMATCH: "err.protocol_mismatch",
  HELLO_REQUIRED: "err.protocol",
  UNKNOWN_COMMAND: "err.protocol",
  NOT_IMPLEMENTED: "err.not_implemented",
  BAD_ARGS: "err.bad_args",
  NOT_FOUND: "err.not_found",
  BUSY: "err.busy",
  VOD_MISSING: "err.vod_missing",
  PROFILE_INVALID: "err.profile_invalid",
  FFMPEG_MISSING: "err.ffmpeg_missing",
  FFMPEG_FAILED: "err.ffmpeg_failed",
  DB_MIGRATION_FAILED: "err.db_migration_failed",
  CANCELLED: "err.cancelled",
  INTERNAL: "err.internal",
  PLAN_INVALID: "err.plan_invalid",
  TIMELINE_TOO_LONG: "err.timeline_too_long",
  QC_FAILED: "err.qc_failed",
  INTERRUPTED: "editor.export.interrupted",
  ASSET_UNREADABLE: "err.asset_unreadable",
};
/** Keys the app itself raises (client timeouts, a stopped engine). */
const APP_ERRORS = ["err.timeout", "err.engine_stopped", "err.code"];

describe("strings.json", () => {
  it("has the same keys in English and Arabic", () => {
    expect(Object.keys(AR).sort()).toEqual(Object.keys(EN).sort());
  });

  it("has no empty text", () => {
    for (const [lang, table] of [
      ["en", EN],
      ["ar", AR],
    ] as const) {
      for (const [k, v] of Object.entries(table)) expect(v.trim(), `${lang} ${k}`).not.toBe("");
    }
  });

  it("uses every English parameter in the Arabic text too", () => {
    for (const k of Object.keys(EN)) {
      const missing = [...paramNames(EN[k])].filter((p) => !paramNames(AR[k]).has(p));
      expect(missing, k).toEqual([]);
    }
  });

  it("has every engine error key and the app's own error keys, in both languages", () => {
    for (const key of [...new Set(Object.values(ENGINE_ERRORS)), ...APP_ERRORS]) {
      expect(EN[key], key).toBeTruthy();
      expect(AR[key], key).toBeTruthy();
    }
  });

  it("maps every engine error code like the engine does", () => {
    expect(CODE_KEYS).toEqual(ENGINE_ERRORS);
  });

  it("names the product only in app.name", () => {
    const name = EN["app.name"];
    for (const [k, v] of [...Object.entries(EN), ...Object.entries(AR)]) {
      if (k !== "app.name") expect(v.includes(name), k).toBe(false);
    }
  });

  it("never uses a middle dot or an em dash (numbers sit next to –)", () => {
    for (const [k, v] of [...Object.entries(EN), ...Object.entries(AR)]) {
      expect(/[·—]/.test(v), k).toBe(false);
    }
  });

  it("renders every message in both languages without leftover braces", () => {
    const params: Record<string, unknown> = {
      n: 3, ok: 2, done: 1, total: 4, size: "1.62 GB", pct: "42 %", t: "1:05", a: "0:10", b: "0:25", len: "0:15",
      app_version: "0.1.0", app_protocol: 1, engine_version: "0.2.0", protocol: 1, code: "INTERNAL", codec: "HEVC", need_gb: 4.6,
      free_gb: 1.2, drive: "D:", what: "clip", path: "C:\\v.mp4", name: "x.zip", min: 8, height: 720, game: "Helldivers 2",
      length: "12:41", res: "1920×1080", fps: 60, h: 1, m: 5, time: "8:15 AM", cur: "0:01.00", cue: "Kill", lufs: "−14.0",
      tp: "−1.2", model: "whisper", file: "model.bin", arg: "path", id: "c_1", cmd: "vod.add",
      version: "0.1.43", host: "github.com",
    };
    for (const [lang, table] of [
      ["en", EN],
      ["ar", AR],
    ] as const) {
      for (const [k, v] of Object.entries(table)) {
        const out = stripIsolates(formatMessage(v, { app: table["app.name"], ...params }, lang));
        expect(/[{}]/.test(out), `${lang} ${k}: ${out}`).toBe(false);
      }
    }
  });

  it("covers every Arabic plural form where a plural is used", () => {
    for (const [k, v] of Object.entries(AR)) {
      if (!/,\s*plural\s*,/.test(v)) continue;
      // Arabic: zero / one / two / few / many / other, or =N branches with other.
      expect(/\bother\s*\{/.test(v), k).toBe(true);
    }
  });
});
