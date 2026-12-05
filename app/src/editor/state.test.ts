import { afterEach, describe, expect, it } from "vitest";
import { EngineClient, EngineErr } from "../engine/client";
import { JOB_IDS } from "../engine/mockScenarios";
import { createMockTransport, type MockTransport } from "../engine/mockTransport";
import { SAVE_BYTES } from "./model/history";
import { addText, itemEnd, mainTrack, projectFrames } from "./model/ops";
import { vod1 } from "./model/testkit";
import type { MediaItem, Project, TextItem } from "./model/types";
import {
  COALESCE_MS,
  FOLLOW_MARGIN_PX,
  TAIL_SHARE,
  canSplitAtPlayhead,
  createEditorStore,
  type Caller,
  type EditorDeps,
} from "./state";

type Store = ReturnType<typeof createEditorStore>;

let open: { t: MockTransport; c: EngineClient; stores: Store[] }[] = [];
/** Stores on fixtureEngine (no transport to stop). */
let fixtureStores: Store[] = [];

/** A manual frame clock: `run(ms)` calls what is waiting for the next frame with that time. */
function frames() {
  let waiting: ((ms: number) => void)[] = [];
  return {
    frame: (cb: (ms: number) => void) => {
      waiting.push(cb);
      return () => {
        waiting = waiting.filter((w) => w !== cb);
      };
    },
    run(ms: number) {
      const now = waiting;
      waiting = [];
      for (const cb of now) cb(ms);
    },
    pending: () => waiting.length,
  };
}

/** The fake engine with the default scenario, and editor stores on it. */
async function engine() {
  const t = createMockTransport({ latencyMs: 1, speed: 50 });
  const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
  const entry = { t, c, stores: [] as Store[] };
  open.push(entry);
  c.start();
  await c.call("job.list", {}).catch(() => undefined); // waits for hello
  const store = (deps: Partial<EditorDeps> = {}) => {
    const s = createEditorStore({ call: (cmd, args) => c.call(cmd, args), ...deps });
    entry.stores.push(s);
    return s;
  };
  return { t, c, store };
}

/** A store with VOD #1's project open (kept ranks 1, 2 and 4), a manual clock and a settable time. */
async function vod1Editor(deps: Partial<EditorDeps> = {}) {
  const e = await engine();
  const clock = frames();
  let ms = 0;
  const s = e.store({ frame: clock.frame, now: () => ms, ...deps });
  await s.getState().load(JOB_IDS.vod1);
  return {
    ...e,
    s,
    clock,
    later: (dt: number) => {
      ms += dt;
    },
    p: () => s.getState().project as Project,
  };
}

const ids = (p: Project) => p.items.map((it) => it.id);

afterEach(() => {
  for (const { t, c, stores } of open) {
    for (const s of stores) s.getState().dispose();
    c.stop();
    t.dispose();
  }
  open = [];
  for (const s of fixtureStores) s.getState().dispose();
  fixtureStores = [];
});

describe("load", () => {
  it("builds the first project from the kept clips in rank order on MEDIA 1", async () => {
    const { s, p } = await vod1Editor();
    const st = s.getState();
    expect(st.status).toBe("ready");
    expect(st.error).toBeNull();
    expect(st.clips.length).toBeGreaterThan(3);
    expect(st.vod?.id).toBeTruthy();
    const main = mainTrack(p());
    expect(main).toBeDefined();
    const onMain = p().items.filter((it) => it.trackId === main?.id) as MediaItem[];
    expect(onMain.map((it) => st.ctx.sources[it.clipId]?.name)).toEqual(["Funny_01", "Skill_02", "Skill_04"]);
    expect(onMain[0].start).toBe(0);
    expect(onMain[1].start).toBe(itemEnd(onMain[0]));
    expect(st.history.past).toEqual([]);
    expect(st.save).toEqual({ state: "saved", rev: 0 });
    // The first fit waits for the timeline to measure itself.
    expect(st.fitPending).toBe(true);
    s.getState().setViewport(800);
    expect(s.getState().fitPending).toBe(false);
    const shown = (projectFrames(p()) / p().fps) * s.getState().zoom;
    expect(shown).toBeLessThanOrEqual(800);
    expect(shown).toBeGreaterThan(700);
  });

  it("shows the empty state when the scan has no kept clips and no saved project", async () => {
    const { store } = await engine();
    const s = store();
    await s.getState().load(JOB_IDS.d);
    expect(s.getState().status).toBe("empty");
    expect(s.getState().apply((p) => ({ ...p, name: "x" }))).toBe(false);
  });

  it("shows the engine error for a scan it does not know", async () => {
    const { store } = await engine();
    const s = store();
    await s.getState().load("j_000000000000");
    expect(s.getState().status).toBe("error");
    expect(s.getState().error?.code).toBe("NOT_FOUND");
  });

  it("keeps the project, history and view when the same scan loads again", async () => {
    const { s, p } = await vod1Editor();
    s.getState().select([p().items[0].id]);
    s.getState().deleteSelection(false);
    s.getState().setViewport(900);
    const before = s.getState();
    await s.getState().load(JOB_IDS.vod1);
    const after = s.getState();
    expect(after.status).toBe("ready");
    expect(after.project).toBe(before.project);
    expect(after.history).toBe(before.history);
    expect(after.zoom).toBe(before.zoom);
  });
});

describe("apply, undo and redo", () => {
  it("records one undo step per change and none for an operation that changes nothing", async () => {
    const { s, p } = await vod1Editor();
    const first = p();
    expect(s.getState().apply((q) => q)).toBe(false);
    expect(s.getState().history.past).toHaveLength(0);
    s.getState().select([first.items[0].id]);
    s.getState().deleteSelection(false);
    expect(p().items).toHaveLength(first.items.length - 1);
    expect(s.getState().history.past).toHaveLength(1);
    expect(s.getState().selection).toEqual([]);
    s.getState().undo();
    expect(p()).toBe(first);
    expect(s.getState().history.future).toHaveLength(1);
    s.getState().redo();
    expect(p().items).toHaveLength(first.items.length - 1);
    s.getState().redo(); // nothing left to redo
    expect(s.getState().history.past).toHaveLength(1);
  });

  it("makes one undo step of quick changes with the same coalesce key", async () => {
    const { s, p, later } = await vod1Editor();
    const id = p().items[0].id;
    s.getState().setSpeed(id, 1.5, { coalesceKey: `speed:${id}` });
    later(COALESCE_MS - 100);
    s.getState().setSpeed(id, 2, { coalesceKey: `speed:${id}` });
    expect(s.getState().history.past).toHaveLength(1);
    expect((p().items[0] as MediaItem).speed).toBe(2);
    later(COALESCE_MS + 1);
    s.getState().setSpeed(id, 3, { coalesceKey: `speed:${id}` });
    expect(s.getState().history.past).toHaveLength(2);
    s.getState().setSpeed(id, 2.5); // no key: always its own step
    expect(s.getState().history.past).toHaveLength(3);
    s.getState().undo();
    s.getState().undo();
    s.getState().undo();
    expect((p().items[0] as MediaItem).speed).toBe(1);
  });

  it("keeps the playhead inside the project when it gets shorter", async () => {
    const { s, p } = await vod1Editor();
    s.getState().setPlayhead(projectFrames(p()));
    s.getState().select([p().items[2].id]);
    s.getState().deleteSelection(false);
    expect(s.getState().playhead).toBe(projectFrames(p()));
  });
});

describe("selection", () => {
  it("sets, adds and toggles, ignoring ids that do not exist", async () => {
    const { s, p } = await vod1Editor();
    const [a, b, c] = ids(p());
    s.getState().select([a, "nope"]);
    expect(s.getState().selection).toEqual([a]);
    s.getState().select([b], "add");
    expect(s.getState().selection).toEqual([a, b]);
    s.getState().select([a, c], "toggle");
    expect(s.getState().selection).toEqual([b, c]);
    s.getState().clearSelection();
    expect(s.getState().selection).toEqual([]);
  });

  it("selects everything except items on locked tracks", async () => {
    const { s, p } = await vod1Editor();
    s.getState().addTextAtPlayhead("hi");
    const text = p().items.find((it) => it.kind === "text");
    expect(text).toBeDefined();
    s.getState().setTrackFlag(text?.trackId ?? "", "locked", true);
    s.getState().selectAll();
    expect(s.getState().selection.sort()).toEqual(
      p()
        .items.filter((it) => it.kind === "media")
        .map((it) => it.id)
        .sort(),
    );
  });
});

describe("play clock", () => {
  it("moves the playhead fps frames per second, holds while buffering, rounds on pause", async () => {
    const { s, clock, p } = await vod1Editor();
    const fps = p().fps;
    s.getState().play();
    expect(s.getState().playing).toBe(true);
    clock.run(1000); // the first frame only starts the clock
    expect(s.getState().playhead).toBe(0);
    clock.run(1100);
    expect(s.getState().playhead).toBeCloseTo(0.1 * fps, 9);
    s.getState().setBuffering(true);
    clock.run(1300);
    expect(s.getState().playhead).toBeCloseTo(0.1 * fps, 9);
    s.getState().setBuffering(false);
    clock.run(9000); // a hidden window: never more than 0.25 s per frame
    expect(s.getState().playhead).toBeCloseTo(0.35 * fps, 9);
    s.getState().pause();
    expect(s.getState().playing).toBe(false);
    expect(s.getState().playhead).toBe(Math.round(0.35 * fps));
    expect(clock.pending()).toBe(0);
  });

  it("stops at the end and plays again from the start", async () => {
    const { s, clock, p } = await vod1Editor();
    const end = projectFrames(p());
    s.getState().setPlayhead(end - 2);
    s.getState().play();
    clock.run(0);
    clock.run(200);
    expect(s.getState().playhead).toBe(end);
    expect(s.getState().playing).toBe(false);
    s.getState().toggle();
    expect(s.getState().playing).toBe(true);
    expect(s.getState().playhead).toBe(0);
  });

  it("pages the view when the playing playhead leaves it", async () => {
    const { s, clock, p } = await vod1Editor();
    s.getState().setViewport(400);
    s.getState().setZoom(100, 0);
    expect(s.getState().scrollX).toBe(0);
    s.getState().play();
    let t = 0;
    clock.run(t);
    let paged = false;
    for (let i = 0; i < 24; i++) {
      t += 250;
      clock.run(t);
      const st = s.getState();
      const x = (st.playhead / p().fps) * st.zoom - st.scrollX;
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(400);
      if (st.scrollX > 0 && !paged) {
        paged = true;
        expect(x).toBeCloseTo(FOLLOW_MARGIN_PX, 6);
      }
    }
    expect(paged).toBe(true);
  });
});

describe("view", () => {
  it("zooms around a point and keeps the scroll inside the project plus a tail", async () => {
    const { s, p } = await vod1Editor();
    s.getState().setViewport(400);
    s.getState().setZoom(100, 0);
    s.getState().setZoom(200, 200);
    // 2 s sat under x = 200 at 100 px/s; it still does at 200 px/s.
    expect(s.getState().scrollX).toBe(200);
    s.getState().setScrollX(1e9);
    const max = (projectFrames(p()) / p().fps) * 200 + 400 * TAIL_SHARE - 400;
    expect(s.getState().scrollX).toBeCloseTo(max, 6);
    s.getState().setScrollX(-50);
    expect(s.getState().scrollX).toBe(0);
    s.getState().fit();
    expect(s.getState().scrollX).toBe(0);
    expect((projectFrames(p()) / p().fps) * s.getState().zoom).toBeLessThanOrEqual(400);
  });

  it("toggles snap", async () => {
    const { s } = await vod1Editor();
    expect(s.getState().snapOn).toBe(true);
    s.getState().toggleSnap();
    expect(s.getState().snapOn).toBe(false);
  });
});

describe("edits", () => {
  it("copies, pastes at the playhead, cuts and duplicates (new items become the selection)", async () => {
    const { s, p } = await vod1Editor();
    const [a] = ids(p());
    s.getState().select([a]);
    s.getState().copy();
    expect(s.getState().clipboard.map((it) => it.id)).toEqual([a]);
    s.getState().setPlayhead(projectFrames(p()));
    s.getState().paste();
    expect(p().items).toHaveLength(4);
    const pasted = s.getState().selection;
    expect(pasted).toHaveLength(1);
    expect(pasted[0]).not.toBe(a);
    s.getState().duplicate();
    expect(p().items).toHaveLength(5);
    s.getState().cut();
    expect(p().items).toHaveLength(4);
    expect(s.getState().clipboard).toHaveLength(1);
    expect(s.getState().history.past).toHaveLength(3);
  });

  it("splits the selected item under the playhead, or every item under it", async () => {
    const { s, p } = await vod1Editor();
    const first = p().items[0];
    const mid = first.start + Math.floor(first.dur / 2);
    s.getState().setPlayhead(mid);
    s.getState().select([p().items[2].id]); // not under the playhead: everything under it splits
    s.getState().splitAtPlayhead();
    expect(p().items).toHaveLength(4);
    expect(p().items.some((it) => it.start === mid)).toBe(true);
    expect(projectFrames(p())).toBe(itemEnd(p().items.reduce((x, y) => (itemEnd(y) > itemEnd(x) ? y : x))));
  });

  it("deletes with ripple on MEDIA 1", async () => {
    const { s, p } = await vod1Editor();
    const len = projectFrames(p());
    const second = p().items[1];
    s.getState().select([second.id]);
    s.getState().deleteSelection(false);
    expect(projectFrames(p())).toBe(len - second.dur);
    expect(p().items[1].start).toBe(itemEnd(p().items[0]));
  });

  it("adds text at the playhead, a clip at the end of MEDIA 1, and detaches a clip's sound", async () => {
    const { s, p } = await vod1Editor();
    s.getState().setPlayhead(45);
    s.getState().addTextAtPlayhead("GG");
    const text = p().items.find((it) => it.kind === "text");
    expect(text?.start).toBe(45);
    expect(s.getState().selection).toEqual([text?.id]);

    const len = projectFrames(p());
    const clip = s.getState().clips.find((c) => c.rank === 8);
    expect(clip).toBeDefined();
    s.getState().insertClip(clip?.id ?? "");
    const added = p().items.find((it) => it.id === s.getState().selection[0]) as MediaItem;
    expect(added.kind).toBe("media");
    expect(added.clipId).toBe(clip?.id);
    expect(added.start).toBe(len);

    s.getState().detachSound(added.id);
    const media = p().items.find((it) => it.id === added.id) as MediaItem;
    expect(media.muted).toBe(true);
    const audio = p().items.find((it) => it.kind === "audio");
    expect(audio).toMatchObject({ clipId: clip?.id, start: added.start, dur: added.dur });
  });

  it("starts over as one undo step", async () => {
    const { s, p } = await vod1Editor();
    const first = p();
    s.getState().addTextAtPlayhead("hi");
    s.getState().select([p().items[0].id]);
    s.getState().deleteSelection(false);
    const edited = p();
    s.getState().startOver();
    expect(p().items.map((it) => it.kind)).toEqual(first.items.map((it) => it.kind));
    expect(p().items).toHaveLength(first.items.length);
    expect(s.getState().selection).toEqual([]);
    expect(s.getState().history.past).toHaveLength(3);
    s.getState().undo();
    expect(p()).toBe(edited);
  });
});

describe("autosave", () => {
  it("saves the project and its undo history, and the next open restores both", async () => {
    const { s, p, c, store } = await vod1Editor({ saveDelayMs: 5 });
    s.getState().select([p().items[0].id]);
    s.getState().deleteSelection(false);
    expect(s.getState().save.state).toBe("dirty");
    await s.getState().flushSave();
    expect(s.getState().save).toMatchObject({ state: "saved", rev: 1 });
    const saved = await c.call("project.get", { job_id: JOB_IDS.vod1 });
    expect(saved.rev).toBe(1);
    expect((saved.project as Project).items).toHaveLength(2);

    const again = store();
    await again.getState().load(JOB_IDS.vod1);
    expect(again.getState().project).toEqual(p());
    expect(again.getState().history.past).toHaveLength(1);
    again.getState().undo();
    expect(again.getState().project?.items).toHaveLength(3);
  });

  it("saves the open project's last change before another scan opens", async () => {
    const { s, p, c } = await vod1Editor();
    s.getState().addTextAtPlayhead("last words");
    const edited = p();
    await s.getState().load(JOB_IDS.b);
    expect(s.getState().jobId).toBe(JOB_IDS.b);
    expect(s.getState().status).toBe("empty");
    expect(s.getState().history.past).toEqual([]);
    const saved = await c.call("project.get", { job_id: JOB_IDS.vod1 });
    expect(saved.project).toEqual(edited);
  });

  it("reports a failed save and retries it", async () => {
    let fail = true;
    const failures: (() => void)[] = [];
    const e = await engine();
    const s = e.store({
      saveDelayMs: 5,
      call: (cmd, args) => (cmd === "project.save" && fail ? Promise.reject(new Error("disk full")) : e.c.call(cmd, args)),
      onSaveError: (_err, retry) => failures.push(retry),
    });
    await s.getState().load(JOB_IDS.vod1);
    s.getState().addTextAtPlayhead("x");
    await s.getState().flushSave();
    expect(s.getState().save.state).toBe("error");
    expect(s.getState().save.error?.code).toBe("INTERNAL");
    expect(failures).toHaveLength(1);
    fail = false;
    failures[0]();
    await s.getState().flushSave();
    expect(s.getState().save).toMatchObject({ state: "saved", rev: 1 });
  });
});

/**
 * A fake engine on the real VOD #1 rows (10 kept clips): every job in `fpsByJob` is a scan of it
 * at that frame rate. Saves are kept in memory; `fail` makes project.save fail.
 */
function fixtureEngine(fpsByJob: Record<string, number> = { jA: 30, jB: 30 }) {
  const f = vod1();
  const copy = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const saved = new Map<string, { project: unknown; history: unknown; rev: number }>();
  const state = { fail: false };
  const call = (async (cmd: string, args: Record<string, unknown>) => {
    const job = args.job_id as string;
    switch (cmd) {
      case "clips.list":
        return { clips: copy(f.clips) };
      case "job.status":
        return { id: job, vod_id: `v_${job}`, status: "done" };
      case "vod.list":
        return { vods: Object.entries(fpsByJob).map(([j, fps]) => ({ ...copy(f.vod), id: `v_${j}`, fps_num: fps, fps_den: 1 })) };
      case "project.get": {
        const row = saved.get(job);
        return row ? { ...copy(row), updated_at: "x" } : { project: null, rev: 0, history: null, updated_at: null };
      }
      case "project.save": {
        if (state.fail) throw new EngineErr("INTERNAL", "err.internal");
        const rev = (saved.get(job)?.rev ?? 0) + 1;
        saved.set(job, { project: copy(args.project), history: copy(args.history ?? null), rev });
        return { rev, updated_at: "x" };
      }
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  }) as unknown as Caller;
  let ms = 0;
  const store = () => {
    const st = createEditorStore({ call, now: () => ms, frame: () => () => undefined, saveDelayMs: 1e9 });
    fixtureStores.push(st);
    return st;
  };
  return {
    store,
    saved,
    state,
    later: (dt: number) => {
      ms += dt;
    },
  };
}

describe("T2 review regressions", () => {
  it("a slider drag 1× → 4× → 1× leaves every VOD #1 clip as long as it was (LOGIC-1)", async () => {
    const e = fixtureEngine();
    const s = e.store();
    await s.getState().load("jA");
    const p0 = s.getState().project as Project;
    expect(p0.items).toHaveLength(10);
    const drag: number[] = [];
    for (let k = 21; k <= 80; k++) drag.push(k / 20);
    for (let k = 79; k >= 20; k--) drag.push(k / 20);
    for (const it of p0.items) {
      for (const v of drag) {
        e.later(20);
        s.getState().setSpeed(it.id, v, { coalesceKey: `speed:${it.id}` });
      }
      e.later(2000);
    }
    const p1 = s.getState().project as Project;
    expect(p1.items.map((it) => [it.id, it.dur])).toEqual(p0.items.map((it) => [it.id, it.dur]));
    expect(projectFrames(p1)).toBe(projectFrames(p0));
    expect(s.getState().history.past).toHaveLength(10); // one step per drag
  });

  it("text copied in a 60 fps scan keeps its seconds when pasted in a 30 fps scan (LOGIC-8)", async () => {
    const e = fixtureEngine({ j60: 60, j30: 30 });
    const s = e.store();
    await s.getState().load("j60");
    expect(s.getState().project?.fps).toBe(60);
    s.getState().addTextAtPlayhead("GG"); // TEXT_DEFAULT_S long at 60 fps
    const copied = s.getState().project?.items.find((it) => it.kind === "text") as TextItem;
    s.getState().copy();
    await s.getState().load("j30");
    s.getState().setPlayhead(0);
    s.getState().paste();
    const pasted = s.getState().project?.items.find((it) => it.kind === "text") as TextItem;
    expect(pasted.dur / 30).toBe(copied.dur / 60);
  });

  it("the first edit in another scan is its own undo step, even right after the same edit here (LOGIC-10)", async () => {
    const e = fixtureEngine();
    const s = e.store();
    await s.getState().load("jA");
    const id = (s.getState().project as Project).items[0].id;
    s.getState().setItemProps(id, { volume: 0.5 }, { coalesceKey: `vol:${id}` });
    await s.getState().load("jB");
    e.later(100); // well inside COALESCE_MS
    s.getState().setItemProps(id, { volume: 0.5 }, { coalesceKey: `vol:${id}` });
    expect(s.getState().history.past).toHaveLength(1);
    s.getState().undo();
    expect((s.getState().project?.items[0] as MediaItem).volume).toBe(1);
  });

  it("a failed save is not lost by switching scans: coming back shows it, and it saves (PERSIST-2)", async () => {
    const e = fixtureEngine();
    const s = e.store();
    await s.getState().load("jA");
    e.state.fail = true;
    s.getState().addTextAtPlayhead("keep me");
    await s.getState().flushSave();
    expect(s.getState().save.state).toBe("error");
    await s.getState().load("jB");
    await s.getState().load("jA");
    const texts = () => (s.getState().project as Project).items.filter((it) => it.kind === "text").map((it) => (it as TextItem).text);
    expect(texts()).toEqual(["keep me"]);
    expect(s.getState().save.state).toBe("dirty"); // not "Saved": nothing was stored yet
    expect(s.getState().history.past).toHaveLength(1); // and it can still be undone
    e.state.fail = false;
    await s.getState().flushSave();
    expect(s.getState().save.state).toBe("saved");
    expect((e.saved.get("jA")?.project as Project).items.some((it) => it.kind === "text")).toBe(true);
  });

  it("a scan left unsaved is saved by the next flush once the engine takes it again (PERSIST-2)", async () => {
    const e = fixtureEngine();
    const s = e.store();
    await s.getState().load("jA");
    e.state.fail = true;
    s.getState().addTextAtPlayhead("left behind");
    await s.getState().load("jB");
    expect(e.saved.has("jA")).toBe(false);
    e.state.fail = false;
    await s.getState().flushSave();
    expect((e.saved.get("jA")?.project as Project).items.filter((it) => it.kind === "text")).toHaveLength(1);
  });

  it("start over on an untouched project changes nothing: no undo step, still saved (LOGIC-9)", async () => {
    const { s, p } = await vod1Editor();
    const before = p();
    s.getState().startOver();
    expect(p()).toBe(before);
    expect(s.getState().history.past).toHaveLength(0);
    expect(s.getState().save.state).toBe("saved");
  });

  it("cut takes only what it can delete: a locked item stays, and so does the clipboard (LOGIC-13)", async () => {
    const { s, p } = await vod1Editor();
    const [a, b] = ids(p());
    s.getState().select([a]);
    s.getState().copy();
    s.getState().setTrackFlag(mainTrack(p())?.id as string, "locked", true);
    const before = p();
    s.getState().select([b]);
    s.getState().cut();
    expect(p()).toBe(before);
    expect(s.getState().clipboard.map((it) => it.id)).toEqual([a]);
    // With a text beside it, only the text is cut.
    s.getState().setPlayhead(0);
    s.getState().addTextAtPlayhead("cut me");
    const textId = s.getState().selection[0];
    s.getState().select([b, textId]);
    s.getState().cut();
    expect(s.getState().clipboard.map((it) => it.id)).toEqual([textId]);
    expect(ids(p())).toContain(b);
    expect(ids(p())).not.toContain(textId);
  });

  it("insertClip says when nothing was added (MEDIA 1 locked) (LOGIC-2)", async () => {
    const { s, p } = await vod1Editor();
    const clip = s.getState().clips.find((c) => c.rank === 8);
    s.getState().setTrackFlag(mainTrack(p())?.id as string, "locked", true);
    const before = p();
    expect(s.getState().insertClip(clip?.id ?? "")).toBeNull();
    expect(p()).toBe(before);
    s.getState().setTrackFlag(mainTrack(p())?.id as string, "locked", false);
    const id = s.getState().insertClip(clip?.id ?? "");
    expect(id).not.toBeNull();
    expect(p().items.some((it) => it.id === id)).toBe(true);
  });

  it("split says when nothing can split, so the buttons can be disabled (LOGIC-3)", async () => {
    const { s, p } = await vod1Editor();
    s.getState().setPlayhead(projectFrames(p()));
    expect(canSplitAtPlayhead(s.getState())).toBe(false);
    const before = p();
    expect(s.getState().splitAtPlayhead()).toBe(false);
    expect(p()).toBe(before);
    s.getState().setPlayhead(p().items[0].start + 2); // within the minimum length of a cut
    expect(canSplitAtPlayhead(s.getState())).toBe(false);
    s.getState().setPlayhead(p().items[0].start + 100);
    expect(canSplitAtPlayhead(s.getState())).toBe(true);
    expect(s.getState().splitAtPlayhead()).toBe(true);
    expect(p().items).toHaveLength(before.items.length + 1);
  });

  it("a big project keeps saving: the history gets only the room the project leaves (PERSIST-1)", async () => {
    for (const n of [380, 420]) {
      const { s, t } = await vod1Editor();
      let big = s.getState().project as Project;
      for (let k = 0; k < n; k++) big = addText(big, k * 100, "ك".repeat(500)).project;
      s.getState().apply(() => big);
      s.getState().setAspect("9x16"); // one more step: the history now holds `big`
      await s.getState().flushSave();
      expect(s.getState().save.state, `n=${n}`).toBe("saved");
      const line = t.sent.filter((l) => l.includes('"cmd":"project.save"')).pop() as string;
      expect(new TextEncoder().encode(line).length, `n=${n}`).toBeLessThanOrEqual(SAVE_BYTES);
    }
  });

  it("an unreadable saved project is kept as a backup and the user is told (PERSIST-3)", async () => {
    const e = await engine();
    const job = JOB_IDS.vod1;
    const damaged = { v: 1, jobId: job, vodId: "v_1", fps: 30, aspect: "16x9", tracks: [], items: [], nextId: 1, futureField: true };
    await e.c.call("project.save", { job_id: job, project: damaged });
    const s = e.store({ saveDelayMs: 5 });
    await s.getState().load(job);
    expect(s.getState().status).toBe("ready");
    expect(s.getState().notice).toBe("rebuilt");
    expect(s.getState().project?.items.length).toBeGreaterThan(0); // rebuilt from the kept clips
    s.getState().addTextAtPlayhead("x");
    await s.getState().flushSave();
    const saves = () => e.t.sent.filter((l) => l.includes('"cmd":"project.save"')).map((l) => JSON.parse(l).args);
    expect(saves().at(-1)?.backup).toBe(true);
    expect(e.t.projectBackups(job).map((b) => b.project)).toEqual([damaged]);
    s.getState().clearNotice();
    expect(s.getState().notice).toBeNull();
    s.getState().addTextAtPlayhead("y");
    await s.getState().flushSave();
    expect(saves().at(-1)?.backup).toBeUndefined(); // one backup, then plain saves
    expect(e.t.projectBackups(job)).toHaveLength(1);
  });
});
