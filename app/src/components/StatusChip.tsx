/** Status of a recording / scan: New, Queued, Scanning 42 %, Ready, Failed, Interrupted, File missing. */
import type { JobStatus } from "../engine/types";
import { fmtPct } from "../i18n/format";
import { useT } from "../i18n/useT";
import { cx } from "./ui";

export type RowStatus = JobStatus | "new" | "missing";

export function StatusChip({ status, pct }: { status: RowStatus; pct?: number | null }) {
  const { t } = useT();
  let cls = "";
  let text: string;
  switch (status) {
    case "done":
      cls = "schip-ok";
      text = t("status.done");
      break;
    case "running":
      cls = "schip-run";
      text = typeof pct === "number" ? t("status.runningPct", { pct: fmtPct(pct) }) : t("status.running");
      break;
    case "paused":
      cls = "schip-warn";
      text = t("status.paused");
      break;
    case "failed":
      cls = "schip-err";
      text = t("status.failed");
      break;
    case "missing":
      cls = "schip-err";
      text = t("status.missing");
      break;
    case "interrupted":
      cls = "schip-warn";
      text = t("status.interrupted");
      break;
    case "cancelled":
      text = t("status.cancelled");
      break;
    case "queued":
      text = t("status.queued");
      break;
    default:
      text = t("status.new");
  }
  return <span className={cx("schip", cls)}>{text}</span>;
}
