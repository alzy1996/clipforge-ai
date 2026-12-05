/**
 * Global top bar, 56 px: product name · nav (Home / Scan / Review / Export) · the update button
 * (only while an update is available or on its way: updater/UpdatesUi.tsx) · Export (n) on Review ·
 * EN/AR toggle · Settings. Review and Export need a finished scan. The update button sits right
 * after the empty middle part, so it appears without moving anything else.
 */
import { Clapperboard, Film, House, ScanSearch, Settings, Upload } from "lucide-react";
import { setLang } from "../state/actions";
import { useApp, type Screen } from "../state/store";
import { useT } from "../i18n/useT";
import { TopBarUpdate } from "../updater/UpdatesUi";
import { Button, Icon, IconButton, Segmented, cx } from "./ui";
import { Logo } from "./Logo";

const NAV: { screen: Screen; key: string; icon: typeof House; needsDone?: boolean }[] = [
  { screen: "home", key: "nav.home", icon: House },
  { screen: "processing", key: "nav.scan", icon: ScanSearch },
  { screen: "review", key: "nav.review", icon: Clapperboard, needsDone: true },
  { screen: "editor", key: "nav.editor", icon: Film, needsDone: true },
  { screen: "export", key: "nav.export", icon: Upload, needsDone: true },
];

export function TopBar({ minimal }: { minimal?: boolean }) {
  const { t, lang } = useT();
  const screen = useApp((s) => s.screen);
  const jobId = useApp((s) => s.jobId);
  const status = useApp((s) => (s.jobId ? s.jobStatus[s.jobId] : undefined));
  const exportCount = useApp((s) => s.exportCount);
  const go = useApp((s) => s.go);
  const openSettings = useApp((s) => s.openSettings);
  const exportDisabled = (exportCount ?? 0) === 0;

  return (
    <header className="flex h-14 flex-none items-center gap-3 border-b border-line bg-bg px-4">
      <div className="flex items-center gap-2 pe-2">
        <Logo />
        <span className="text-[15px] font-semibold">{t("app.name")}</span>
      </div>

      {!minimal ? (
        <nav aria-label={t("nav.label")} className="flex items-center gap-1">
          {NAV.filter((n) => n.screen === "home" || jobId).map((n) => {
            const current = screen === n.screen;
            const disabled = !!n.needsDone && status !== "done";
            return (
              <button
                key={n.screen}
                type="button"
                className="nav-btn"
                aria-current={current ? "page" : undefined}
                disabled={disabled && !current}
                onClick={() => go(n.screen)}
              >
                <Icon as={n.icon} size={18} />
                <span>{t(n.key)}</span>
              </button>
            );
          })}
        </nav>
      ) : null}

      <div className="flex-1" />

      {!minimal ? <TopBarUpdate /> : null}

      {!minimal && screen === "review" && exportCount !== null ? (
        <span title={exportDisabled ? t("review.keepOne") : undefined}>
          <Button
            variant="primary"
            icon={Upload}
            disabled={exportDisabled}
            onClick={() => go("export")}
            aria-keyshortcuts="Control+E"
          >
            {t("action.export", { n: exportCount })}
          </Button>
        </span>
      ) : null}

      <Segmented
        label={t("lang.label")}
        value={lang}
        onChange={(l) => setLang(l)}
        options={[
          { value: "en", label: <span lang="en">{t("lang.en")}</span> },
          { value: "ar", label: <span lang="ar">{t("lang.ar")}</span> },
        ]}
      />

      {!minimal ? (
        <IconButton
          icon={Settings}
          label={t("nav.settings")}
          aria-pressed={screen === "settings"}
          className={cx(screen === "settings" && "text-text")}
          onClick={() => (screen === "settings" ? useApp.getState().closeSettings() : openSettings())}
        />
      ) : null}
    </header>
  );
}
