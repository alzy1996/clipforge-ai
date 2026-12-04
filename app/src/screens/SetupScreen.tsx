/**
 * S0 Setup, first launch (docs/03 S0, docs/04 §2): 1 check your PC → 2 download the AI models →
 * 3 ready. Finishing sets `setup.done` and opens Home. MARK IT and the licence step are not in v0.1.
 */
import { Check, CircleCheck, CircleMinus, CircleX, RotateCcw, TriangleExclamationPoint } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ModelList, allReady, useModelViews } from "../components/ModelList";
import { Banner, Button, CodeLine, Icon, SkeletonRows, cx } from "../components/ui";
import { devOnce } from "../dev/deepLink";
import { SETTINGS_KEYS, type HardwareReply } from "../engine/types";
import { useT } from "../i18n/useT";
import { hwRows, hwVerdict, type Level } from "../setup/hardware";
import { call, setSetting } from "../state/actions";
import { useApp } from "../state/store";
import { useQuery } from "../state/useQuery";

type Step = 1 | 2 | 3;
const STEP_KEYS = ["setup.step.pc", "setup.step.models", "setup.step.ready"] as const;

const LEVEL_ICON = { ok: CircleCheck, warn: TriangleExclamationPoint, fail: CircleX, na: CircleMinus } as const;
const LEVEL_CLASS = { ok: "text-ok", warn: "text-warn", fail: "text-error-text", na: "text-text-3" } as const;

function initialStep(): Step {
  const dev = devOnce("setup");
  return dev === "models" ? 2 : dev === "ready" ? 3 : 1;
}

export function SetupScreen() {
  const { t } = useT();
  const [step, setStep] = useState<Step>(initialStep);
  const hw = useQuery(() => call("system.hardware", {}), []);
  const models = useQuery(() => call("models.status", {}), []);
  const views = useModelViews(models.data?.models);
  const ready = !!models.data && allReady(views);
  const [finishing, setFinishing] = useState(false);

  const finish = async () => {
    setFinishing(true);
    try {
      await setSetting(SETTINGS_KEYS.setupDone, true);
    } catch {
      /* Setup shows again next time; nothing else depends on it */
    }
    useApp.getState().go("home");
  };

  const verdict = hw.data ? hwVerdict(hw.data) : null;

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto grid max-w-[760px] gap-6 px-4 pb-10 pt-8 min-[1600px]:max-w-[920px]">
        <header className="grid gap-1">
          <h1 className="t-title">{t("setup.title")}</h1>
          <p className="text-text-2">{t("setup.intro")}</p>
        </header>

        <ol className="steps" aria-label={t("setup.stepOf", { n: step, total: 3 })}>
          {STEP_KEYS.map((k, i) => {
            const n = (i + 1) as Step;
            return (
              <li key={k} className="contents">
                {i > 0 ? <span className="step-line" aria-hidden="true" /> : null}
                <span className="step" aria-current={n === step ? "step" : undefined} data-done={n < step || undefined}>
                  <b className="num">{n < step ? <Icon as={Check} size={14} /> : n}</b>
                  {t(k)}
                </span>
              </li>
            );
          })}
        </ol>

        {step === 1 ? (
          <section className="panel grid gap-3" aria-labelledby="setup-h">
            <div className="flex items-baseline gap-3">
              <h2 id="setup-h" className="t-section">
                {t("setup.step.pc")}
              </h2>
              <span className="t-meta text-text-3">{t("setup.stepOf", { n: 1, total: 3 })}</span>
            </div>
            {hw.loading ? (
              <div className="grid gap-3" aria-live="polite">
                <p className="text-text-2">{t("setup.checking")}</p>
                <SkeletonRows rows={5} thumb={false} height={44} />
              </div>
            ) : hw.error ? (
              <Banner
                tone="error"
                actions={
                  <Button icon={RotateCcw} onClick={hw.reload}>
                    {t("action.checkAgain")}
                  </Button>
                }
              >
                <p className="font-semibold">{t("setup.hwError")}</p>
                <CodeLine code={hw.error.code} />
              </Banner>
            ) : hw.data ? (
              <>
                {verdict === "noGpu" ? (
                  <Banner tone="warn">
                    <p>{t("setup.noGpu")}</p>
                  </Banner>
                ) : verdict === "belowMin" ? (
                  <Banner tone="warn">
                    <p className="font-semibold">{t("setup.belowMin")}</p>
                    <p className="t-meta text-text-2">{t("setup.minSpec")}</p>
                  </Banner>
                ) : null}
                <HardwareRows h={hw.data} />
              </>
            ) : null}
            <Footer>
              {hw.data ? (
                <Button variant="ghost" icon={RotateCcw} busy={hw.refreshing} onClick={hw.reload}>
                  {t("action.checkAgain")}
                </Button>
              ) : null}
              <span className="flex-1" />
              <Button variant="primary" disabled={hw.loading} onClick={() => setStep(2)}>
                {hw.error ? t("setup.continueAnyway") : verdict === "noGpu" ? t("setup.continueCpu") : t("action.continue")}
              </Button>
            </Footer>
          </section>
        ) : null}

        {step === 2 ? (
          <section className="panel grid gap-3" aria-labelledby="setup-h">
            <div className="flex items-baseline gap-3">
              <h2 id="setup-h" className="t-section">
                {t("setup.step.models")}
              </h2>
              <span className="t-meta text-text-3">{t("setup.stepOf", { n: 2, total: 3 })}</span>
            </div>
            {models.loading ? (
              <SkeletonRows rows={2} thumb={false} height={64} />
            ) : models.error ? (
              <Banner
                tone="error"
                actions={
                  <Button icon={RotateCcw} onClick={models.reload}>
                    {t("action.retry")}
                  </Button>
                }
              >
                <p>{t("models.loadFailed")}</p>
                <CodeLine code={models.error.code} />
              </Banner>
            ) : (
              <ModelList views={views} />
            )}
            <Footer>
              <Button variant="ghost" onClick={() => setStep(1)}>
                {t("action.back")}
              </Button>
              <span className="flex-1" />
              <span className={cx("flex items-center gap-2", ready ? "text-ok" : "text-text-2")} aria-live="polite">
                {ready ? <Icon as={CircleCheck} size={18} /> : null}
                {models.data ? (ready ? t("setup.modelsReady") : t("setup.needModels")) : null}
              </span>
              <Button variant="primary" disabled={!ready} onClick={() => setStep(3)}>
                {t("action.continue")}
              </Button>
            </Footer>
          </section>
        ) : null}

        {step === 3 ? (
          <section className="panel grid justify-items-center gap-3 py-10 text-center" aria-labelledby="setup-h">
            <span className="grid h-14 w-14 place-items-center rounded-full bg-raised text-ok">
              <Icon as={Check} size={28} />
            </span>
            <h2 id="setup-h" className="t-title">
              {t("setup.ready.title")}
            </h2>
            <p className="max-w-[46ch] text-text-2">{t("setup.ready.body")}</p>
            <div className="mt-3 flex items-center gap-3">
              <Button variant="ghost" onClick={() => setStep(2)}>
                {t("action.back")}
              </Button>
              <Button variant="primary" busy={finishing} onClick={() => void finish()}>
                {t("action.start")}
              </Button>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The step's buttons. Sticky at the bottom of the window on a solid panel, so Continue stays in view
 * even when a warning banner makes the step taller than the window (1280×720, owner review SHOULD-FIX 2).
 */
function Footer({ children }: { children: ReactNode }) {
  return (
    <div className="divider-t sticky bottom-0 z-[1] -mx-4 -mb-4 mt-1 flex flex-wrap items-center gap-3 rounded-b-panel bg-panel px-4 py-4">
      {children}
    </div>
  );
}

function HardwareRows({ h }: { h: HardwareReply }) {
  const { t, tx } = useT();
  return (
    <div>
      {hwRows(h).map((r) => (
        <div key={r.id} className="hrow">
          <Icon as={LEVEL_ICON[r.level as Level]} size={20} className={LEVEL_CLASS[r.level as Level]} />
          <span className="font-medium text-text-2">{t(`setup.row.${r.id}`)}</span>
          <span className="grid gap-0.5">
            <span className={cx("font-semibold", typeof r.value === "string" && "ltr justify-self-start")}>
              {typeof r.value === "string" ? r.value : tx(r.value)}
            </span>
            {r.reason ? <span className={cx(r.level === "warn" || r.level === "fail" ? "text-text" : "text-text-2")}>{tx(r.reason)}</span> : null}
          </span>
        </div>
      ))}
    </div>
  );
}
