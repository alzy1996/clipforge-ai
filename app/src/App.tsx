/**
 * App shell: boot (engine hello → language → setup or home), the top bar, the engine banner,
 * the current screen, and the global overlays. No router: the store says which screen is shown.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { ConfirmHost, EngineBanner, ToastHost } from "./components/Overlays";
import { TopBar } from "./components/TopBar";
import { devParams } from "./dev/deepLink";
import { engine } from "./engine";
import { MOCK_NEW_VOD_PATH, type MockTransport } from "./engine/mockTransport";
import { SETTINGS_KEYS } from "./engine/types";
import { BootScreen } from "./screens/BootScreen";
import { ExportScreen } from "./screens/ExportScreen";
import { HomeScreen } from "./screens/HomeScreen";
import { JobSheet } from "./screens/JobSheet";
import { ProcessingScreen } from "./screens/ProcessingScreen";
import { ReinstallScreen } from "./screens/ReinstallScreen";
import { EditorScreen } from "./editor/EditorScreen";
import { ReviewScreen } from "./screens/ReviewScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { SetupScreen } from "./screens/SetupScreen";
import { getSetting, openVod, setLang, setSetting } from "./state/actions";
import { useApp, type Screen, type SettingsSection } from "./state/store";
import { DEV_UPDATE_HOOK, forceUpdateState } from "./updater/dev";
import { useUpdateAutoCheck } from "./updater/UpdatesUi";
import { useUpdates } from "./updater/store";

const SCREENS = new Set<Screen>(["setup", "home", "processing", "review", "editor", "export", "settings"]);

async function boot(): Promise<void> {
  const dev = devParams();
  const st = useApp.getState();
  try {
    const { value, isDefault } = await getSetting<string>(SETTINGS_KEYS.lang);
    if (dev?.lang) setLang(dev.lang, false);
    else if (!isDefault && (value === "en" || value === "ar")) setLang(value, false);
    else if (st.lang !== "en") void setSetting(SETTINGS_KEYS.lang, st.lang).catch(() => undefined);
  } catch {
    /* keep the cached language */
  }
  let setupDone = false;
  try {
    setupDone = (await getSetting<boolean>(SETTINGS_KEYS.setupDone)).value === true;
  } catch {
    /* treat as not set up: Setup checks everything again */
  }
  let screen: Screen = setupDone ? "home" : "setup";
  let jobId: string | null = null;
  let sheetPath: string | null = null;

  if (dev?.screen) {
    const t = engine().transport;
    const scenario = t.kind === "mock" ? (t as MockTransport).scenario : null;
    // A job is open only on the job screens (or when ?job= names one); Home, Setup and Settings
    // start with none, as after a fresh launch.
    const jobScreen = dev.screen === "processing" || dev.screen === "review" || dev.screen === "editor" || dev.screen === "export";
    jobId = dev.job ?? (jobScreen ? (scenario?.focusJob ?? null) : null);
    if (dev.screen === "sheet") {
      screen = "home";
      const vodPath = scenario?.vods[0]?.path ?? MOCK_NEW_VOD_PATH;
      sheetPath = dev.state === "new" || dev.state === "no-audio" ? MOCK_NEW_VOD_PATH : vodPath;
    } else if (SCREENS.has(dev.screen as Screen)) {
      screen = dev.screen as Screen;
    }
    if (screen === "settings" && (dev.section === "output" || dev.section === "models" || dev.section === "updates" || dev.section === "about")) {
      useApp.setState({ settingsSection: dev.section as SettingsSection, settingsBack: "home" });
    }
  }
  if (DEV_UPDATE_HOOK && dev?.update) forceUpdateState(dev.update);
  useApp.setState({ booted: true, screen, jobId });
  if (sheetPath) void openVod(sheetPath);
}

function useBoot() {
  const state = useApp((s) => s.engine.state);
  const booted = useApp((s) => s.booted);
  useEffect(() => {
    if (state === "ready" && !booted) void boot();
  }, [state, booted]);
}

function Frame({ minimal, children }: { minimal?: boolean; children: ReactNode }) {
  // While the engine is stopped or restarting, only the banner's Restart works: the screen below
  // is dimmed and inert, so nothing can be started that cannot run (owner review). The same while
  // an update installs: the app is about to close, so nothing new may start.
  const engineDown = useApp((s) => s.booted && (s.engine.state === "stopped" || s.engine.state === "starting"));
  const installing = useUpdates((u) => u.state.status === "installing");
  const down = engineDown || installing;
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    if (main.current) main.current.inert = down;
  }, [down]);
  return (
    <div className="flex h-full flex-col">
      <TopBar minimal={minimal} />
      <EngineBanner />
      <main ref={main} className={down ? "relative min-h-0 flex-1 opacity-50" : "relative min-h-0 flex-1"}>
        {children}
      </main>
    </div>
  );
}

export function App() {
  useBoot();
  const screen = useApp((s) => s.screen);
  const booted = useApp((s) => s.booted);
  useUpdateAutoCheck(booted);
  const sheet = useApp((s) => s.sheet);

  let body: ReactNode;
  if (screen === "reinstall") body = <ReinstallScreen />;
  else if (!booted) body = <BootScreen />;
  else if (screen === "setup") body = <SetupScreen />;
  else if (screen === "processing") body = <ProcessingScreen />;
  else if (screen === "review") body = <ReviewScreen />;
  else if (screen === "export") body = <ExportScreen />;
  else if (screen === "settings") body = <SettingsScreen />;
  else body = <HomeScreen />;

  // The editor has its own top bar (Sam's reference layout), so it fills the window.
  if (booted && screen === "editor") {
    return (
      <>
        <EditorScreen />
        {sheet ? <JobSheet /> : null}
        <ConfirmHost />
        <ToastHost />
      </>
    );
  }

  return (
    <>
      <Frame minimal={!booted || screen === "reinstall" || screen === "setup"}>{body}</Frame>
      {sheet ? <JobSheet /> : null}
      <ConfirmHost />
      <ToastHost />
    </>
  );
}
