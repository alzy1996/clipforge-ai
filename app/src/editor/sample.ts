/**
 * The T1 look-test project (docs/05): a static sample laid out exactly like Sam's reference editor.
 * Block positions are fractions of the lane width, measured on the reference (lanes 765 px wide
 * at x 292–1057 in the 1200×800 image). T2 replaces this with a real project in seconds.
 */

export type TrackKind = "media" | "audio" | "text";

export interface Block {
  /** Start and end as fractions of the lane width. */
  from: number;
  to: number;
  /** Media: a clip id from VOD #1's sample results; audio / text: a strings.json key. */
  label: string;
  labelKey?: string;
  /** Media blocks: the picture (mock art index 1–10). */
  art?: number;
  /** Audio blocks: where the waveform ends and the label starts (fraction of the block). */
  waveTo?: number;
}

export interface Track {
  kind: TrackKind;
  n: number;
  blocks: Block[];
}

const W = 765;
const f = (x: number) => (x - 292) / W;

export const SAMPLE_TRACKS: Track[] = [
  {
    kind: "media",
    n: 1,
    blocks: [
      { from: f(292), to: f(519), label: "Funny_01.Mp4", art: 1 },
      { from: f(529), to: f(1053), label: "Skill_02.Mp4", art: 2 },
    ],
  },
  {
    kind: "audio",
    n: 1,
    blocks: [
      { from: f(292), to: f(745), label: "", labelKey: "editor.sample.gameSound", waveTo: (560 - 292) / (745 - 292) },
      { from: f(752), to: f(1053), label: "", labelKey: "editor.sample.music", waveTo: (950 - 752) / (1053 - 752) },
    ],
  },
  {
    kind: "text",
    n: 1,
    blocks: [
      { from: f(292), to: f(568), label: "", labelKey: "editor.sample.text1" },
      { from: f(833), to: f(1052), label: "", labelKey: "editor.sample.text2" },
    ],
  },
];

/** The playhead (orange) and the ruler: labels every 10 s from 00:00, the first one 24 px in. */
export const PLAYHEAD = f(674);
export const RULER_FIRST = (316 - 292) / W;
export const RULER_STEP = 80 / W;
export const RULER_LABELS = 10;

/** Media panel tiles: three clips and one sound, like the reference's 2×2 grid. */
export const SAMPLE_MEDIA: { name: string; art?: number; sound?: boolean }[] = [
  { name: "Funny_01.Mp4", art: 1 },
  { name: "Skill_02.Mp4", art: 2 },
  { name: "Skill_04.Mp4", art: 4 },
  { name: "Game-Sound.Mp3", sound: true },
];

/** Deterministic waveform bar heights (0–1) for the sample audio blocks. */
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
