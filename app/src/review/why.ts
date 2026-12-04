/**
 * "Why this clip?" from the engine's own numbers (clips.list → signals): the moments that made
 * the clip (anchors), the strongest weighted signals, and a one-line cue for the card.
 * Nothing here invents a reason: every line maps to a field the engine sent.
 */
import type { Anchor, ClipRow } from "../engine/types";
import type { Msg } from "../i18n/format";
import { fmtClock } from "../i18n/format";
import { hasKey } from "../i18n/i18n";

export type Side = "skill" | "funny";

const FUNNY_CUES = new Set(["laugh", "scream", "cheer"]);

export function anchorSide(a: Anchor): Side {
  if (a.side === "skill" || a.side === "funny") return a.side;
  return FUNNY_CUES.has(a.kind) ? "funny" : "skill";
}

export function clipSide(c: ClipRow): Side {
  if (c.kind === "skill" || c.kind === "funny") return c.kind;
  return (c.s_funny ?? 0) > (c.s_skill ?? 0) ? "funny" : "skill";
}

/** The words for an anchor: a game message (HUD) or a sound/motion cue. */
export function anchorLabel(a: Anchor): Msg {
  if (a.kind === "hud") return { key: a.name && hasKey(`hud.${a.name}`) ? `hud.${a.name}` : "hud.other" };
  return { key: hasKey(`cue.${a.kind}`) ? `cue.${a.kind}` : "cue.other" };
}

/** Up to `max` distinct moments (strongest first, one per kind + name), shown in time order. */
export function moments(c: ClipRow, max = 4): Anchor[] {
  const anchors = [...(c.signals?.anchors ?? [])].sort((a, b) => b.value - a.value || a.t - b.t);
  const seen = new Set<string>();
  const out: Anchor[] = [];
  for (const a of anchors) {
    const k = `${a.kind}:${a.name ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
    if (out.length >= max) break;
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * The card's one-line cue: a game message on the clip's side first, then the side's own sound
 * (laugh / scream / cheer for funny, fight sounds for skill), then any loud spike.
 */
export function cueAnchor(c: ClipRow): Anchor | null {
  const side = clipSide(c);
  const anchors = c.signals?.anchors ?? [];
  if (!anchors.length) return null;
  const best = (xs: Anchor[]) => (xs.length ? xs.reduce((a, b) => (b.value > a.value ? b : a)) : null);
  return (
    best(anchors.filter((a) => a.kind === "hud" && anchorSide(a) === side)) ??
    best(anchors.filter((a) => a.kind !== "hud" && a.kind !== "loud" && anchorSide(a) === side)) ??
    best(anchors.filter((a) => a.kind === "loud")) ??
    best(anchors)
  );
}

/** The cue's words + its VOD time; the caller renders `review.cue` {cue, t}. */
export function cueParts(c: ClipRow): { label: Msg; t: string } | null {
  const a = cueAnchor(c);
  if (!a) return null;
  return { label: anchorLabel(a), t: fmtClock(a.t) };
}

export interface SignalBar {
  name: string;
  /** The signal's value, 0–1. */
  value: number;
  weight: number;
  /** weight × value: what it added to the score. */
  contribution: number;
}

/** The signal value behind a weight name ("event" is event_s for skill, event_f for funny). */
function signalValue(c: ClipRow, name: string, side: Side): number | null {
  const s = c.signals?.signals ?? {};
  const key = name === "event" ? (side === "skill" ? "event_s" : "event_f") : name;
  const v = s[key];
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null;
}

/**
 * The strongest weighted signals for the clip's side (top `n`, biggest contribution first). A signal
 * that shows as 0.00 added nothing, so it is never listed as a reason.
 */
export function topSignals(c: ClipRow, n = 3): SignalBar[] {
  const side = clipSide(c);
  const weights = c.signals?.weights?.[side] ?? {};
  const bars: SignalBar[] = [];
  for (const [name, weight] of Object.entries(weights)) {
    const value = signalValue(c, name, side);
    if (value === null || Math.round(value * 100) === 0) continue;
    bars.push({ name, value, weight, contribution: weight * value });
  }
  return bars.sort((a, b) => b.contribution - a.contribution || b.value - a.value).slice(0, n);
}

export function signalKey(name: string): string {
  return hasKey(`sig.${name}`) ? `sig.${name}` : "sig.event";
}

/** The clip's own score, 0–100 (S_final × 100, docs/03 S4). */
export function score(c: ClipRow): number {
  return Math.round(Math.max(0, Math.min(1, c.s_final)) * 100);
}

export function clipIn(c: ClipRow): number {
  return c.user_in_s ?? c.in_s;
}

export function clipOut(c: ClipRow): number {
  return c.user_out_s ?? c.out_s;
}

export function clipLength(c: ClipRow): number {
  return Math.max(0, clipOut(c) - clipIn(c));
}

export function isKept(c: ClipRow): boolean {
  return c.status === "kept" || c.status === "exported";
}
