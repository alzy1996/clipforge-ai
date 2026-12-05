/**
 * Sample waveform bars for the mock engine (docs/05): the browser demo has no wave.json, so the
 * timeline draws these for its clips' sounds.
 */

/** Deterministic waveform bar heights (0–1): the timeline draws these for the mock engine's clips. */
export function waveBars(count: number, seed: number): number[] {
  const out: number[] = [];
  let x = seed;
  for (let i = 0; i < count; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const r = x / 2147483648;
    const env = 0.55 + 0.45 * Math.sin((i / count) * Math.PI * 3 + seed);
    out.push(Math.max(0.25, Math.min(1, 0.35 + r * 0.5 * env + 0.2 * env)));
  }
  return out;
}
