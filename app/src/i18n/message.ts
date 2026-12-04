/**
 * A small ICU MessageFormat subset for strings.json:
 *   {name}                                   a parameter
 *   {n, plural, zero {…} one {…} … other {…}}  Arabic needs zero / one / two / few / many / other;
 *                                            `=N` exact branches work too; `#` is the number
 *   {name, select, none {…} other {…}}       "none" matches an empty, null or missing value
 *
 * Every parameter value is wrapped in FSI … PDI (Unicode isolates) so a Latin file name or a number
 * inside an Arabic sentence (or the other way round) never pulls the punctuation around it.
 * Numbers always use Latin digits (docs/03 §4).
 */

export type MessageParams = Record<string, unknown>;

export const FSI = "⁨";
export const PDI = "⁩";

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const pluralRules = new Map<string, Intl.PluralRules>();

function rulesFor(lang: string): Intl.PluralRules {
  let r = pluralRules.get(lang);
  if (!r) {
    r = new Intl.PluralRules(lang);
    pluralRules.set(lang, r);
  }
  return r;
}

export function formatValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? numberFormat.format(v) : "";
  return String(v);
}

function isolate(text: string, on: boolean): string {
  return on && text ? FSI + text + PDI : text;
}

/** Index of the "}" that closes the "{" at `open` (nesting aware), or -1. */
function closing(msg: string, open: number): number {
  let depth = 0;
  for (let i = open; i < msg.length; i++) {
    const c = msg[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** "one {…} other {…}" → [["one", "…"], ["other", "…"]] */
function branches(src: string): [string, string][] {
  const out: [string, string][] = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (i >= src.length) break;
    let j = i;
    while (j < src.length && !/[\s{]/.test(src[j])) j++;
    const sel = src.slice(i, j);
    while (j < src.length && /\s/.test(src[j])) j++;
    if (src[j] !== "{") break;
    const end = closing(src, j);
    if (end < 0) break;
    out.push([sel, src.slice(j + 1, end)]);
    i = end + 1;
  }
  return out;
}

interface Ctx {
  lang: string;
  params: MessageParams;
  isolate: boolean;
  hash: string | null;
}

function render(msg: string, ctx: Ctx): string {
  let out = "";
  let i = 0;
  while (i < msg.length) {
    const c = msg[i];
    if (c === "#" && ctx.hash !== null) {
      out += isolate(ctx.hash, ctx.isolate);
      i++;
      continue;
    }
    if (c !== "{") {
      out += c;
      i++;
      continue;
    }
    const end = closing(msg, i);
    if (end < 0) {
      out += msg.slice(i);
      break;
    }
    const inner = msg.slice(i + 1, end);
    i = end + 1;
    const comma = inner.indexOf(",");
    if (comma < 0) {
      out += isolate(formatValue(ctx.params[inner.trim()]), ctx.isolate);
      continue;
    }
    const name = inner.slice(0, comma).trim();
    const rest = inner.slice(comma + 1);
    const comma2 = rest.indexOf(",");
    const type = (comma2 < 0 ? rest : rest.slice(0, comma2)).trim();
    const list = branches(comma2 < 0 ? "" : rest.slice(comma2 + 1));
    const value = ctx.params[name];
    if (type === "plural") {
      const n = typeof value === "number" ? value : Number(value);
      const num = Number.isFinite(n) ? n : 0;
      const exact = list.find(([sel]) => sel === `=${num}`);
      const cat = rulesFor(ctx.lang).select(num);
      const pick = exact ?? list.find(([sel]) => sel === cat) ?? list.find(([sel]) => sel === "other");
      if (pick) out += render(pick[1], { ...ctx, hash: formatValue(num) });
    } else if (type === "select") {
      const key = value === null || value === undefined || value === "" ? "none" : String(value);
      const pick = list.find(([sel]) => sel === key) ?? list.find(([sel]) => sel === "other");
      if (pick) out += render(pick[1], { ...ctx, hash: null });
    } else {
      out += isolate(formatValue(value), ctx.isolate);
    }
  }
  return out;
}

export function formatMessage(
  msg: string,
  params: MessageParams = {},
  lang = "en",
  opts: { isolate?: boolean } = {},
): string {
  return render(msg, { lang, params, isolate: opts.isolate ?? true, hash: null });
}

/** Every parameter name a message uses (`{x}` and `{x, plural|select, …}`), nested ones included. */
export function paramNames(msg: string): Set<string> {
  const names = new Set<string>();
  const re = /\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?=[},])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(msg))) names.add(m[1]);
  return names;
}

/** Strip the isolation marks (tests, aria text comparisons). */
export function stripIsolates(s: string): string {
  return s.replace(/[⁦-⁩]/g, "");
}
