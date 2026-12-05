/**
 * Dev-only deep links (fake engine only), for screenshots and quick checks:
 *   ?mock=<scenario>&screen=<screen>&lang=ar&job=<job_id>&state=<state>&clip=<clip_id>&tab=<tab>&section=<s>
 *   &update=<state>   the update UI in one state (dev and demo builds only: updater/dev.ts)
 * Each screen reads its initial dev state once (`devOnce`), so normal clicks behave normally after.
 */
import type { DevParams } from "../engine";

let params: DevParams | null = null;
const used = new Set<string>();

export function setDevParams(p: DevParams | null): void {
  params = p;
  used.clear();
}

export function devParams(): DevParams | null {
  return params;
}

/** The dev `state` for this screen, the first time only (null in the real app). */
export function devOnce(screen: string): string | null {
  if (!params || params.screen !== screen || used.has(screen)) return null;
  used.add(screen);
  return params.state ?? "";
}

/** A dev value without consuming it (tab, clip, section). */
export function devValue(key: "tab" | "clip" | "section" | "job" | "state"): string | null {
  return params ? (params[key] ?? null) : null;
}
