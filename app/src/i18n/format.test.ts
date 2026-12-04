import { describe, expect, it } from "vitest";
import {
  baseName,
  dateMsgOrText,
  etaMsg,
  fmtClock,
  fmtLength,
  fmtPct,
  fmtScore,
  fmtSigned1,
  fmtStageTime,
  fmtTimecode,
  middleEllipsis,
  mibToGbMsg,
  sizeMsg,
} from "./format";
import { formatMessage, paramNames, stripIsolates, FSI, PDI } from "./message";

describe("time formatters", () => {
  it("fmtClock: m:ss, h:mm:ss from one hour", () => {
    expect(fmtClock(0)).toBe("0:00");
    expect(fmtClock(9.99)).toBe("0:09");
    expect(fmtClock(626)).toBe("10:26");
    expect(fmtClock(3725)).toBe("1:02:05");
    expect(fmtClock(-4)).toBe("0:00");
  });

  it("fmtTimecode: m:ss.cc", () => {
    expect(fmtTimecode(0)).toBe("0:00.00");
    expect(fmtTimecode(61.5)).toBe("1:01.50");
    expect(fmtTimecode(14.25)).toBe("0:14.25");
  });

  it("fmtStageTime: a sub-second stage is words (\"under 1 s\"), never 0:00 or <0:01", () => {
    expect(fmtStageTime(0.075)).toEqual({ key: "proc.stage.underSec" });
    expect(fmtStageTime(0)).toEqual({ key: "proc.stage.underSec" });
    expect(fmtStageTime(35.785)).toBe("0:35");
  });

  it("fmtLength rounds to whole seconds", () => {
    expect(fmtLength(14.6)).toBe("0:15");
    expect(fmtLength(62.4)).toBe("1:02");
  });

  it("etaMsg: unknown, under a minute, minutes, hours", () => {
    expect(etaMsg(null)).toEqual({ key: "proc.eta.unknown" });
    expect(etaMsg(30)).toEqual({ key: "proc.eta.lessMin" });
    expect(etaMsg(610)).toEqual({ key: "proc.eta.min", params: { n: 10 } });
    expect(etaMsg(4000)).toEqual({ key: "proc.eta.hours", params: { h: 1, m: 7 } });
  });

  it("dateMsgOrText: today / yesterday / a date", () => {
    const now = new Date(2026, 11, 4, 12, 0);
    expect(dateMsgOrText(new Date(2026, 11, 4, 8, 15).toISOString(), "en", now)).toMatchObject({ key: "date.today" });
    expect(dateMsgOrText(new Date(2026, 11, 3, 21, 0).toISOString(), "en", now)).toMatchObject({ key: "date.yesterday" });
    expect(dateMsgOrText(new Date(2026, 10, 29, 20, 0).toISOString(), "en", now)).toBe("29 Nov");
    expect(dateMsgOrText(null, "en", now)).toBe("");
  });
});

describe("number formatters", () => {
  it("fmtPct never shows 100 % before it is done", () => {
    expect(fmtPct(42.4)).toBe("42\u202F%");
    expect(fmtPct(99.6)).toBe("99\u202F%");
    expect(fmtPct(100)).toBe("100\u202F%");
    expect(fmtPct(-3)).toBe("0\u202F%");
  });

  it("fmtSigned1 uses a real minus sign and one decimal", () => {
    expect(fmtSigned1(-14.04)).toBe("\u221214.0");
    expect(fmtSigned1(-1)).toBe("\u22121.0");
    expect(fmtSigned1(0.04)).toBe("0.0");
  });

  it("fmtScore: two decimals", () => {
    expect(fmtScore(0.9347)).toBe("0.93");
    expect(fmtScore(0.3)).toBe("0.30");
  });

  it("sizes in decimal units, VRAM and disk in binary GB", () => {
    expect(sizeMsg(1_622_000_000)).toEqual({ key: "unit.gb", params: { n: 1.62 } });
    expect(sizeMsg(553_162_896)).toEqual({ key: "unit.mb", params: { n: 553 } });
    expect(sizeMsg(12_345_000_000)).toEqual({ key: "unit.gb", params: { n: 12.3 } });
    expect(mibToGbMsg(8192)).toEqual({ key: "unit.gb", params: { n: 8 } });
    expect(mibToGbMsg(412_000)).toEqual({ key: "unit.gb", params: { n: 402 } });
  });

  it("paths: base name and middle ellipsis", () => {
    expect(baseName("C:\\Users\\Sam\\Videos\\a b.mp4")).toBe("a b.mp4");
    expect(baseName("/home/x/y.mkv")).toBe("y.mkv");
    const long = "HELLDIVERS 2_04-12-2024_8-56-29-913-and-a-long-tail.mp4";
    const short = middleEllipsis(long, 30);
    expect(short).toHaveLength(30);
    expect(short.startsWith("HELLDIVERS")).toBe(true);
    expect(short.endsWith(".mp4")).toBe(true);
  });
});

describe("message format", () => {
  it("fills parameters and isolates them", () => {
    expect(formatMessage("Track {n}: your mic", { n: 2 })).toBe(`Track ${FSI}2${PDI}: your mic`);
    expect(formatMessage("{a} / {b}", { a: "x" }, "en", { isolate: false })).toBe("x / ");
  });

  it("plural: English one / other with #", () => {
    const m = "{n, plural, one {# clip} other {# clips}}";
    expect(stripIsolates(formatMessage(m, { n: 1 }))).toBe("1 clip");
    expect(stripIsolates(formatMessage(m, { n: 5 }))).toBe("5 clips");
  });

  it("plural: all six Arabic forms and exact =N", () => {
    const m = "{n, plural, =0 {none} one {one} two {two} few {few} many {many} other {other}}";
    const pick = (n: number) => formatMessage(m, { n }, "ar");
    expect([0, 1, 2, 3, 11, 100].map(pick)).toEqual(["none", "one", "two", "few", "many", "other"]);
  });

  it("select: 'none' matches empty values", () => {
    const m = "{codec, select, none {Can't read it.} other {Can't read it ({codec}).}}";
    expect(formatMessage(m, {})).toBe("Can't read it.");
    expect(stripIsolates(formatMessage(m, { codec: "HEVC" }))).toBe("Can't read it (HEVC).");
  });

  it("numbers keep Latin digits in Arabic", () => {
    expect(stripIsolates(formatMessage("{n} جيجابايت", { n: 4.6 }, "ar"))).toBe("4.6 جيجابايت");
  });

  it("paramNames finds plain, plural and nested names", () => {
    expect([...paramNames("{n, plural, one {# of {total}} other {# of {total}}} at {t}")].sort()).toEqual(["n", "t", "total"]);
  });
});
