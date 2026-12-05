/**
 * Keyframes (docs/05 §9.1): easing, the one pure evaluator `evalProp`, and the list maths every
 * operation uses (shift on a start trim, boundary keys on a split, remap on a speed change, settle).
 *
 * A property's keys are `{at, v, ease}[]`: `at` in whole frames from the item's start (tied to the
 * content: a start trim moves them, a move of the item does not), sorted, unique, at most KEYS_MAX.
 * A key's `ease` shapes the segment from it to the next key. Before the first key the value is the
 * first key's, after the last the last key's; a property with no keys has its base value (the item's
 * own field). Keys may sit outside [0, dur): an end trim keeps them (trimming back restores them).
 */
import {
  EASES,
  IDENTITY_TF,
  KEYS_MAX,
  TF_LIMITS,
  TF_PROPS,
  type Ease,
  type Item,
  type ItemKind,
  type Key,
  type KeyProp,
  type Keyframes,
  type Transform,
} from "./types";

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
/** Key positions stay within this many frames of the item (a broken file never makes huge numbers). */
const AT_LIMIT = 10_000_000;

/** Penner's easeOutBounce on [0, 1]. */
function bounce(t: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (t < 1 / d1) return n1 * t * t;
  if (t < 2 / d1) {
    const u = t - 1.5 / d1;
    return n1 * u * u + 0.75;
  }
  if (t < 2.5 / d1) {
    const u = t - 2.25 / d1;
    return n1 * u * u + 0.9375;
  }
  const u = t - 2.625 / d1;
  return n1 * u * u + 0.984375;
}

/**
 * Eased progress for t in [0, 1] (clamped): linear t · in t³ · out 1 − (1 − t)³ · inOut smoothstep
 * 3t² − 2t³ · bounce (Penner's out-bounce) · hold 0 until t = 1. Every curve gives 0 at 0 and 1 at 1.
 */
export function ease(kind: Ease, t: number): number {
  const x = clamp(isNum(t) ? t : 0, 0, 1);
  switch (kind) {
    case "in":
      return x * x * x;
    case "out":
      return 1 - (1 - x) ** 3;
    case "inOut":
      return x * x * (3 - 2 * x);
    case "bounce":
      return x >= 1 ? 1 : bounce(x);
    case "hold":
      return x >= 1 ? 1 : 0;
    default:
      return x;
  }
}

/** The properties an item kind can key. */
export function keyPropsOf(kind: ItemKind): readonly KeyProp[] {
  if (kind === "effect") return ["amount"];
  if (kind === "audio") return [];
  return TF_PROPS;
}

/** The legal range of a property's value on an item kind: text x / y 0 … 1, amount 0 … 1, else TF_LIMITS. */
export function propLimits(kind: ItemKind, prop: KeyProp): readonly [number, number] {
  if (prop === "amount") return [0, 1];
  if (kind === "text" && (prop === "x" || prop === "y")) return [0, 1];
  return TF_LIMITS[prop];
}

/** An item's value of `prop` without keys (its own field, or the identity transform's). */
export function baseProp(it: Item, prop: KeyProp): number {
  switch (it.kind) {
    case "text":
      if (prop === "x") return it.x;
      if (prop === "y") return it.y;
      if (prop === "scale") return it.scale ?? 1;
      if (prop === "rotation") return it.rotation ?? 0;
      if (prop === "opacity") return it.opacity ?? 1;
      return 0;
    case "effect":
      return prop === "amount" ? it.amount : 0;
    case "audio":
      return 0;
    default:
      return prop === "amount" ? 0 : (it.tf ?? IDENTITY_TF)[prop];
  }
}

/** The keys of `prop` on an item ([] = none). */
export function keysOf(it: Item, prop: KeyProp): readonly Key[] {
  if (it.kind === "audio") return [];
  return it.kf?.[prop] ?? [];
}

/** Whether an item has any keys (the timeline's "Animated" badge). */
export function isAnimated(it: Item): boolean {
  if (it.kind === "audio" || !it.kf) return false;
  return Object.values(it.kf).some((k) => k !== undefined && k.length > 0);
}

/** The value of a key list at `local` (frames from the item's start; fractional is fine). */
export function evalKeys(keys: readonly Key[], local: number, base: number): number {
  const n = keys.length;
  if (n === 0) return base;
  if (!(local > keys[0].at)) return keys[0].v;
  if (local >= keys[n - 1].at) return keys[n - 1].v;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].at <= local) lo = mid;
    else hi = mid;
  }
  const a = keys[lo];
  const b = keys[hi];
  return a.v + (b.v - a.v) * ease(a.ease, (local - a.at) / (b.at - a.at));
}

/** `prop` of an item at `local` frames from its start: its keys when it has any, else its base value. */
export function evalProp(it: Item, prop: KeyProp, local: number): number {
  return evalKeys(keysOf(it, prop), local, baseProp(it, prop));
}

/** An item's whole transform at `local` (text: x / y are its 16:9 centre). */
export function evalTransform(it: Item, local: number): Transform {
  return {
    x: evalProp(it, "x", local),
    y: evalProp(it, "y", local),
    scale: evalProp(it, "scale", local),
    rotation: evalProp(it, "rotation", local),
    opacity: evalProp(it, "opacity", local),
  };
}

/** Distance of a key position from the item's visible frames [0, dur − 1] (0 inside). */
function outside(at: number, dur: number): number {
  return at < 0 ? -at : at > dur - 1 ? at - (dur - 1) : 0;
}

/**
 * A key list made legal: whole `at` (within ±AT_LIMIT), finite values clamped to `lim`, known eases
 * (else linear), sorted, one key per `at` (the last one given wins), at most KEYS_MAX (the keys
 * farthest outside [0, dur) go first). The same array when nothing changes; [] when nothing is left.
 */
export function normKeys(raw: unknown, lim: readonly [number, number], dur: number): Key[] {
  if (!Array.isArray(raw)) return [];
  const byAt = new Map<number, Key>();
  for (const k of raw) {
    if (!isRecord(k) || !isNum(k.at) || !isNum(k.v)) continue;
    const at = clamp(Math.round(k.at), -AT_LIMIT, AT_LIMIT);
    const e = EASES.includes(k.ease as Ease) ? (k.ease as Ease) : "linear";
    byAt.set(at, { at, v: clamp(k.v, lim[0], lim[1]), ease: e });
  }
  let out = [...byAt.values()].sort((a, b) => a.at - b.at);
  if (out.length > KEYS_MAX) {
    const drop = new Set(
      [...out]
        .sort((a, b) => outside(b.at, dur) - outside(a.at, dur) || b.at - a.at)
        .slice(0, out.length - KEYS_MAX)
        .map((k) => k.at),
    );
    out = out.filter((k) => !drop.has(k.at));
  }
  const same =
    out.length === raw.length &&
    out.every((k, i) => {
      const r = raw[i] as Key;
      return isRecord(r) && r.at === k.at && r.v === k.v && r.ease === k.ease && Object.keys(r).length === 3;
    });
  return same ? (raw as Key[]) : out;
}

/**
 * Keyframes made legal for an item kind and length: only the kind's props, each list normKeys'd, empty
 * lists removed; undefined when none is left. The same object when nothing changes.
 */
export function settleKf(kf: unknown, kind: ItemKind, dur: number): Keyframes | undefined {
  if (kf === undefined) return undefined;
  if (!isRecord(kf)) return undefined;
  const props = keyPropsOf(kind);
  const out: Keyframes = {};
  let changed = false;
  for (const key of Object.keys(kf)) {
    const prop = key as KeyProp;
    if (!props.includes(prop)) {
      changed = true;
      continue;
    }
    const list = normKeys(kf[key], propLimits(kind, prop), dur);
    if (list !== kf[key]) changed = true;
    if (list.length) out[prop] = list;
  }
  if (!Object.keys(out).length) return undefined;
  return changed ? out : (kf as Keyframes);
}

/** Applies `fn` to every key list (empty results removed; undefined when none is left). */
function mapKf(kf: Keyframes | undefined, fn: (keys: Key[], prop: KeyProp) => Key[]): Keyframes | undefined {
  if (!kf) return kf;
  const out: Keyframes = {};
  for (const prop of Object.keys(kf) as KeyProp[]) {
    const keys = kf[prop];
    if (!keys) continue;
    const next = fn(keys, prop);
    if (next.length) out[prop] = next;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Keys after a start trim by `d` frames (the content moved d frames earlier): at − d. */
export function shiftKf(kf: Keyframes | undefined, d: number): Keyframes | undefined {
  if (!kf || d === 0) return kf;
  return mapKf(kf, (keys) => keys.map((k) => ({ ...k, at: k.at - d })));
}

/**
 * Keys of the two parts of a split at `cut` frames from the start: each part keeps its keys (the
 * right part's moved by −cut) plus a boundary key with the value interpolated at the cut (left: at
 * `cut`, right: at 0), so neither part's motion changes. `base` gives each prop's base value.
 */
export function splitKf(
  kf: Keyframes | undefined,
  cut: number,
  base: (prop: KeyProp) => number,
  leftDur: number,
  rightDur: number,
  lim: (prop: KeyProp) => readonly [number, number],
): { left: Keyframes | undefined; right: Keyframes | undefined } {
  if (!kf) return { left: kf, right: kf };
  const left = mapKf(kf, (keys, prop) => {
    const v = evalKeys(keys, cut, base(prop));
    const e = boundaryEase(keys, cut);
    return normKeys([...keys.filter((k) => k.at !== cut), { at: cut, v, ease: e }], lim(prop), leftDur);
  });
  const right = mapKf(kf, (keys, prop) => {
    const v = evalKeys(keys, cut, base(prop));
    const e = boundaryEase(keys, cut);
    const moved = keys.filter((k) => k.at !== cut).map((k) => ({ ...k, at: k.at - cut }));
    return normKeys([...moved, { at: 0, v, ease: e }], lim(prop), rightDur);
  });
  return { left, right };
}

/** The ease a boundary key at `at` takes: the key's own if one is there, else the segment's (linear outside). */
function boundaryEase(keys: readonly Key[], at: number): Ease {
  const own = keys.find((k) => k.at === at);
  if (own) return own.ease;
  let prev: Key | undefined;
  for (const k of keys) if (k.at < at) prev = k;
  // A key inside an eased segment cannot reproduce the curve exactly with one ease; linear keeps it continuous.
  return prev && prev.ease === "hold" ? "hold" : "linear";
}

/** Keys moved through `fn` (old local frame → new local frame, rounded); keys that land on one frame keep the last. */
export function remapKf(kf: Keyframes | undefined, fn: (at: number) => number): Keyframes | undefined {
  if (!kf) return kf;
  return mapKf(kf, (keys) => {
    const byAt = new Map<number, Key>();
    for (const k of keys) {
      const at = Math.round(fn(k.at));
      byAt.set(at, { ...k, at });
    }
    return [...byAt.values()].sort((a, b) => a.at - b.at);
  });
}

/**
 * `kf` with a key of `prop` at `at` set to `v` (an existing key there keeps its ease unless `e` is
 * given; a new key takes `e`, else the ease of the segment it falls in, else linear). Clamped to `lim`;
 * at most KEYS_MAX (a 65th key is refused: the same kf comes back).
 */
export function putKey(
  kf: Keyframes | undefined,
  prop: KeyProp,
  at: number,
  v: number,
  lim: readonly [number, number],
  e?: Ease,
): Keyframes | undefined {
  if (!isNum(at) || !isNum(v)) return kf;
  const a = Math.round(at);
  const val = clamp(v, lim[0], lim[1]);
  const keys = kf?.[prop] ?? [];
  const i = keys.findIndex((k) => k.at === a);
  let next: Key[];
  if (i >= 0) {
    const k = keys[i];
    const ease2 = e ?? k.ease;
    if (k.v === val && k.ease === ease2) return kf;
    next = keys.map((x, j) => (j === i ? { at: a, v: val, ease: ease2 } : x));
  } else {
    if (keys.length >= KEYS_MAX) return kf;
    let prev: Key | undefined;
    for (const k of keys) if (k.at < a) prev = k;
    next = [...keys, { at: a, v: val, ease: e ?? prev?.ease ?? "linear" }].sort((x, y) => x.at - y.at);
  }
  return { ...(kf ?? {}), [prop]: next };
}

/** `kf` without the key of `prop` at `at` (undefined when no key is left anywhere). */
export function dropKey(kf: Keyframes | undefined, prop: KeyProp, at: number): Keyframes | undefined {
  const keys = kf?.[prop];
  if (!kf || !keys || !keys.some((k) => k.at === at)) return kf;
  const rest = keys.filter((k) => k.at !== at);
  const out: Keyframes = { ...kf };
  if (rest.length) out[prop] = rest;
  else delete out[prop];
  return Object.keys(out).length ? out : undefined;
}
