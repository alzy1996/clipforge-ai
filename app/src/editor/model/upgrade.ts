/**
 * Saved projects from older versions (docs/05 §8.2 "Saving and migration"): `upgradeProject` runs
 * before `validate` (build.ts validateProject), so every saved project and every saved undo step is
 * read as the current version. One version per phase: v2 is T3, v3 is T4, v4 is T5, v5 is T6.
 */
import { rateOf } from "./time";
import { PROJECT_VERSION, type Ctx } from "./types";

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * A raw saved project as the current version, or null when it is from a NEWER version (it is then
 * never opened, so nothing it holds is stripped: the caller rebuilds and keeps the old row as a
 * backup). v1 → v2: no transitions, no edge fades, and `rate` = the recording's exact rate (ctx.vod)
 * when it rounds to the saved fps, else {fps, 1}. v2 → v3 (docs/05 §9.1): nothing to add: every v3
 * field (tf, kf, ramp, crop, colour, stills, stickers, the fx track, fit9x16) is optional and absent
 * means what T3 did, so a v2 project opens identical apart from `v`. v3 → v4 (docs/05 §9.2): likewise
 * nothing to add: origin, fades, volume lines and duck are optional (absent = a clip's sound, no fades,
 * 0 dB, not ducked: what T4 did). v4 → v5 (docs/05 §9.3): nothing to add: `montage` is optional (absent
 * = not built by Auto Montage). Anything that is not a versioned object is passed on unchanged for
 * `validate` to refuse.
 */
export function upgradeProject(raw: unknown, ctx: Ctx): unknown | null {
  if (!isRecord(raw) || typeof raw.v !== "number" || !Number.isInteger(raw.v)) return raw;
  if (raw.v > PROJECT_VERSION) return null;
  if (raw.v === 2 || raw.v === 3 || raw.v === 4) return { ...raw, v: PROJECT_VERSION };
  if (raw.v !== 1) return raw;
  const fps = typeof raw.fps === "number" && Number.isFinite(raw.fps) ? raw.fps : 0;
  const vod = ctx.vod;
  const rate =
    vod && Number.isSafeInteger(vod.rateNum) && Number.isSafeInteger(vod.rateDen) && vod.rateDen > 0 && Math.round(vod.rateNum / vod.rateDen) === fps
      ? rateOf(vod.rateNum, vod.rateDen, vod.isVfr, fps)
      : { num: fps, den: 1 };
  return { ...raw, v: PROJECT_VERSION, transitions: [], fadeIn: null, fadeOut: null, rate };
}
