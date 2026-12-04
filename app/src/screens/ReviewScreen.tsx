/**
 * S4 Review-lite (docs/04 §2): clip cards (thumbnail, skill/funny, start time, length, why),
 * the 540p preview player, KEEP / DELETE. No timeline yet.
 * Layout: clips 28 % | preview | why 24 %; below 1440 px the why panel folds into a 48-px rail
 * with a 320-px slide-over (docs/03 §5). Mirrored in Arabic; the player and times never mirror.
 *
 * DELETE hides the card at once with a 5-s Undo; the engine is told when the 5 s are over.
 * The protocol has two verdicts only (KEEP / DELETE), so un-ticking a kept clip deletes it
 * (with the same Undo), and Restore keeps it.
 */
import { Check, Clapperboard, Info, RotateCcw, Trash, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner, Bdi, Button, CodeLine, Empty, Icon, IconButton, Segmented, noMouseFocus } from "../components/ui";
import { devOnce, devValue } from "../dev/deepLink";
import type { ClipRow, ClipStatus } from "../engine/types";
import { baseName, fmtClock, fmtLength } from "../i18n/format";
import { useT } from "../i18n/useT";
import { ClipCard, KIND_CLASS, KIND_ICON } from "../review/ClipCard";
import { Player, PLAYER_FRAME_S, type PlayerHandle } from "../review/Player";
import { WhyLine, WhyPanel } from "../review/WhyPanel";
import { clipIn, clipLength, clipSide, isKept } from "../review/why";
import { call } from "../state/actions";
import { toastError } from "../state/engineSync";
import { useApp } from "../state/store";
import { useQuery } from "../state/useQuery";

type Tab = "all" | "skill" | "funny";

export function useMedia(query: string): boolean {
  const get = () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(query).matches : true);
  const [on, setOn] = useState(get);
  useEffect(() => {
    const m = window.matchMedia(query);
    const fn = () => setOn(m.matches);
    fn();
    m.addEventListener("change", fn);
    return () => m.removeEventListener("change", fn);
  }, [query]);
  return on;
}

interface Pending {
  id: string;
  prev: ClipStatus;
  timer: ReturnType<typeof setTimeout>;
}

export function ReviewScreen() {
  const { t } = useT();
  const jobId = useApp((s) => s.jobId);
  const setExportCount = useApp((s) => s.setExportCount);
  const setJobStatus = useApp((s) => s.setJobStatus);
  const toastShow = useApp((s) => s.toastShow);
  const toastHide = useApp((s) => s.toastHide);
  const wide = useMedia("(min-width: 1440px)");

  const q = useQuery(
    jobId
      ? async () => {
          const [c, job, v] = await Promise.all([
            call("clips.list", { job_id: jobId }),
            call("job.status", { job_id: jobId }),
            call("vod.list", {}),
          ]);
          setJobStatus(jobId, job.status);
          return { clips: c.clips, job, vod: v.vods.find((x) => x.id === job.vod_id) ?? null };
        }
      : null,
    [jobId],
  );

  const [dev] = useState(() => devOnce("review"));
  const [tab, setTab] = useState<Tab>(() => {
    const v = devValue("tab");
    return v === "skill" || v === "funny" ? v : "all";
  });
  const [showDeleted, setShowDeleted] = useState(dev === "deleted");
  const [selected, setSelected] = useState<string | null>(null);
  const [whyOpen, setWhyOpen] = useState(dev === "why");
  const pending = useRef<Pending | null>(null);
  const player = useRef<PlayerHandle>(null);

  const clips = useMemo(() => q.data?.clips ?? [], [q.data]);
  // setData is stable; depending on `q` itself (a new object every render) would re-run the
  // unmount cleanup below on every render and commit a delete before its Undo window ends.
  const { setData } = q;
  const setStatus = useCallback(
    (id: string, status: ClipStatus) =>
      setData((d) => (d ? { ...d, clips: d.clips.map((c) => (c.id === id ? { ...c, status } : c)) } : d)),
    [setData],
  );

  const visible = useMemo(
    () => clips.filter((c) => (tab === "all" || clipSide(c) === tab) && (showDeleted || c.status !== "deleted")),
    [clips, tab, showDeleted],
  );
  const alive = clips.filter((c) => c.status !== "deleted");
  const deletedCount = clips.length - alive.length;
  const keptCount = clips.filter(isKept).length;
  const sel = clips.find((c) => c.id === selected) ?? null;

  // Initial selection (dev: ?clip=<id> or r<rank>), and keep it valid when the filter changes.
  useEffect(() => {
    if (!q.data) return;
    if (selected && visible.some((c) => c.id === selected)) return;
    const want = selected === null ? devValue("clip") : null;
    const byDev = want ? visible.find((c) => c.id === want || `r${c.rank}` === want) : undefined;
    const next = byDev?.id ?? visible[0]?.id ?? null;
    if (next !== selected) setSelected(next);
  }, [q.data, visible, selected]);

  useEffect(() => {
    if (q.data) setExportCount(keptCount);
  }, [q.data, keptCount, setExportCount]);
  useEffect(() => () => setExportCount(null), [setExportCount]);

  // --- verdicts ---------------------------------------------------------------------
  const commit = useCallback(
    (id: string) => {
      const p = pending.current;
      if (!p || p.id !== id) return;
      pending.current = null;
      clearTimeout(p.timer);
      call("labels.set", { clip_id: id, verdict: "DELETE" }).catch((e) => {
        setStatus(id, p.prev);
        toastError(e);
      });
    },
    [setStatus],
  );
  const commitPending = useCallback(() => {
    if (pending.current) commit(pending.current.id);
  }, [commit]);
  useEffect(() => () => commitPending(), [commitPending]);

  const restore = useCallback(
    async (c: ClipRow) => {
      const prev = c.status;
      setStatus(c.id, "kept");
      try {
        await call("labels.set", { clip_id: c.id, verdict: "KEEP" });
        toastShow({ tone: "ok", msg: { key: "review.restored" } });
      } catch (e) {
        setStatus(c.id, prev);
        toastError(e);
      }
    },
    [setStatus, toastShow],
  );

  const undo = useCallback(() => {
    const p = pending.current;
    if (!p) return;
    clearTimeout(p.timer);
    pending.current = null;
    setStatus(p.id, p.prev);
    setSelected(p.id);
    toastHide();
  }, [setStatus, toastHide]);

  const del = useCallback(
    (c: ClipRow) => {
      commitPending();
      const idx = visible.findIndex((x) => x.id === c.id);
      if (!showDeleted) setSelected((visible[idx + 1] ?? visible[idx - 1])?.id ?? null);
      setStatus(c.id, "deleted");
      const timer = setTimeout(() => commit(c.id), 5000);
      pending.current = { id: c.id, prev: c.status, timer };
      toastShow({
        tone: "info",
        msg: { key: "review.deleted" },
        action: {
          label: { key: "action.undo" },
          run: () => {
            if (pending.current?.id === c.id) undo();
            else void restore({ ...c, status: "deleted" });
          },
        },
        ms: 5000,
      });
    },
    [visible, showDeleted, setStatus, commit, commitPending, toastShow, undo, restore],
  );

  // Enter and the tick toggle keep (docs/03 §9). Un-keep sends NONE: the clip is a candidate again and
  // no label is left. Deleting is its own action (Delete key or button, 5-s Undo).
  const keep = useCallback(
    async (c: ClipRow) => {
      if (c.status === "deleted") return restore(c);
      const unkeep = isKept(c);
      setStatus(c.id, unkeep ? "candidate" : "kept");
      try {
        await call("labels.set", { clip_id: c.id, verdict: unkeep ? "NONE" : "KEEP" });
      } catch (e) {
        setStatus(c.id, c.status);
        toastError(e);
      }
    },
    [restore, setStatus],
  );

  const move = useCallback(
    (dir: 1 | -1) => {
      const idx = visible.findIndex((c) => c.id === selected);
      const next = visible[idx < 0 ? 0 : idx + dir];
      if (!next) return;
      setSelected(next.id);
      document.querySelector(`[data-clip="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
    },
    [visible, selected],
  );

  // Dev deep link: ?screen=review&state=undo deletes the selected clip once (the Undo toast shows).
  const devDeleted = useRef(false);
  useEffect(() => {
    if (dev !== "undo" || devDeleted.current || !sel || sel.status === "deleted") return;
    devDeleted.current = true;
    del(sel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dev, sel?.id]);

  // --- keyboard (docs/03 §9) ---------------------------------------------------------------
  const latest = useRef({ sel, keep, del, undo, move, keptCount });
  latest.current = { sel, keep, del, undo, move, keptCount };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = useApp.getState();
      if (st.confirm || st.sheet || st.screen !== "review") return;
      const L = latest.current;
      const target = e.target as HTMLElement | null;
      const interactive = !!target?.closest("button, input, select, textarea, a[href]");
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === "e" || e.key === "E")) {
        e.preventDefault();
        if (L.keptCount > 0) st.go("export");
        return;
      }
      if (mod && (e.key === "z" || e.key === "Z")) {
        e.preventDefault();
        L.undo();
        return;
      }
      if (mod || e.altKey) return;
      switch (e.key) {
        case " ":
          if (interactive) return;
          e.preventDefault();
          player.current?.toggle();
          break;
        case "ArrowLeft":
          e.preventDefault();
          player.current?.seekBy(e.shiftKey ? -1 : -PLAYER_FRAME_S);
          break;
        case "ArrowRight":
          e.preventDefault();
          player.current?.seekBy(e.shiftKey ? 1 : PLAYER_FRAME_S);
          break;
        case "ArrowUp":
          e.preventDefault();
          L.move(-1);
          break;
        case "ArrowDown":
          e.preventDefault();
          L.move(1);
          break;
        case "Enter":
          if (interactive || !L.sel) return;
          e.preventDefault();
          void L.keep(L.sel);
          break;
        case "Delete":
          if (!L.sel || L.sel.status === "deleted") return;
          e.preventDefault();
          L.del(L.sel);
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!jobId) return null;

  if (q.error) {
    return (
      <div className="mx-auto max-w-[760px] p-6">
        <Banner
          tone="error"
          actions={
            <Button icon={RotateCcw} onClick={q.reload}>
              {t("action.retry")}
            </Button>
          }
        >
          <p>{t("review.loadFailed")}</p>
          <CodeLine code={q.error.code} />
        </Banner>
      </div>
    );
  }

  const counts = {
    all: alive.length,
    skill: alive.filter((c) => clipSide(c) === "skill").length,
    funny: alive.filter((c) => clipSide(c) === "funny").length,
  };
  const vod = q.data?.vod ?? null;
  const idx = sel ? visible.findIndex((c) => c.id === sel.id) : -1;

  let empty: { title: string; body?: string } | null = null;
  if (q.data && !visible.length) {
    if (!clips.length) empty = { title: t("review.empty.all") };
    else if (!alive.length && !showDeleted) empty = { title: t("review.allDeleted") };
    else if (tab === "funny") empty = { title: t("review.empty.funny"), body: vod?.mic_track == null ? t("review.empty.funnyNoMic") : undefined };
    else if (tab === "skill") empty = { title: t("review.empty.skill") };
    else empty = { title: t("review.allDeleted") };
  }

  return (
    <div className="relative h-full p-3">
      <div
        className="grid h-full gap-3"
        style={{
          gridTemplateColumns: wide
            ? "minmax(300px, 28%) minmax(0, 1fr) minmax(280px, 24%)"
            : "minmax(300px, 28%) minmax(0, 1fr) 48px",
        }}
      >
        {/* Clips found */}
        <section className="panel flex min-h-0 flex-col gap-3 p-3" aria-labelledby="clips-h">
          <div className="grid gap-0.5 px-1">
            <div className="flex items-center justify-between gap-2">
              <h1 id="clips-h" className="t-section">
                {t("review.clips", { n: q.data ? clips.length : "…" })}
              </h1>
              {q.data ? <span className="t-meta num text-text-2">{t("review.kept", { n: keptCount })}</span> : null}
            </div>
            {vod ? (
              <p className="t-meta truncate-1 text-text-3" title={baseName(vod.path)}>
                <Bdi>{baseName(vod.path)}</Bdi>
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              label={t("review.clips", { n: clips.length })}
              value={tab}
              onChange={setTab}
              options={(["all", "skill", "funny"] as Tab[]).map((k) => ({
                value: k,
                label: (
                  <>
                    {t(`review.tab.${k}`)}
                    <span className="num text-[12px] text-text-3">{q.data ? counts[k] : ""}</span>
                  </>
                ),
              }))}
            />
            {deletedCount > 0 ? (
              <label className="chk t-meta text-text-2">
                <input type="checkbox" checked={showDeleted} onChange={(e) => setShowDeleted(e.target.checked)} />
                {t("review.showDeleted", { n: deletedCount })}
              </label>
            ) : null}
          </div>
          {!q.data ? (
            <div className="grid grid-cols-2 gap-2" aria-busy="true">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="skel grid gap-2 p-2">
                  <i className="skel-block aspect-video w-full" />
                  <b className="skel-block h-3 w-3/5" />
                  <b className="skel-block h-2.5 w-4/5" />
                </div>
              ))}
            </div>
          ) : empty ? (
            <Empty title={empty.title} body={empty.body} />
          ) : (
            <div
              role="listbox"
              aria-label={t("review.clips", { n: clips.length })}
              className="-m-1 grid min-h-0 grid-cols-2 content-start gap-2 overflow-y-auto p-1"
            >
              {visible.map((c) => (
                <ClipCard
                  key={c.id}
                  clip={c}
                  selected={c.id === selected}
                  onSelect={setSelected}
                  onKeep={(x) => void keep(x)}
                  onRestore={(x) => void restore(x)}
                />
              ))}
            </div>
          )}
        </section>

        {/* Preview */}
        <section className="panel flex min-h-0 flex-col gap-3 p-3" aria-label={t("action.play")}>
          {sel ? (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
                <Icon as={KIND_ICON[sel.kind]} size={18} className={KIND_CLASS[sel.kind]} />
                <h2 className="t-section">
                  {t(`review.kind.${sel.kind}`)}{" "}
                  {sel.rank !== null ? <span className="num ltr text-text-2">{t("review.rank", { n: sel.rank })}</span> : null}
                </h2>
                <span className="num text-text-2">
                  {t("review.at", { t: fmtClock(clipIn(sel)) })} – {t("review.length", { t: fmtLength(clipLength(sel)) })}
                </span>
              </div>
              <Player
                ref={player}
                clip={sel}
                canPrev={idx > 0}
                canNext={idx >= 0 && idx < visible.length - 1}
                onPrev={() => move(-1)}
                onNext={() => move(1)}
                lead={
                  sel.status === "deleted" ? null : (
                    <Button variant="ghost" icon={Trash} onClick={() => del(sel)} {...noMouseFocus} aria-keyshortcuts="Delete">
                      {t("action.delete")}
                    </Button>
                  )
                }
                actions={
                  sel.status === "deleted" ? (
                    <Button icon={Undo2} onClick={() => void restore(sel)} {...noMouseFocus}>
                      {t("action.restore")}
                    </Button>
                  ) : (
                    <Button
                      className="btn-ok"
                      aria-pressed={isKept(sel)}
                      icon={Check}
                      onClick={() => void keep(sel)}
                      {...noMouseFocus}
                      aria-keyshortcuts="Enter"
                    >
                      {isKept(sel) ? t("action.kept") : t("action.keep")}
                    </Button>
                  )
                }
              />
              {!wide ? <WhyLine clip={sel} open={whyOpen} onMore={() => setWhyOpen((o) => !o)} /> : null}
            </>
          ) : q.data ? (
            visible.length ? (
              <div className="grid flex-1 place-items-center text-text-2">
                <Empty icon={Clapperboard} title={t("review.pickClip")} />
              </div>
            ) : (
              // The list says why it is empty; the preview stays quiet.
              <div className="flex-1" />
            )
          ) : (
            // Loading: the same shapes as the player, on the panel's raised colour so they show.
            <div className="skel flex min-h-0 flex-1 flex-col gap-3 bg-transparent" role="status" aria-label={t("common.loading")}>
              <b className="skel-block h-6 w-2/5" />
              <i className="skel-block min-h-[120px] flex-1" />
              <b className="skel-block h-11 w-3/5" />
            </div>
          )}
          <KeysHint />
        </section>

        {/* Why this clip? */}
        {wide ? (
          <aside className="min-h-0 overflow-auto rounded-panel bg-panel-2 p-4">
            <WhyPanel clip={sel} />
          </aside>
        ) : (
          <div className="flex flex-col items-center gap-2 rounded-panel bg-panel-2 py-2">
            <IconButton
              icon={Info}
              label={t("review.why")}
              aria-expanded={whyOpen}
              aria-controls="why-over"
              onClick={() => setWhyOpen((o) => !o)}
            />
          </div>
        )}
      </div>

      {!wide && whyOpen ? (
        <div
          id="why-over"
          className="slide-over overflow-auto rounded-panel p-4"
          style={{ top: 12, bottom: 12, insetInlineEnd: 72 }}
          role="dialog"
          aria-labelledby="why-over-h"
        >
          <div className="absolute end-2 top-2">
            <IconButton icon={X} label={t("action.close")} size={18} onClick={() => setWhyOpen(false)} />
          </div>
          <WhyPanel clip={sel} headingId="why-over-h" />
        </div>
      ) : null}
    </div>
  );
}

function KeysHint() {
  const { t } = useT();
  const items: [string, string][] = [
    ["kbd.space", "keys.play"],
    ["kbd.upDown", "keys.clip"],
    ["kbd.shiftArrows", "keys.seek"],
    ["kbd.enter", "keys.keep"],
    ["kbd.delete", "keys.delete"],
    ["kbd.undo", "keys.undo"],
    ["kbd.export", "keys.export"],
  ];
  return (
    <p className="t-meta flex flex-wrap gap-x-4 gap-y-1 border-t border-line px-1 pt-2 text-text-3" aria-label={t("review.keys")}>
      {items.map(([k, label]) => (
        <span key={k} className="whitespace-nowrap">
          <kbd>{t(k)}</kbd> {t(label)}
        </span>
      ))}
    </p>
  );
}
