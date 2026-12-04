/**
 * The app and the engine speak different protocol versions: nothing else can run. Both protocol
 * numbers are shown (they differ), and the logs folder can be opened: logs.export needs the engine.
 */
import { FolderOpen, TriangleExclamationPoint } from "lucide-react";
import { Button, CodeLine, Icon } from "../components/ui";
import { engine } from "../engine";
import { PROTOCOL_VERSION } from "../engine/types";
import { useT } from "../i18n/useT";
import { showInFolder } from "../state/actions";
import { toastError } from "../state/engineSync";
import { useApp } from "../state/store";

export function ReinstallScreen() {
  const { t } = useT();
  const hello = useApp((s) => s.engine.hello);
  const transport = engine().transport;

  const openLogs = async () => {
    try {
      const dir = await transport.logsFolder?.();
      if (dir) await showInFolder(dir);
    } catch (e) {
      toastError(e);
    }
  };

  return (
    <div className="grid h-full place-items-center p-6">
      <div className="panel grid max-w-[520px] gap-3 p-6" role="alert">
        <Icon as={TriangleExclamationPoint} size={32} className="text-warn" />
        <h1 className="t-title">{t("reinstall.title")}</h1>
        <p className="text-text-2">{t("reinstall.body")}</p>
        <p className="t-meta text-text-3">
          {t("reinstall.versions", {
            app_version: __APP_VERSION__,
            app_protocol: PROTOCOL_VERSION,
            engine_version: hello?.engine_version ?? "?",
            protocol: hello?.protocol ?? "?",
          })}
        </p>
        <CodeLine code="PROTOCOL_MISMATCH" />
        {transport.logsFolder ? (
          <div className="pt-1">
            <Button icon={FolderOpen} onClick={() => void openLogs()}>
              {t("reinstall.logsFolder")}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
