/**
 * Formatters for numbers, times, sizes and dates. Digits are Latin (0–9) in both languages
 * (docs/03 §4); anything with words goes through strings.json.
 */
import type { MessageParams } from "./message";

export type Lang = "en" | "ar";
/** A message to translate at render time (so a language switch updates it too). */
export interface Msg {
  key: string;
  params?: MessageParams;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Seconds → "m:ss", or "h:mm:ss" from one hour up. Used for start times and lengths. */
export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec + 1e-6));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(r)}` : `${m}:${pad2(r)}`;
}

/**
 * How long a finished stage took: "m:ss", or words for a sub-second stage ("under 1 s" /
 * "أقل من ثانية", never a bare "0:00" or programmer notation like "<0:01").
 */
export function fmtStageTime(sec: number): Msg | string {
  return sec < 1 ? { key: "proc.stage.underSec" } : fmtClock(sec);
}

/** Seconds → "m:ss.cc" (player timecode, tabular). */
export function fmtTimecode(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const m = Math.floor(cs / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${m}:${pad2(s)}.${pad2(cs % 100)}`;
}

/** A length in seconds, rounded to whole seconds: "0:15", "1:02". */
export function fmtLength(sec: number): string {
  return fmtClock(Math.round(sec));
}

/** 0–100 → "42 %" (never "100 %" before it is really done). */
export function fmtPct(pct: number): string {
  let v = Math.round(Math.max(0, Math.min(100, pct)));
  if (v === 100 && pct < 100) v = 99;
  return `${v}\u202F%`;
}

/** Bytes (decimal units, like the docs: 1,622 MB) → a size message. */
export function sizeMsg(bytes: number): Msg {
  if (bytes >= 1e9) {
    const gb = bytes / 1e9;
    return { key: "unit.gb", params: { n: Math.round(gb * (gb < 10 ? 100 : 10)) / (gb < 10 ? 100 : 10) } };
  }
  return { key: "unit.mb", params: { n: Math.max(1, Math.round(bytes / 1e6)) } };
}

/** MiB (as the engine reports VRAM and free disk) → GB message, like Windows shows them. */
export function mibToGbMsg(mib: number): Msg {
  const gb = mib / 1024;
  return { key: "unit.gb", params: { n: gb >= 100 ? Math.round(gb) : Math.round(gb * 10) / 10 } };
}

/** Time left → a message: null → working it out; minutes; hours + minutes. */
export function etaMsg(etaS: number | null | undefined): Msg {
  if (etaS === null || etaS === undefined || !Number.isFinite(etaS)) return { key: "proc.eta.unknown" };
  if (etaS < 60) return { key: "proc.eta.lessMin" };
  const min = Math.round(etaS / 60);
  if (min < 60) return { key: "proc.eta.min", params: { n: min } };
  return { key: "proc.eta.hours", params: { h: Math.floor(min / 60), m: min % 60 } };
}

const MINUS = "\u2212";

/** −14.0 style (true minus sign, one decimal). */
export function fmtSigned1(x: number): string {
  const v = Math.round(x * 10) / 10;
  const body = Math.abs(v).toFixed(1);
  return v < 0 ? MINUS + body : body;
}

/** 0.9347 → "0.93" */
export function fmtScore(x: number): string {
  return (Math.round(x * 100) / 100).toFixed(2);
}

const dateFmt = {
  en: {
    time: new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }),
    day: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }),
    dayYear: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }),
  },
  ar: {
    time: new Intl.DateTimeFormat("ar-u-nu-latn", { hour: "numeric", minute: "2-digit" }),
    day: new Intl.DateTimeFormat("ar-u-nu-latn", { day: "numeric", month: "long" }),
    dayYear: new Intl.DateTimeFormat("ar-u-nu-latn", { day: "numeric", month: "long", year: "numeric" }),
  },
};

/** An ISO time → "Today, 8:15 AM" / "Yesterday, …" / "2 Dec" (Latin digits in Arabic too). */
export function dateMsgOrText(iso: string | null | undefined, lang: Lang, now = new Date()): Msg | string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const f = dateFmt[lang];
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (days === 0) return { key: "date.today", params: { time: f.time.format(d) } };
  if (days === 1) return { key: "date.yesterday", params: { time: f.time.format(d) } };
  return d.getFullYear() === now.getFullYear() ? f.day.format(d) : f.dayYear.format(d);
}

/** "C:\\Users\\x\\Videos\\file.mp4" → "file.mp4" */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Long names: keep the start and the end ("HELLDIVERS 2_04-12-2…8-56-29-913.mp4"). */
export function middleEllipsis(text: string, max = 48): string {
  if (text.length <= max) return text;
  const keepEnd = Math.ceil((max - 1) * 0.45);
  const keepStart = max - 1 - keepEnd;
  return `${text.slice(0, keepStart)}…${text.slice(text.length - keepEnd)}`;
}
