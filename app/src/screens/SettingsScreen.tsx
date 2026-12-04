/**
 * S6 Settings, v0.1 (docs/04 §2): General (language) · Output (folder) · AI models (repair) ·
 * About (versions, export logs). Left nav, one section at a time.
 */
import { ChevronLeft, Cpu, FileArchive, FolderOpen, Info, Languages, RotateCcw } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ModelList, useModelViews } from "../components/ModelList";
import { Banner, Button, CodeLine, Icon, Segmented, SkeletonRows, cx } from "../components/ui";
import { engine } from "../engine";
import { SETTINGS_KEYS } from "../engine/types";
import { errMsg } from "../i18n/i18n";
import { useT } from "../i18n/useT";
import { call, exportLogs, getSetting, setLang, setSetting } from "../state/actions";
import { toastError } from "../state/engineSync";
import { useApp, type SettingsSection } from "../state/store";
import { useQuery } from "../state/useQuery";

const SECTIONS: { id: SettingsSection; icon: typeof Info }[] = [
  { id: "general", icon: Languages },
  { id: "output", icon: FolderOpen },
  { id: "models", icon: Cpu },
  { id: "about", icon: Info },
];

export function SettingsScreen() {
  const { t } = useT();
  const section = useApp((s) => s.settingsSection);
  const closeSettings = useApp((s) => s.closeSettings);

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto grid max-w-[1040px] grid-cols-[220px_minmax(0,1fr)] items-start gap-6 px-4 pb-10 pt-6">
        <nav aria-label={t("settings.title")} className="sticky top-0 grid gap-1">
          <Button variant="ghost" icon={ChevronLeft} iconFlip className="mb-2 justify-self-start" onClick={closeSettings}>
            {t("action.back")}
          </Button>
          <h1 className="t-title mb-2 px-3">{t("settings.title")}</h1>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className="nav-btn justify-start"
              aria-current={section === s.id ? "page" : undefined}
              onClick={() => useApp.setState({ settingsSection: s.id })}
            >
              <Icon as={s.icon} size={18} />
              {t(`settings.section.${s.id}`)}
            </button>
          ))}
        </nav>

        <section className="panel grid content-start gap-1" aria-labelledby="settings-h">
          <h2 id="settings-h" className="t-section">
            {t(`settings.section.${section}`)}
          </h2>
          {section === "general" ? <General /> : null}
          {section === "output" ? <Output /> : null}
          {section === "models" ? <Models /> : null}
          {section === "about" ? <About /> : null}
        </section>
      </div>
    </div>
  );
}

function Row({ title, hint, children, wide }: { title: ReactNode; hint?: ReactNode; children?: ReactNode; wide?: boolean }) {
  return (
    <div className={cx("srow", wide && "grid-cols-1")}>
      <div className="grid gap-0.5">
        <p className="font-semibold">{title}</p>
        {hint ? <p className="text-text-2">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

function General() {
  const { t, lang } = useT();
  return (
    <div>
      <Row title={t("settings.language")} hint={t("settings.languageHint")}>
        <Segmented
          label={t("settings.language")}
          value={lang}
          onChange={(l) => setLang(l)}
          options={[
            { value: "en", label: <span lang="en">{t("lang.en")}</span> },
            { value: "ar", label: <span lang="ar">{t("lang.ar")}</span> },
          ]}
        />
      </Row>
    </div>
  );
}

function Output() {
  const { t, tx } = useT();
  const q = useQuery(() => getSetting<string>(SETTINGS_KEYS.outDir), []);
  const [busy, setBusy] = useState(false);

  const change = async () => {
    setBusy(true);
    try {
      const picked = await engine().transport.pickFolder();
      if (picked) {
        await setSetting(SETTINGS_KEYS.outDir, picked);
        q.setData(() => ({ value: picked, isDefault: false }));
        useApp.getState().toastShow({ tone: "ok", msg: { key: "settings.saved" } });
      }
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Row title={t("settings.outDir")} hint={t("settings.outDirHint")} wide>
        {q.loading ? (
          <div className="skel h-11" />
        ) : q.error ? (
          <Banner
            tone="error"
            actions={
              <Button icon={RotateCcw} onClick={q.reload}>
                {t("action.retry")}
              </Button>
            }
          >
            <p>{tx(errMsg(q.error))}</p>
            <CodeLine code={q.error.code} />
          </Banner>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p className="panel-2 min-h-11 min-w-0 flex-1 px-3 py-2.5 text-[13px]">
              <span className="path">{q.data?.value ?? ""}</span>
            </p>
            {q.data?.isDefault ? <span className="chip">{t("sheet.defaultTag")}</span> : null}
            <Button icon={FolderOpen} busy={busy} onClick={() => void change()}>
              {t("action.change")}
            </Button>
          </div>
        )}
      </Row>
    </div>
  );
}

function Models() {
  const { t } = useT();
  const q = useQuery(() => call("models.status", {}), []);
  const views = useModelViews(q.data?.models);
  return (
    <div className="grid gap-3 pt-1">
      <p className="text-text-2">{t("settings.modelsHint")}</p>
      {q.loading ? (
        <SkeletonRows rows={2} thumb={false} height={64} />
      ) : q.error ? (
        <Banner
          tone="error"
          actions={
            <Button icon={RotateCcw} onClick={q.reload}>
              {t("action.retry")}
            </Button>
          }
        >
          <p>{t("models.loadFailed")}</p>
          <CodeLine code={q.error.code} />
        </Banner>
      ) : (
        <ModelList views={views} showUnneeded />
      )}
    </div>
  );
}

function About() {
  const { t } = useT();
  const hello = useApp((s) => s.engine.hello);
  const [busy, setBusy] = useState(false);
  const facts: [string, string][] = [
    [t("settings.appVersion"), __APP_VERSION__],
    [t("settings.engineVersion"), hello?.engine_version ?? "–"],
    [t("settings.protocol"), hello ? String(hello.protocol) : "–"],
  ];
  return (
    <div>
      <dl className="grid grid-cols-[minmax(0,200px)_minmax(0,1fr)] gap-x-4 gap-y-2 py-4">
        {facts.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-text-2">{k}</dt>
            <dd className="num ltr justify-self-start font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="divider-t">
        <Row title={t("settings.logs")} hint={t("settings.logsHint")}>
          <Button
            icon={FileArchive}
            busy={busy}
            onClick={() => {
              setBusy(true);
              void exportLogs().finally(() => setBusy(false));
            }}
          >
            {t("action.exportLogs")}
          </Button>
        </Row>
      </div>
    </div>
  );
}
