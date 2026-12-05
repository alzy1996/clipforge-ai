/**
 * Dev and demo builds only: force the update UI into one state, for screenshots and quick checks.
 *
 *   ?mock=<scenario>&screen=settings&section=updates&update=<state>
 *   ?mock=<scenario>&screen=home&update=available          (the top-bar button)
 *
 * <state>: off · idle · checking · uptodate · available · downloading · downloaded · installing ·
 * offline · error · install-offline · install-error. With any of them a fake updater answers the
 * buttons (Check finds 0.1.43; Install counts to 100 % in about 3 s, then waits as "downloaded" if a
 * scan, an export or a model download started meanwhile, else stays on "installing"); nothing is
 * downloaded.
 *
 * It exists only where DEV_UPDATE_HOOK is true: `vite` dev and the browser demo
 * (scripts/demo.cjs builds with VITE_TRANSPORT=mock). The release build (npm run build, which the
 * Windows installer ships) has neither, so the hook is compiled out there; deep links also need the
 * fake engine (engine/index.ts), which never runs inside Tauri.
 */
import type { UpdateState } from "./updater";
import { setUpdatesDriver, useUpdates, type UpdatesDriver } from "./store";
import type { UpdatesUiState } from "./view";

/** True in `vite` dev and in the browser demo; false in the release build. */
export const DEV_UPDATE_HOOK: boolean = import.meta.env.DEV || import.meta.env.VITE_TRANSPORT === "mock";

const DEMO_VERSION = "0.1.43";

const STATES: Record<string, Partial<UpdatesUiState>> = {
  off: { enabled: false },
  idle: {},
  checking: { state: { status: "checking" } },
  uptodate: { state: { status: "upToDate" } },
  available: { state: { status: "available", version: DEMO_VERSION, notes: "" } },
  downloading: { state: { status: "downloading", pct: 42 } },
  downloaded: { state: { status: "downloaded" } },
  installing: { state: { status: "installing" } },
  offline: { state: { status: "error", kind: "offline" }, failedAt: "check" },
  error: { state: { status: "error", kind: "other" }, failedAt: "check" },
  "install-offline": { state: { status: "error", kind: "offline" }, failedAt: "install" },
  "install-error": { state: { status: "error", kind: "other" }, failedAt: "install" },
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Answers like updater.ts would, without a network or an installer. */
const FAKE: UpdatesDriver = {
  async checkForUpdate(): Promise<UpdateState> {
    await wait(900);
    return { status: "available", version: DEMO_VERSION, notes: "" };
  },
  async downloadUpdate(onProgress: (pct: number | null) => void): Promise<UpdateState> {
    for (let pct = 0; pct <= 100; pct += 4) {
      onProgress(pct);
      await wait(120);
    }
    return { status: "downloaded" };
  },
  async installDownloaded(): Promise<UpdateState> {
    return { status: "installing" };
  },
};

/** Apply `?update=<state>`. Returns false (and changes nothing) for an unknown state or outside dev/demo. */
export function forceUpdateState(name: string): boolean {
  if (!DEV_UPDATE_HOOK) return false;
  const patch = STATES[name];
  if (!patch) return false;
  setUpdatesDriver(FAKE);
  useUpdates.setState({
    enabled: true,
    target: DEMO_VERSION,
    failedAt: null,
    // The automatic check would replace the forced state.
    autoChecked: true,
    ...patch,
  });
  return true;
}
