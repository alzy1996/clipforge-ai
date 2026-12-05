import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Lang } from "../i18n/format";
import { translate } from "../i18n/i18n";
import { stripIsolates, type MessageParams } from "../i18n/message";
import { emptyExport, useApp, type ActiveBatch } from "../state/store";
import * as store from "./store";
import type { UpdateState } from "./updater";
import tauriConf from "../../src-tauri/tauri.conf.json";
import { SETUP_URL, TopBarUpdateButton, UPDATE_HOST, UpdatesPanel, buttonClick } from "./UpdatesUi";
import { busyReason, settingsView, topBarView, type BusyReason, type UpdateButton, type UpdatesUiState } from "./view";

const m = vi.hoisted(() => ({
  enabled: vi.fn(() => true),
  check: vi.fn(),
  download: vi.fn(),
  install: vi.fn(),
  isTauri: vi.fn(() => false),
  getVersion: vi.fn(async () => "0.1.42"),
}));
// The updater module is mocked: no plugin, no engine, no network. reduceUpdate / IDLE stay real.
vi.mock("./updater", async (importOriginal) => {
  const real = await importOriginal<typeof import("./updater")>();
  return { ...real, updatesEnabled: m.enabled, checkForUpdate: m.check, downloadUpdate: m.download, installDownloaded: m.install };
});
vi.mock("../engine", () => ({ engine: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: m.isTauri }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: m.getVersion }));


const tFor = (lang: Lang) => (key: string, params?: MessageParams) => stripIsolates(translate(lang, key, params));
const tEn = tFor("en");

function ui(patch: Partial<UpdatesUiState> = {}): UpdatesUiState {
  return {
    enabled: true,
    state: { status: "idle" },
    failedAt: null,
    target: "0.1.43",
    version: "0.1.42",
    autoChecked: false,
    ...patch,
  };
}

const AVAILABLE: UpdateState = { status: "available", version: "0.1.43", notes: "" };
const noJobs = { activeJobs: {}, jobStatus: {}, exports: {}, models: {} };
const RUNNING_EXPORT: ActiveBatch = { state: "running", queuePos: 0, filesDone: 0, filesTotal: 1, overallPct: 0, keys: [] };
const MODEL = (phase: "downloading" | "cancelling" | "done" | "failed" | "paused") => ({ doneBytes: 1, totalBytes: 2, pct: 50, phase });

function renderPanel(u: UpdatesUiState, busy: BusyReason = null, lang: Lang = "en"): string {
  const none = () => undefined;
  return stripIsolates(
    renderToStaticMarkup(
      createElement(UpdatesPanel, { view: settingsView(u, busy), version: u.version, t: tFor(lang), onCheck: none, onRetry: none, onInstall: none }),
    ),
  );
}

function renderTop(u: UpdatesUiState, lang: Lang = "en"): string {
  return stripIsolates(renderToStaticMarkup(createElement(TopBarUpdateButton, { view: topBarView(u)!, t: tFor(lang), onOpen: () => undefined })));
}

/** Every element in a React tree (props included: Banner's `actions`), without rendering it. */
function elements(node: ReactNode, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) for (const n of node) elements(n as ReactNode, out);
  else if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    out.push(props);
    for (const v of Object.values(props)) elements(v as ReactNode, out);
  }
  return out;
}

/** The number of <button> tags, and of primary ones. */
const buttons = (html: string) => ({ all: (html.match(/<button/g) ?? []).length, primary: (html.match(/btn-primary/g) ?? []).length });
/** The attributes of the button whose text includes `label`. */
function buttonWith(html: string, label: string): string {
  const b = [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].find((x) => x[2].includes(label));
  expect(b, `a button "${label}" in ${html}`).toBeTruthy();
  return b![1];
}

beforeEach(() => {
  m.enabled.mockReturnValue(true);
  m.check.mockReset();
  m.download.mockReset();
  m.install.mockReset();
  m.isTauri.mockReturnValue(false);
  store.setUpdatesDriver(null);
  store.useUpdates.setState(store.initialUpdatesUi(), true);
  useApp.setState({ activeJobs: {}, jobStatus: {}, exports: {}, models: {}, screen: "home" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("busyReason (read from the app store, no engine call)", () => {
  it("is null with nothing running", () => {
    expect(busyReason(noJobs)).toBeNull();
    expect(busyReason({ ...noJobs, jobStatus: { j1: "done", j2: "interrupted" } })).toBeNull();
  });

  it("is scan while a scan runs or waits in the queue", () => {
    expect(busyReason({ ...noJobs, activeJobs: { j1: true } })).toBe("scan");
    expect(busyReason({ ...noJobs, jobStatus: { j1: "queued" } })).toBe("scan");
    expect(busyReason({ ...noJobs, jobStatus: { j1: "running" } })).toBe("scan");
  });

  it("is export while an export batch runs", () => {
    const running = { ...emptyExport("j1"), active: { b1: { state: "running", queuePos: 0, filesDone: 0, filesTotal: 2, overallPct: 10, keys: [] } } };
    expect(busyReason({ ...noJobs, exports: { j1: running } })).toBe("export");
    expect(busyReason({ ...noJobs, exports: { j1: emptyExport("j1") } })).toBeNull();
  });

  it("is models while an AI model downloads or is being cancelled (installing stops the engine)", () => {
    expect(busyReason({ ...noJobs, models: { whisper: MODEL("downloading") } })).toBe("models");
    expect(busyReason({ ...noJobs, models: { whisper: MODEL("cancelling") } })).toBe("models");
    for (const phase of ["done", "failed", "paused"] as const) expect(busyReason({ ...noJobs, models: { whisper: MODEL(phase) } })).toBeNull();
  });
});

describe("settingsView", () => {
  it("off: the version, how to get the newest version, the installer address; no button, no network line", () => {
    const v = settingsView(ui({ enabled: false }), null);
    expect(v).toMatchObject({ kind: "off", line: { key: "updates.off" }, button: null, privacy: false, bar: null, setupUrl: true });
  });

  it("idle and up to date: one secondary Check for updates", () => {
    for (const state of [{ status: "idle" }, { status: "upToDate" }] as UpdateState[]) {
      const v = settingsView(ui({ state }), null);
      expect(v.button).toEqual({ kind: "check", label: { key: "action.checkUpdates" }, primary: false, disabled: false });
      expect(v).toMatchObject({ privacy: true, setupUrl: false, hint: null });
    }
    expect(settingsView(ui({ state: { status: "upToDate" } }), null).line.key).toBe("updates.upToDate");
  });

  it("checking: the Check button waits; the status line has the spinner", () => {
    const v = settingsView(ui({ state: { status: "checking" } }), null);
    expect(v.line.key).toBe("updates.checking");
    expect(v.button).toMatchObject({ kind: "check", disabled: true });
  });

  it("available: Install update <version> is the primary button", () => {
    const v = settingsView(ui({ state: AVAILABLE }), null);
    expect(v.line).toEqual({ key: "updates.available", params: { version: "0.1.43" } });
    expect(v.button).toEqual({ kind: "install", label: { key: "action.installUpdate", params: { version: "0.1.43" } }, primary: true, disabled: false });
    expect(v.reason).toBeNull();
  });

  it("a scan, an export or a model download makes Install wait, and says why", () => {
    expect(settingsView(ui({ state: AVAILABLE }), "scan")).toMatchObject({ button: { kind: "install", disabled: true }, reason: { key: "updates.busy.scan" } });
    expect(settingsView(ui({ state: AVAILABLE }), "export")).toMatchObject({ button: { disabled: true }, reason: { key: "updates.busy.export" } });
    expect(settingsView(ui({ state: AVAILABLE }), "models")).toMatchObject({ button: { disabled: true }, reason: { key: "updates.busy.models" } });
  });

  it("downloading: the percent and the bar; the same button stays (waiting) so focus is kept", () => {
    const v = settingsView(ui({ state: { status: "downloading", pct: 42 } }), null);
    expect(v.bar).toBe(42);
    expect(v.button).toMatchObject({ kind: "install", disabled: true, primary: true });
    expect(v.hint).toEqual({ key: "updates.restartHint" });
    expect(tEn(v.line.key, v.line.params)).toBe("Downloading update 0.1.43 – 42\u202f%");
    const unknown = settingsView(ui({ state: { status: "downloading", pct: null } }), null);
    expect(unknown).toMatchObject({ bar: null, line: { key: "updates.downloadingNoSize" } });
  });

  it("downloaded: Restart and install, waiting with the reason while work runs", () => {
    const v = settingsView(ui({ state: { status: "downloaded" } }), null);
    expect(v).toMatchObject({ kind: "downloaded", line: { key: "updates.downloaded", params: { version: "0.1.43" } }, bar: null, reason: null });
    expect(v.button).toEqual({ kind: "restart", label: { key: "action.restartInstall" }, primary: true, disabled: false });
    expect(settingsView(ui({ state: { status: "downloaded" } }), "export")).toMatchObject({ button: { kind: "restart", disabled: true }, reason: { key: "updates.busy.export" } });
  });

  it("installing: ClipForge restarts by itself; the button stays, waiting", () => {
    const v = settingsView(ui({ state: { status: "installing" } }), null);
    expect(tEn(v.line.key)).toBe("Installing the update. ClipForge restarts by itself.");
    expect(v.button).toMatchObject({ kind: "restart", disabled: true });
  });

  it("errors: offline or other, from the check or the install, each with Try again", () => {
    const cases: [UpdatesUiState["failedAt"], "offline" | "other", string][] = [
      ["check", "offline", "updates.err.checkOffline"],
      ["check", "other", "updates.err.check"],
      ["install", "offline", "updates.err.downloadOffline"],
      ["install", "other", "updates.err.install"],
    ];
    for (const [failedAt, kind, key] of cases) {
      const v = settingsView(ui({ state: { status: "error", kind }, failedAt }), null);
      expect(v.line.key).toBe(key);
      expect(v.button).toMatchObject({ kind: "retry", label: { key: "action.tryAgain" }, primary: false, disabled: false });
      // A failed install also says what to do when it keeps failing, with the installer address.
      expect(v.hint).toEqual(failedAt === "install" ? { key: "updates.reinstallHint" } : null);
      expect(v.setupUrl).toBe(failedAt === "install");
    }
    expect(tEn("updates.err.checkOffline")).toBe("Could not check. Are you online?");
  });

  it("every state but off has a button, so keyboard focus is never lost", () => {
    const states: UpdateState[] = [
      { status: "idle" },
      { status: "checking" },
      { status: "upToDate" },
      AVAILABLE,
      { status: "downloading", pct: 3 },
      { status: "downloaded" },
      { status: "installing" },
      { status: "error", kind: "other" },
    ];
    for (const state of states) expect(settingsView(ui({ state, failedAt: "install" }), "scan").button).not.toBeNull();
  });
});

describe("Settings > Updates (rendered)", () => {
  it("shows the version, the state and where it checks, in English and Arabic", () => {
    const html = renderPanel(ui({ state: { status: "upToDate" } }));
    expect(html).toContain("Current version");
    expect(html).toContain("0.1.42");
    expect(html).toContain("You have the latest version.");
    expect(html).toContain("Checks github.com for a new version. Your videos never leave your PC.");
    expect(buttonWith(html, "Check for updates")).not.toContain("disabled");
    expect(buttonWith(html, "Check for updates")).toContain('id="upd-action"'); // the top-bar button focuses it
    const ar = renderPanel(ui({ state: { status: "upToDate" } }), null, "ar");
    expect(ar).toContain("الإصدار الحالي");
    expect(ar).toContain("لديك أحدث إصدار.");
    expect(ar).toContain("البحث عن تحديثات");
    expect(ar).toContain("يبحث ClipForge في github.com عن إصدار جديد.");
  });

  it("off: how to get the newest version and the permanent installer address, no button", () => {
    const html = renderPanel(ui({ enabled: false }));
    expect(html).toContain("This copy of ClipForge cannot update itself. Download the newest version from the address below.");
    expect(html).toContain(SETUP_URL);
    expect(html).toContain("0.1.42");
    expect(buttons(html).all).toBe(0);
    expect(html).not.toContain("Checks github.com");
    expect(renderPanel(ui({ enabled: false }), null, "ar")).toContain("نزّل أحدث إصدار من العنوان أدناه");
  });

  it("available: one primary button, Install update 0.1.43", () => {
    const html = renderPanel(ui({ state: AVAILABLE }));
    expect(html).toContain("Update 0.1.43 is available");
    expect(buttons(html)).toEqual({ all: 1, primary: 1 });
    expect(buttonWith(html, "Install update 0.1.43")).not.toContain("disabled");
    expect(renderPanel(ui({ state: AVAILABLE }), null, "ar")).toContain("تثبيت التحديث 0.1.43");
  });

  it("a running scan makes Install wait: aria-disabled (still focusable), with the reason", () => {
    const html = renderPanel(ui({ state: AVAILABLE }), "scan");
    const b = buttonWith(html, "Install update 0.1.43");
    expect(b).toContain('aria-disabled="true"');
    expect(b).not.toMatch(/\sdisabled=""/);
    expect(b).toContain('aria-describedby="upd-reason-settings"');
    expect(html).toMatch(/id="upd-reason-settings"[^>]*>Waits for the scan to finish</);
    expect(renderPanel(ui({ state: AVAILABLE }), "scan", "ar")).toContain("ينتظر حتى ينتهي التحليل");
    expect(renderPanel(ui({ state: AVAILABLE }), "export")).toContain("Waits for the export to finish");
    expect(renderPanel(ui({ state: AVAILABLE }), "models")).toContain("Waits for the AI model download to finish");
  });

  it("checking, downloading, downloaded, installing and the errors", () => {
    const checking = renderPanel(ui({ state: { status: "checking" } }));
    expect(checking).toContain("Checking for updates…");
    expect(buttonWith(checking, "Check for updates")).toContain('aria-disabled="true"');
    expect((checking.match(/class="spin"/g) ?? []).length).toBe(1);
    const dl = renderPanel(ui({ state: { status: "downloading", pct: 42 } }));
    expect(dl).toContain("Downloading update 0.1.43 – 42\u202f%");
    expect(dl).toContain('role="progressbar"');
    expect(dl).toContain('aria-valuenow="42"');
    expect(dl).toContain("When the download ends, ClipForge restarts to install it.");
    expect(buttonWith(dl, "Install update 0.1.43")).toContain('aria-disabled="true"');
    const ar = renderPanel(ui({ state: { status: "downloading", pct: 42 } }), null, "ar");
    expect(ar).toContain("جارٍ تنزيل التحديث 0.1.43 – 42\u202f%");
    const done = renderPanel(ui({ state: { status: "downloaded" } }));
    expect(done).toContain("Update 0.1.43 is downloaded and ready to install");
    expect(buttons(done)).toEqual({ all: 1, primary: 1 });
    expect(buttonWith(done, "Restart and install")).not.toContain("aria-disabled");
    expect(renderPanel(ui({ state: { status: "downloaded" } }), null, "ar")).toContain("إعادة التشغيل والتثبيت");
    expect(renderPanel(ui({ state: { status: "installing" } }))).toContain("ClipForge restarts by itself.");
    const off = renderPanel(ui({ state: { status: "error", kind: "offline" }, failedAt: "check" }));
    expect(off).toContain("Could not check. Are you online?");
    expect(buttonWith(off, "Try again")).not.toContain("disabled");
    expect(off).not.toContain(SETUP_URL);
    const failed = renderPanel(ui({ state: { status: "error", kind: "other" }, failedAt: "install" }));
    expect(failed).toContain("Could not install the update.");
    expect(failed).toContain("If this keeps happening, download ClipForge again from the address below and run it. Your AI models stay.");
    expect(failed).toContain(SETUP_URL);
  });

  it("the installer address is the updater endpoint's repository (tauri.conf.json)", () => {
    const endpoint: string = tauriConf.plugins.updater.endpoints[0];
    const repo = (u: string) => new URL(u).pathname.split("/").slice(1, 3).join("/");
    expect(new URL(SETUP_URL).host).toBe(UPDATE_HOST);
    expect(new URL(endpoint).host).toBe(UPDATE_HOST);
    expect(repo(SETUP_URL)).toBe(repo(endpoint));
    expect(SETUP_URL).toMatch(/\/releases\/latest\/download\/ClipForge-Setup\.exe$/);
  });
});

describe("the Settings button's click", () => {
  const on = () => ({ onCheck: vi.fn(), onRetry: vi.fn(), onInstall: vi.fn() });
  const btn = (kind: UpdateButton["kind"], disabled = false): UpdateButton => ({ kind, label: { key: "x" }, primary: false, disabled });

  it("calls the action for its kind", () => {
    const h = on();
    buttonClick(btn("check"), h)({ detail: 1 });
    buttonClick(btn("retry"), h)({ detail: 1 });
    buttonClick(btn("install"), h)({ detail: 1 });
    buttonClick(btn("restart"), h)({ detail: 0 }); // the keyboard (Enter, Space) clicks with detail 0
    expect([h.onCheck.mock.calls.length, h.onRetry.mock.calls.length, h.onInstall.mock.calls.length]).toEqual([1, 1, 2]);
  });

  it("a waiting button does nothing", () => {
    const h = on();
    for (const kind of ["check", "retry", "install", "restart"] as const) buttonClick(btn(kind, true), h)({ detail: 1 });
    expect([h.onCheck, h.onRetry, h.onInstall].every((f) => f.mock.calls.length === 0)).toBe(true);
  });

  it("the second click of a double-click on Check never starts an install", () => {
    const h = on();
    buttonClick(btn("check"), h)({ detail: 1 }); // Check finds the update: the button turns into Install
    buttonClick(btn("install"), h)({ detail: 2 }); // the second click lands on Install
    buttonClick(btn("restart"), h)({ detail: 2 });
    expect(h.onCheck).toHaveBeenCalledTimes(1);
    expect(h.onInstall).not.toHaveBeenCalled();
  });
});

describe("the top-bar update button", () => {
  it("shows only while there is an update to act on or to follow", () => {
    expect(topBarView(ui({ state: AVAILABLE }))).toEqual({ kind: "available", label: { key: "updates.top.available" }, tone: "default" });
    expect(topBarView(ui({ state: { status: "downloading", pct: 7 } }))).toMatchObject({ label: { key: "updates.top.downloading", params: { pct: "7\u202f%" } } });
    expect(topBarView(ui({ state: { status: "downloading", pct: null } }))).toMatchObject({ label: { key: "updates.top.downloadingNoSize" } });
    expect(topBarView(ui({ state: { status: "downloaded" } }))).toMatchObject({ kind: "downloaded", label: { key: "updates.top.ready" } });
    expect(topBarView(ui({ state: { status: "installing" } }))).toMatchObject({ label: { key: "updates.top.installing" } });
    expect(topBarView(ui({ state: { status: "error", kind: "other" }, failedAt: "install" }))).toMatchObject({ label: { key: "updates.top.failed" }, tone: "error" });
    for (const state of [{ status: "idle" }, { status: "checking" }, { status: "upToDate" }] as UpdateState[]) expect(topBarView(ui({ state }))).toBeNull();
    expect(topBarView(ui({ state: { status: "error", kind: "offline" }, failedAt: "check" }))).toBeNull();
    expect(topBarView(ui({ state: AVAILABLE, enabled: false }))).toBeNull();
  });

  it("is one ghost button (the screen's primary button stays its own), in English and Arabic", () => {
    const html = renderTop(ui({ state: AVAILABLE }));
    expect(buttons(html)).toEqual({ all: 1, primary: 0 });
    expect(buttonWith(html, "Update available")).toContain("btn-ghost");
    expect(renderTop(ui({ state: { status: "downloading", pct: 42 } }))).toContain("Downloading update – 42\u202f%");
    expect(renderTop(ui({ state: { status: "downloaded" } }))).toContain("Update ready to install");
    expect(renderTop(ui({ state: { status: "installing" } }))).toContain('class="spin"');
    expect(renderTop(ui({ state: { status: "error", kind: "other" }, failedAt: "install" }))).toContain("text-error-text");
    expect(renderTop(ui({ state: AVAILABLE }), "ar")).toContain("يتوفر تحديث");
    expect(renderTop(ui({ state: { status: "downloaded" } }), "ar")).toContain("التحديث جاهز للتثبيت");
  });

  it("opens Settings > Updates", () => {
    const onOpen = vi.fn();
    const tree = TopBarUpdateButton({ view: topBarView(ui({ state: AVAILABLE }))!, t: tEn, onOpen });
    (elements(tree).find((p) => typeof p.onClick === "function")!.onClick as () => void)();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("update store", () => {
  const S = () => store.useUpdates.getState();
  const top = () => topBarView(S());
  const MB = { activeJobs: {}, jobStatus: {}, exports: {}, models: {} };

  /** A download the test finishes by hand; `during` runs after the first progress report. */
  function slowDownload() {
    let finish: (s: UpdateState) => void = () => undefined;
    m.download.mockImplementation((onProgress: (p: number | null) => void) => {
      onProgress(0);
      onProgress(60);
      return new Promise<UpdateState>((r) => (finish = r));
    });
    return { finish: (s: UpdateState = { status: "downloaded" }) => finish(s) };
  }

  it("checks automatically once per app start, 5 s after the app has booted", async () => {
    vi.useFakeTimers();
    m.check.mockResolvedValue(AVAILABLE);
    const cancel = store.scheduleAutoCheck();
    await vi.advanceTimersByTimeAsync(store.AUTO_CHECK_DELAY_MS - 1);
    expect(m.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(m.check).toHaveBeenCalledTimes(1);
    expect(S().state).toEqual(AVAILABLE);
    expect(top()).toMatchObject({ kind: "available" });
    cancel();
    store.scheduleAutoCheck();
    await vi.advanceTimersByTimeAsync(store.AUTO_CHECK_DELAY_MS * 2);
    expect(m.check).toHaveBeenCalledTimes(1);
  });

  it("a cleanup before the 5 s cancels it; it runs when scheduled again", async () => {
    vi.useFakeTimers();
    m.check.mockResolvedValue({ status: "upToDate" });
    store.scheduleAutoCheck()();
    await vi.advanceTimersByTimeAsync(store.AUTO_CHECK_DELAY_MS * 2);
    expect(m.check).not.toHaveBeenCalled();
    store.scheduleAutoCheck();
    await vi.advanceTimersByTimeAsync(store.AUTO_CHECK_DELAY_MS);
    expect(m.check).toHaveBeenCalledTimes(1);
    expect(S().state).toEqual({ status: "upToDate" });
    expect(top()).toBeNull();
  });

  it("the automatic check is silent on any error or offline", async () => {
    for (const kind of ["offline", "other"] as const) {
      store.useUpdates.setState(store.initialUpdatesUi(), true);
      m.check.mockResolvedValueOnce({ status: "error", kind });
      await store.autoCheck();
      expect(S()).toMatchObject({ state: { status: "idle" }, failedAt: null });
      expect(top()).toBeNull();
    }
  });

  it("does nothing when updates are off (demo, unsigned build)", async () => {
    store.useUpdates.setState({ enabled: false });
    store.scheduleAutoCheck();
    await store.autoCheck();
    await store.checkForUpdates();
    await store.installUpdate();
    await store.restartAndInstall();
    await store.retryUpdate();
    expect(m.check).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
    expect(m.install).not.toHaveBeenCalled();
    expect(S().state).toEqual({ status: "idle" });
  });

  it("Check for updates shows its error, and Try again checks again (only checks)", async () => {
    m.check.mockResolvedValueOnce({ status: "error", kind: "offline" });
    const run = store.checkForUpdates();
    expect(S().state).toEqual({ status: "checking" });
    await run;
    expect(S()).toMatchObject({ state: { status: "error", kind: "offline" }, failedAt: "check" });
    expect(top()).toBeNull(); // a failed check shows only in Settings
    m.check.mockResolvedValueOnce(AVAILABLE);
    await store.retryUpdate();
    expect(S()).toMatchObject({ state: AVAILABLE, failedAt: null, target: "0.1.43" });
    expect(m.download).not.toHaveBeenCalled();
  });

  it("a second Check while one runs does nothing", async () => {
    let answer: (s: UpdateState) => void = () => undefined;
    m.check.mockReturnValueOnce(new Promise<UpdateState>((r) => (answer = r)));
    const first = store.checkForUpdates();
    await store.checkForUpdates();
    expect(m.check).toHaveBeenCalledTimes(1);
    answer({ status: "upToDate" });
    await first;
    expect(S().state).toEqual({ status: "upToDate" });
  });

  it("a scan, an export or a model download running: Install is refused (no download starts)", async () => {
    m.check.mockResolvedValue(AVAILABLE);
    await store.checkForUpdates();
    const running = [
      { ...MB, activeJobs: { j_1: true as const } },
      { ...MB, jobStatus: { j_1: "queued" as const } },
      { ...MB, exports: { j_1: { ...emptyExport("j_1"), active: { b: RUNNING_EXPORT } } } },
      { ...MB, models: { whisper: MODEL("downloading") } },
    ];
    for (const jobs of running) {
      useApp.setState(jobs);
      await store.installUpdate();
    }
    expect(m.download).not.toHaveBeenCalled();
    expect(m.install).not.toHaveBeenCalled();
    expect(S().state).toEqual(AVAILABLE);
  });

  it("Install: downloading N %, downloaded, then installing when nothing runs", async () => {
    m.check.mockResolvedValue(AVAILABLE);
    await store.checkForUpdates();
    const seen: string[] = [];
    const off = store.useUpdates.subscribe((u, prev) => {
      if (u.state !== prev.state) seen.push(u.state.status === "downloading" ? `downloading ${u.state.pct}` : u.state.status);
    });
    m.download.mockImplementation(async (onProgress: (p: number | null) => void) => {
      onProgress(0);
      onProgress(50);
      onProgress(100);
      return { status: "downloaded" };
    });
    m.install.mockResolvedValue({ status: "installing" });
    await store.installUpdate();
    off();
    expect(seen).toEqual(["downloading 0", "downloading 50", "downloading 100", "downloaded", "installing"]);
    expect(m.install).toHaveBeenCalledTimes(1);
    expect(S().state).toEqual({ status: "installing" });
    expect(settingsView(S(), null).line).toEqual({ key: "updates.installing" });
  });

  it("a job that starts during the download: the update waits as downloaded; nothing is stopped or installed", async () => {
    m.check.mockResolvedValue(AVAILABLE);
    await store.checkForUpdates();
    const dl = slowDownload();
    const run = store.installUpdate();
    expect(S().state).toEqual({ status: "downloading", pct: 60 });
    // The user starts a scan while the update downloads (Install itself checked before it began).
    useApp.setState({ activeJobs: { j_9: true } });
    dl.finish();
    await run;
    expect(m.install).not.toHaveBeenCalled(); // installDownloaded stops the engine: never called
    expect(S().state).toEqual({ status: "downloaded" });
    expect(settingsView(S(), busyReason(useApp.getState()))).toMatchObject({ button: { kind: "restart", disabled: true }, reason: { key: "updates.busy.scan" } });
    expect(top()).toMatchObject({ kind: "downloaded" });
    // Clicking Restart and install while the scan runs still does nothing.
    await store.restartAndInstall();
    await store.installUpdate();
    expect(m.install).not.toHaveBeenCalled();
    // A check would forget the download: refused.
    await store.checkForUpdates();
    expect(m.check).toHaveBeenCalledTimes(1);
    // The scan ends: Restart and install installs, without downloading again.
    useApp.setState({ activeJobs: {} });
    m.install.mockResolvedValue({ status: "installing" });
    await store.restartAndInstall();
    expect(m.install).toHaveBeenCalledTimes(1);
    expect(m.download).toHaveBeenCalledTimes(1);
    expect(S().state).toEqual({ status: "installing" });
  });

  it("a model download or an export that starts during the download makes it wait too", async () => {
    const starts: Partial<ReturnType<typeof useApp.getState>>[] = [
      { models: { whisper: MODEL("downloading") } },
      { exports: { j_1: { ...emptyExport("j_1"), active: { b: RUNNING_EXPORT } } } },
    ];
    for (const patch of starts) {
      store.useUpdates.setState(store.initialUpdatesUi(), true);
      useApp.setState({ ...MB });
      m.check.mockResolvedValue(AVAILABLE);
      await store.checkForUpdates();
      const dl = slowDownload();
      const run = store.installUpdate();
      useApp.setState(patch);
      dl.finish();
      await run;
      expect(S().state).toEqual({ status: "downloaded" });
    }
    expect(m.install).not.toHaveBeenCalled();
  });

  it("with the editor open the update waits after the download (its last changes may not be saved yet)", async () => {
    m.check.mockResolvedValue(AVAILABLE);
    await store.checkForUpdates();
    m.download.mockResolvedValue({ status: "downloaded" });
    useApp.setState({ screen: "editor" });
    await store.installUpdate();
    expect(S().state).toEqual({ status: "downloaded" });
    expect(m.install).not.toHaveBeenCalled();
  });

  it("a failed download shows its error in Settings and the top bar; Try again checks and installs in one click", async () => {
    m.check.mockResolvedValue(AVAILABLE);
    await store.autoCheck();
    m.download.mockImplementationOnce(async (onProgress: (p: number | null) => void) => {
      onProgress(30);
      return { status: "error", kind: "offline" };
    });
    await store.installUpdate();
    expect(S()).toMatchObject({ state: { status: "error", kind: "offline" }, failedAt: "install" });
    expect(top()).toMatchObject({ tone: "error", label: { key: "updates.top.failed" } });
    expect(m.install).not.toHaveBeenCalled();
    m.download.mockResolvedValue({ status: "downloaded" });
    m.install.mockResolvedValue({ status: "installing" });
    await store.retryUpdate();
    expect(m.check).toHaveBeenCalledTimes(2);
    expect(m.download).toHaveBeenCalledTimes(2);
    expect(m.install).toHaveBeenCalledTimes(1);
    expect(S().state).toEqual({ status: "installing" });
  });

  it("a failed install shows its error, the reinstall hint, and Try again installs again", async () => {
    m.check.mockResolvedValue(AVAILABLE);
    await store.checkForUpdates();
    m.download.mockResolvedValue({ status: "downloaded" });
    m.install.mockResolvedValueOnce({ status: "error", kind: "other" });
    await store.installUpdate();
    expect(S()).toMatchObject({ state: { status: "error", kind: "other" }, failedAt: "install" });
    expect(settingsView(S(), null)).toMatchObject({ hint: { key: "updates.reinstallHint" }, setupUrl: true, button: { kind: "retry" } });
    m.install.mockResolvedValueOnce({ status: "installing" });
    await store.retryUpdate();
    expect(m.install).toHaveBeenCalledTimes(2);
    expect(S().state).toEqual({ status: "installing" });
  });

  it("Try again after a failed install with the update gone: it only checks", async () => {
    store.useUpdates.setState({ state: { status: "error", kind: "other" }, failedAt: "install" });
    m.check.mockResolvedValue({ status: "upToDate" });
    await store.retryUpdate();
    expect(S().state).toEqual({ status: "upToDate" });
    expect(m.download).not.toHaveBeenCalled();
  });

  it("Try again after a failed install while a scan runs: it checks, and Install waits", async () => {
    store.useUpdates.setState({ state: { status: "error", kind: "other" }, failedAt: "install" });
    useApp.setState({ activeJobs: { j_1: true } });
    m.check.mockResolvedValue(AVAILABLE);
    await store.retryUpdate();
    expect(S().state).toEqual(AVAILABLE);
    expect(m.download).not.toHaveBeenCalled();
  });

  it("nothing downloaded after all (updates turned off meanwhile): back to idle, Check finds it again", async () => {
    m.check.mockResolvedValue(AVAILABLE);
    await store.checkForUpdates();
    m.download.mockResolvedValue({ status: "idle" });
    await store.installUpdate();
    expect(S().state).toEqual({ status: "idle" });
    expect(m.install).not.toHaveBeenCalled();
  });

  it("a dev fake that throws counts as an error, never as a crash", async () => {
    store.setUpdatesDriver({
      checkForUpdate: async () => AVAILABLE,
      downloadUpdate: async () => {
        throw new Error("boom");
      },
      installDownloaded: async () => ({ status: "installing" }),
    });
    await store.checkForUpdates();
    await store.installUpdate();
    expect(S()).toMatchObject({ state: { status: "error", kind: "other" }, failedAt: "install" });
  });

  it("loads the version from Tauri, or package.json's in the browser", async () => {
    await store.loadVersion();
    expect(S().version).toBe(__APP_VERSION__);
    store.useUpdates.setState({ version: null });
    m.isTauri.mockReturnValue(true);
    await store.loadVersion();
    expect(S().version).toBe("0.1.42");
  });
});

describe("montage export keeps the update waiting (T3)", () => {
  it("isBusy covers every running montage phase", async () => {
    const { isBusy } = await import("../editor/export/exportStore");
    for (const p of ["preparing", "staging", "queued", "running"] as const) expect(isBusy(p)).toBe(true);
    for (const p of ["idle", "done", "failed"] as const) expect(isBusy(p as never)).toBe(false);
  });
});
