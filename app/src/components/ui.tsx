/**
 * Small building blocks used by every screen. Looks follow docs/03 §5 and the approved preview:
 * every button and icon button is at least 44 px (Sam's rule), radius 10, icons Lucide 16/20 px
 * with a thin stroke.
 */
import type { LucideIcon } from "lucide-react";
import { CircleCheck, CircleX, Info, TriangleExclamationPoint } from "lucide-react";
import { forwardRef, useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { useT } from "../i18n/useT";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/**
 * Spread on a button whose action also has a keyboard shortcut (Review: keep, delete, play, next…).
 * A mouse click then leaves focus where it was, so the next Enter / Space goes to the shortcut, which
 * acts on the selected clip, not to the button clicked last (it may belong to another clip). Tab still
 * reaches the button.
 */
export const noMouseFocus = { onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault() };

export function Icon({
  as: C,
  size = 20,
  className,
  flip,
}: {
  as: LucideIcon;
  size?: number;
  className?: string;
  /** Mirror in Arabic (chevrons, back arrows). */
  flip?: boolean;
}) {
  return <C size={size} strokeWidth={1.75} aria-hidden="true" focusable="false" className={cx("shrink-0", flip && "flip", className)} />;
}

type Variant = "default" | "primary" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  icon?: LucideIcon;
  iconFlip?: boolean;
  busy?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", icon, iconFlip, busy, className, children, type = "button", disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx(
        "btn",
        variant === "primary" && "btn-primary",
        variant === "ghost" && "btn-ghost",
        variant === "danger" && "btn-danger",
        className,
      )}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? <span className="spin" style={{ width: 16, height: 16 }} aria-hidden="true" /> : icon ? <Icon as={icon} size={18} flip={iconFlip} /> : null}
      {children}
    </button>
  );
});

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon: LucideIcon;
  label: string;
  size?: number;
  flip?: boolean;
  play?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, size = 20, flip, play, className, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      className={cx("icon-btn", play && "icon-btn-play", className)}
      {...rest}
    >
      <Icon as={icon} size={size} flip={flip} />
    </button>
  );
});

/** A choice of a few options (44 px options). */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  className,
}: {
  value: T;
  options: { value: T; label: ReactNode; disabled?: boolean; title?: string }[];
  onChange: (v: T) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cx("seg", className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          disabled={disabled || o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Progress bar, 6 px; fills from the inline start (the right in Arabic). */
export function Bar({ pct, small, label, className }: { pct: number; small?: boolean; label?: string; className?: string }) {
  const v = Math.max(0, Math.min(100, pct));
  return (
    <div
      className={cx("bar", small && "bar-sm", className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v)}
      aria-label={label}
    >
      <i style={{ width: `${v}%` }} />
    </div>
  );
}

/** true once `ms` have passed (a spinner only shows after a 1-s wait, docs/03 §7). */
export function useDelayed(on: boolean, ms = 1000): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on && shown;
}

export function Spinner({ size = 18, className }: { size?: number; className?: string }) {
  return <span className={cx("spin", className)} style={{ width: size, height: size }} aria-hidden="true" />;
}

/** A spinner that appears only after a 1-s wait. */
export function DelayedSpinner({ size, className, ms = 1000 }: { size?: number; className?: string; ms?: number }) {
  const shown = useDelayed(true, ms);
  return shown ? <Spinner size={size} className={className} /> : <span style={{ width: size ?? 18, height: size ?? 18 }} className="inline-block shrink-0" aria-hidden="true" />;
}

/**
 * "code: FFMPEG_FAILED" — the only place an engine code is shown. The line follows the page direction
 * (in Arabic "الرمز:" comes first, on the right); the message formatter isolates the code itself as LTR.
 */
export function CodeLine({ code, className }: { code: string | null | undefined; className?: string }) {
  const { t } = useT();
  if (!code) return null;
  return <p className={cx("t-meta text-text-3", className)}>{t("err.code", { code })}</p>;
}

const BANNER_ICONS = {
  warn: TriangleExclamationPoint,
  error: CircleX,
  info: Info,
  ok: CircleCheck,
} as const;

export function Banner({
  tone = "warn",
  icon,
  children,
  actions,
  className,
  live,
}: {
  tone?: "warn" | "error" | "info" | "ok";
  icon?: LucideIcon | null;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
  live?: boolean;
}) {
  const I = icon === null ? null : (icon ?? BANNER_ICONS[tone]);
  return (
    <div
      className={cx("banner", tone === "error" && "banner-err", tone === "info" && "banner-info", tone === "ok" && "banner-ok", className)}
      role={tone === "error" ? "alert" : "status"}
      aria-live={live ? "polite" : undefined}
    >
      {I ? <Icon as={I} className="banner-icon" /> : null}
      <div className="min-w-0 flex-[1_1_240px]">{children}</div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** Pulsing placeholder rows while a list loads. */
export function SkeletonRows({ rows = 3, thumb = true, height = 64 }: { rows?: number; thumb?: boolean; height?: number }) {
  const { t } = useT();
  return (
    <div className="grid gap-2" role="status" aria-label={t("common.loading")}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skel flex items-center gap-3 p-2" style={{ minHeight: height }}>
          {thumb ? <i className="skel-block" style={{ width: 96, height: 54 }} /> : null}
          <div className="grid flex-1 gap-2">
            <b className="skel-block" style={{ height: 14, width: `${55 - i * 8}%` }} />
            <b className="skel-block" style={{ height: 10, width: `${32 - i * 4}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** An empty state on a solid panel (dashed lines belong to the drop zone only): a short line, an optional detail and action. */
export function Empty({ title, body, action, icon }: { title: ReactNode; body?: ReactNode; action?: ReactNode; icon?: LucideIcon }) {
  return (
    <div className="grid justify-items-center gap-2 rounded-card bg-panel-2 px-4 py-8 text-center text-text-2">
      {icon ? <Icon as={icon} size={24} className="text-text-3" /> : null}
      <p className="font-semibold text-text">{title}</p>
      {body ? <p className="max-w-[46ch]">{body}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

/** Latin names (files, games) inside Arabic sentences keep their punctuation in place. */
export function Bdi({ children, className }: { children: ReactNode; className?: string }) {
  return <bdi className={className}>{children}</bdi>;
}
