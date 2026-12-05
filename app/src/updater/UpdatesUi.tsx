/**
 * The update UI (docs/04 §8):
 * - `SettingsUpdates`: Settings > Updates. Current version, one status line, an optional quiet hint,
 *   one button (Check for updates; Install update <version> or Restart and install as the primary
 *   button; Try again), the download bar, and where the check goes. Install waits while a scan, an
 *   export or a model download runs, with the reason.
 * - `TopBarUpdate`: a small ghost button in the top bar's empty middle part while there is an update
 *   to act on or follow; it opens Settings > Updates. It appears without moving anything else on
 *   the screen (a notice on Home would push the rows under the pointer). Never a dialog.
 * - `useUpdateAutoCheck`: the automatic check, once per app start, after the app has booted.
 * The presentational parts (`UpdatesPanel`, `TopBarUpdateButton`) take the text function and the
 * callbacks as props and use no hooks, so tests render and click them without a browser.
 */
import type { LucideIcon } from "lucide-react";
import { ArrowDownToLine, CircleArrowUp, CircleCheck, CircleX, Info, RefreshCw, RotateCcw, WifiOff } from "lucide-react";
import { useEffect, type MouseEvent } from "react";
import { Bar, Button, Icon, Spinner, cx } from "../components/ui";
import type { Msg } from "../i18n/format";
import type { MessageParams } from "../i18n/message";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";
import { checkForUpdates, installUpdate, loadVersion, retryUpdate, scheduleAutoCheck, useUpdates } from "./store";
import { busyReason, settingsView, topBarView, type LineKind, type SettingsView, type TopBarView, type UpdateButton } from "./view";

/** The text function (useT's `t`). */
export type TextFn = (key: string, params?: MessageParams) => string;

/** Where the updater looks (tauri.conf.json plugins.updater.endpoints). Shown, never fetched here. */
export const UPDATE_HOST = "github.com";

/**
 * The permanent installer address (windows-build.yml uploads ClipForge-Setup.exe with every build;
 * GitHub serves the one of the latest release here). Shown as text to copy, never opened by the app
 * (no permission for that), when updates are off or an install keeps failing. Same repository as
 * the updater endpoint (ui.test.ts checks it against tauri.conf.json).
 */
export const SETUP_URL = "https://github.com/alzy1996/clipforge-ai/releases/latest/download/ClipForge-Setup.exe";

const text = (t: TextFn, m: Msg) => t(m.key, m.params);

/** The id of the one Settings > Updates button (the top-bar button moves keyboard focus to it). */
export const UPDATE_ACTION_ID = "upd-action";

const LINE_ICONS: Record<LineKind, { icon: LucideIcon; className: string } | null> = {
  off: { icon: Info, className: "text-text-3" },
  idle: { icon: Info, className: "text-text-2" },
  checking: null,
  upToDate: { icon: CircleCheck, className: "text-ok" },
  available: { icon: CircleArrowUp, className: "text-text" },
  downloading: { icon: ArrowDownToLine, className: "text-text-2" },
  downloaded: { icon: CircleArrowUp, className: "text-text" },
  installing: null,
  offline: { icon: WifiOff, className: "text-error" },
  error: { icon: CircleX, className: "text-error" },
};

function LineIcon({ kind }: { kind: LineKind }) {
  const i = LINE_ICONS[kind];
  return i ? <Icon as={i.icon} size={18} className={i.className} /> : <Spinner size={16} />;
}

const BUTTON_ICONS = { check: RefreshCw, retry: RotateCcw, install: ArrowDownToLine, restart: RefreshCw } as const;

/**
 * The click handler of the one Settings button. A waiting button does nothing (it stays focusable).
 * Install and Restart and install ignore the second click of a double-click: the same button was
 * "Check for updates" a moment ago, and an install cannot be stopped once it starts.
 */
export function buttonClick(b: UpdateButton, on: { onCheck: () => void; onRetry: () => void; onInstall: () => void }) {
  return (e: Pick<MouseEvent, "detail">) => {
    if (b.disabled) return;
    if (b.kind === "check") on.onCheck();
    else if (b.kind === "retry") on.onRetry();
    else if (e.detail <= 1) on.onInstall();
  };
}

/** Settings > Updates, drawn from a `SettingsView`. */
export function UpdatesPanel({
  view,
  version,
  t,
  onCheck,
  onRetry,
  onInstall,
}: {
  view: SettingsView;
  version: string | null;
  t: TextFn;
  onCheck: () => void;
  onRetry: () => void;
  onInstall: () => void;
}) {
  const b = view.button;
  const err = view.kind === "offline" || view.kind === "error";
  const lineText = text(t, view.line);
  return (
    <div>
      <dl className="grid grid-cols-[minmax(0,200px)_minmax(0,1fr)] gap-x-4 gap-y-2 py-4">
        <dt className="text-text-2">{t("updates.current")}</dt>
        <dd className="num ltr justify-self-start font-semibold">{version ?? "–"}</dd>
      </dl>
      <div className="srow divider-t">
        <div className="grid gap-2">
          {/* Every whole percent changes the line: screen readers hear the start and the end, not each step. */}
          <p
            className={cx("flex items-center gap-2 font-semibold", err && "text-error-text")}
            role="status"
            aria-live={view.kind === "downloading" ? "off" : "polite"}
          >
            <LineIcon kind={view.kind} />
            <span className="num">{lineText}</span>
          </p>
          {view.bar !== null ? <Bar pct={view.bar} label={lineText} /> : null}
          {view.hint ? <p className="text-text-2">{text(t, view.hint)}</p> : null}
          {view.setupUrl ? (
            <p className="path t-meta justify-self-start text-text-2" id="upd-setup-url">
              {SETUP_URL}
            </p>
          ) : null}
          {view.privacy ? <p className="text-text-2">{t("updates.privacy", { host: UPDATE_HOST })}</p> : null}
        </div>
        {b ? (
          <div className="grid justify-items-end gap-1">
            {/* aria-disabled, not disabled: a waiting button keeps keyboard focus, and the same
                button turns into the next step (Check → Install → Restart and install). */}
            <Button
              id={UPDATE_ACTION_ID}
              variant={b.primary ? "primary" : "default"}
              icon={BUTTON_ICONS[b.kind]}
              aria-disabled={b.disabled || undefined}
              aria-describedby={view.reason ? "upd-reason-settings" : undefined}
              onClick={buttonClick(b, { onCheck, onRetry, onInstall })}
            >
              <span className="num">{text(t, b.label)}</span>
            </Button>
            {view.reason ? (
              <p id="upd-reason-settings" className="t-meta text-text-2">
                {text(t, view.reason)}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const TOP_ICONS: Partial<Record<LineKind, LucideIcon>> = {
  available: CircleArrowUp,
  downloading: ArrowDownToLine,
  downloaded: CircleArrowUp,
  offline: WifiOff,
  error: CircleX,
};

/** The top-bar button, drawn from a `TopBarView` (ghost: the screen's primary button stays its own). */
export function TopBarUpdateButton({ view, t, onOpen }: { view: TopBarView; t: TextFn; onOpen: () => void }) {
  const icon = TOP_ICONS[view.kind];
  return (
    <Button variant="ghost" className={cx("num", view.tone === "error" && "text-error-text")} icon={icon} onClick={onOpen}>
      {icon ? null : <Spinner size={16} />}
      {text(t, view.label)}
    </Button>
  );
}

/** Set by the top-bar button: Settings > Updates takes keyboard focus once it shows. */
let focusOnOpen = false;

/** Settings > Updates, on the live state. */
export function SettingsUpdates() {
  const { t } = useT();
  const ui = useUpdates();
  const busy = useApp(busyReason);
  useEffect(() => {
    void loadVersion();
    // Opened from the top-bar button, which disappears here: focus goes to the one button, not to the page.
    if (focusOnOpen) document.getElementById(UPDATE_ACTION_ID)?.focus();
    focusOnOpen = false;
  }, []);
  return (
    <UpdatesPanel
      view={settingsView(ui, busy)}
      version={ui.version}
      t={t}
      onCheck={() => void checkForUpdates()}
      onRetry={() => void retryUpdate()}
      onInstall={() => void installUpdate()}
    />
  );
}

/** The top-bar button on the live state; hidden while Settings > Updates itself is open. */
export function TopBarUpdate() {
  const { t } = useT();
  const ui = useUpdates();
  const here = useApp((s) => s.screen === "settings" && s.settingsSection === "updates");
  const openSettings = useApp((s) => s.openSettings);
  const view = topBarView(ui);
  if (!view || here) return null;
  const open = () => {
    focusOnOpen = true;
    openSettings("updates");
  };
  return <TopBarUpdateButton view={view} t={t} onOpen={open} />;
}

/** The automatic update check, once per app start, `AUTO_CHECK_DELAY_MS` after the app has booted. */
export function useUpdateAutoCheck(booted: boolean): void {
  useEffect(() => (booted ? scheduleAutoCheck() : undefined), [booted]);
}
