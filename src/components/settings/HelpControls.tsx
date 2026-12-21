import type { ButtonHTMLAttributes, ComponentType, ReactElement, ReactNode } from "react";
import { cn } from "../lib/utils";
import { Loader2 } from "../icons";

type IconComponent = ComponentType<{ className?: string }>;

export function HelpBlock({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}): ReactElement {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-base font-medium text-primary">{title}</h3>
      {children}
    </section>
  );
}

export function HelpBox({
  children,
  padded,
}: {
  children: ReactNode;
  padded?: "rows" | "details";
}): ReactElement {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-[10px] bg-surface-secondary",
        padded === "details" && "px-3 py-2"
      )}
    >
      {children}
    </div>
  );
}

export function HelpRow({ children }: { children: ReactNode }): ReactElement {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-default px-4 py-3.5 first:border-t-0">
      {children}
    </div>
  );
}

export function DetailRows({
  rows,
}: {
  rows: Array<{ label: string; value: ReactNode }>;
}): ReactElement {
  return (
    <div className="flex flex-col divide-y divide-default">
      {rows.map((row, index) => (
        <div key={`${index}-${row.label}`} className="flex items-start gap-3 px-2 py-3">
          <span dir="auto" className="w-[140px] shrink-0 text-xs text-secondary/70">
            {row.label}
          </span>
          <span dir="auto" className="min-w-0 flex-1 truncate text-sm text-primary">
            {row.value}
          </span>
        </div>
      ))}
    </div>
  );
}

export function PillButton({
  variant,
  icon: Icon,
  busy = false,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant: "primary" | "secondary";
  icon?: IconComponent;
  busy?: boolean;
}): ReactElement {
  return (
    <button
      {...rest}
      type={type}
      data-variant={variant}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full text-xs font-medium outline-none transition-[opacity,background-color,color] focus-visible:ring-2 focus-visible:ring-focus/30 disabled:cursor-not-allowed disabled:opacity-60",
        variant === "primary"
          ? "bg-brand-solid px-3.5 py-2 text-on-solid enabled:hover:bg-brand-solid/90"
          : "bg-surface-tertiary px-4 py-2 text-secondary enabled:hover:text-primary",
        className
      )}
    >
      {busy ? (
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
      ) : (
        Icon && <Icon aria-hidden="true" className="size-3.5" />
      )}
      {children}
    </button>
  );
}
