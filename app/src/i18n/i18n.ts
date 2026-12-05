/**
 * UI text lookup. ALL text lives in src/content/strings.json (EN + AR); the engine only sends
 * message keys + params (docs/02 §7). `{app}` is the product name from `app.name`.
 */
import strings from "../content/strings.json";
import type { Lang, Msg } from "./format";
import { formatMessage, type MessageParams } from "./message";

export type { Lang, Msg };

type Table = Record<string, string>;
export const STRINGS = strings as unknown as Record<Lang, Table>;

export function hasKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(STRINGS.en, key);
}

export function translate(lang: Lang, key: string, params?: MessageParams): string {
  const table = STRINGS[lang] ?? STRINGS.en;
  let msg = table[key];
  if (msg === undefined) {
    msg = STRINGS.en[key];
    if (msg === undefined) {
      console.warn(`strings.json: missing key ${key}`);
      return "";
    }
  }
  return formatMessage(msg, { app: table["app.name"], ...params }, lang);
}

/** Text of a message descriptor, or a ready-made string. */
export function textOf(lang: Lang, m: Msg | string): string {
  return typeof m === "string" ? m : translate(lang, m.key, m.params);
}

/** An engine error ({code, key, params}) → its message; unknown keys fall back to err.internal. */
export function errMsg(e: { key?: string; params?: MessageParams } | null | undefined): Msg {
  const key = e?.key && hasKey(e.key) && e.key.startsWith("err.") ? e.key : "err.internal";
  return { key, params: e?.params ?? {} };
}

/** job.status carries only `error_code`: the same code → key map as the engine (errors.py). */
export const CODE_KEYS: Record<string, string> = {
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

export function codeMsg(code: string | null | undefined): Msg {
  return { key: (code && CODE_KEYS[code]) || "err.internal", params: {} };
}

/** <html lang dir> follow the UI language (docs/03 §10). */
export function applyDocumentLang(lang: Lang): void {
  const el = document.documentElement;
  el.lang = lang;
  el.dir = lang === "ar" ? "rtl" : "ltr";
  document.title = STRINGS[lang]["app.name"];
}
